/*
 * This file is part of Betaflight.
 *
 * Betaflight is free software. You can redistribute this software
 * and/or modify this software under the terms of the GNU General
 * Public License as published by the Free Software Foundation,
 * either version 3 of the License, or (at your option) any later
 * version.
 *
 * Betaflight is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 *
 * See the GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public
 * License along with this software.
 *
 * If not, see <http://www.gnu.org/licenses/>.
 */

/**
 * connection_session.ts: the interactive MSP session (#5889 task 10). It holds the session lease
 * of the connection manager and owns the life of a connection: the connect and disconnect, the
 * connect attempt and handshake timeouts, the failure path, the close of the link, the reboot
 * window and its reconnect loop, the dead-link check, the deeplink connect and the auto-select
 * listener. The handshake and the application work (serial_backend.ts) run inside the session:
 * they get the session hooks when a handshake starts, so serial_backend.ts does not import this
 * module.
 */
import { i18n } from "./localization";
import MSP from "./msp";
import MSPCodes from "./msp/MSPCodes";
import PortUsage from "./port_usage";
import DeviceHandler from "./device_handler";
import { isPersistentUsbBridge } from "./protocols/devices";
import { API_VERSION_1_46 } from "./data_storage";
import { gui_log } from "./gui_log";
import { parseConnectDeeplink } from "./utils/connectDeeplink";
import semver from "semver";
import { serial } from "./serial";
import {
    addressMatchesPath,
    describeAddress,
    isConnectable,
    isNetworkAddress,
    parseAddress,
    sameAddress,
    type ConnectableAddress,
    type ResolvedAddress,
} from "./device_address";
import { State as ConnPhase, type RebootTarget } from "./connection_state";
import type { Lease } from "./connection_manager";
import { EventBus } from "../components/eventBus";
import { useConnectionStore } from "../stores/connection";
import { DEFAULT_BAUDS, useDevicesStore } from "../stores/devices";
import { useDialogStore } from "../stores/dialog";
import { useFlightControllerStore } from "../stores/fc";
import { tabSwitchCleanup } from "./tab_adapters";
import { addTimeout, killAllIntervals, killAllTimeouts, removeTimeout } from "./timers";
import { useNavigationStore } from "../stores/navigation";
import {
    clearConnectionTimestamp,
    isCliOnlyMode,
    onOpen,
    onOpenVirtual,
    registerCliHotkey,
    releaseArming,
    resetApplication,
    teardownConnectionUi,
    type SessionHooks,
} from "./serial_backend";
import { getConnectionManager, getConnectionState } from "../stores/connectionInstances";

const logHead = "[CONNECTION-SESSION]";

// Set when MSP.onTimeout initiates teardown, so onClosed() raises the notice after the close
// settles rather than having it clobbered by onClosed's own dialog dismissal.
let connectionTimeoutPending = false;
// Handle for the BLE/manual reboot flush-timeout / reconnect-retry chain (rebootReconnect).
// Tracked so an intentional disconnect during the reboot window can cancel it — otherwise the
// retry would resurrect a connection the user just cancelled.
let rebootReconnectTimerId: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval> | false = false;

// The transport-open flag lives in the connection state (linkOpen, set with setLinkOpen).
// A local read-through helper keeps the call sites short.
const isConnected = () => getConnectionState().linkOpen;

// The intentional-disconnect flag — telling an intentional disconnect apart
// from an unexpected one (unplug / FC reboot / BLE drop) so we don't tear down
// twice — now lives in the connection state (getConnectionState().markIntentionalDisconnect /
// clearIntentionalDisconnect / consumeIntentionalDisconnect). Set in
// prepareDisconnect(), cleared on connect, consumed (read-and-reset) in onClosed().

const REBOOT_CONNECT_MAX_TIME_MS = 10000;
// The driven (BLE/manual) reconnect needs a longer window than the serial re-enumeration
// path: adapters like the SpeedyBee BLE bridge accept GATT connections while the FC is
// still booting and then drop them when the FC re-initializes the bridge partway through
// boot, so the first attempt(s) after a reboot are expected to fail before one sticks.
const REBOOT_CONNECT_MAX_TIME_DRIVEN_MS = 20000;
// BLE/manual links usually survive an FC reboot (the radio stays connected while only the
// MCU restarts), so no disconnect event fires and we must drive the disconnect/reconnect
// cycle ourselves. Wait for the reboot command to flush before dropping the stale link,
// then retry reconnecting on this cadence until the FC answers or the reboot window closes.
const REBOOT_FLUSH_DELAY_MS = 1500;
const REBOOT_RECONNECT_RETRY_MS = 1000;
// How long a silent link may stall in the MSP handshake during a reboot reconnect before
// it is dropped for the next retry. Short because the normal 10s handshake timeout would
// consume the whole reboot window (the retry loop skips ticks while a connection is open).
const REBOOT_HANDSHAKE_STALL_MS = 3000;
// The BLE link was kept open across the current reboot (softResetForReboot). While true,
// a stalled handshake keeps riding the known-good GATT session instead of dropping it.
// Cleared on any real transport close.
let rebootLinkKept = false;

// The session lease of the interactive MSP session (connection_manager.ts). Taken at the first
// connect; the reconnect after a reboot uses it again. It ends when the session ends (the
// connection state settles to IDLE, or to FAILED with no reboot window).
let sessionLease: Lease | null = null;

/**
 * Holds the session lease for a connect: the one that the session already holds (a reboot
 * reconnect), or a new one.
 * @returns the session lease, or null when another owner holds a lease
 */
function holdSessionLease(): Lease | null {
    if (sessionLease && sessionLease === getConnectionManager().session) {
        return sessionLease;
    }
    const next = getConnectionManager().acquireSession("connection_session");
    // Keep the ended lease when the acquire is refused: it still closes the link of the ended
    // session (a BLE link kept through a reboot) once the other owner has ended.
    if (next) {
        sessionLease = next;
    }
    return next;
}

/**
 * Closes the link of the session through its lease. The session ends its lease before some
 * closes (the connection state ends it when the link closes); a lease that ended still closes
 * the link while no other owner holds a lease.
 */
function closeSessionLink(): void {
    if (!sessionLease) {
        console.warn(`${logHead} Close skipped: no session lease, so the session did not open the link`);
        return;
    }
    void sessionLease.disconnect();
}

// Bytes arrived on the link since the current handshake began (reset when the link opens,
// set through the noteTraffic hook). The reboot stall watchdog uses it as its progress
// signal: a link that produced ANY traffic in the last stall slice is alive and just
// slow — only a silent (deaf) link is dropped for the next retry.
let rebootHandshakeSawTraffic = false;

/**
 * Whether a target's transport never re-enumerates after an FC reboot (BLE, manual/TCP).
 * Such a link survives the reboot and gets no disconnect event, and with Auto-Connect off
 * there is nothing for the reconnect cycle to wait for.
 * @param target - the reboot target
 */
function isDrivenRebootTarget(target: RebootTarget | null): boolean {
    const address = target?.address;
    return address?.type === "bluetooth" || address?.type === "manual";
}

/**
 * Whether the link to this target stays open across an FC reboot and must be dropped by the
 * reconnect cycle itself for serial ports behind a USB-UART bridge.
 * @param target - the reboot target
 */
function linkSurvivesReboot(target: RebootTarget | null): boolean {
    const device = target?.device;
    return Boolean(device && isPersistentUsbBridge(device.vendorId, device.productId));
}

/**
 * Record the device that a reboot waits for, while it is still listed. This is the address of the
 * open link: during a manual link, a device event can move the selection to another device. The
 * selection is used only when no link is open (a CLI save closes the port before the reboot).
 * @returns the reboot target for ConnectionState.requestReboot
 */
function snapshotRebootTarget(): RebootTarget {
    const devicesStore = useDevicesStore();
    const connectedTo = useConnectionStore().connectedTo;
    return {
        address: connectedTo ?? devicesStore.resolvedSelection(),
        device: DeviceHandler.describeDevice(connectedTo ?? devicesStore.selected),
    };
}

/**
 * Open the reboot window for the selected device. Driven (BLE/manual) reboots get the longer
 * window, serial re-enumeration keeps the original. The window and the target are recorded
 * once per reboot, so the loop, the dialog and the dialog suppression read the same values.
 * @param target - the reboot target; by default, recorded now
 */
function openRebootWindow(target: RebootTarget = snapshotRebootTarget()) {
    const windowMs = isDrivenRebootTarget(target) ? REBOOT_CONNECT_MAX_TIME_DRIVEN_MS : REBOOT_CONNECT_MAX_TIME_MS;
    getConnectionState().requestReboot(windowMs, target);
}

/** What the handshake asks of the session (serial_backend.ts). */
const sessionHooks: SessionHooks = {
    abort: (messageKey) => abortConnection(messageKey),
    startHandshakeTimeout: () => setConnectionTimeout(),
    stopHandshakeTimeout: () => removeTimeout("connecting"),
    disconnect: () => connectDisconnect(),
    onLinkTimeout: () => handleConnectionTimeout(),
    dropTabAfterReconnect: () => dropTabAfterReconnect(),
    noteTraffic: () => {
        rebootHandshakeSawTraffic = true;
    },
};

function connectHandler(event: Event) {
    // Before onOpen: its MSP handshake can abort synchronously, and abortConnection reads
    // this flag to decide whether the failure reaches the user.
    const { detail } = event as CustomEvent<unknown>;
    if (detail) {
        removeTimeout("connectAttempt"); // the link opened: the pre-open watchdog is not needed
        getConnectionState().setLinkOpen(true);
        // Fresh handshake, fresh progress signal for the stall watchdog.
        rebootHandshakeSawTraffic = false;
    }
    onOpen(detail, sessionHooks);
}

// The virtual link is up at once: the virtual FC needs no MSP handshake.
function openVirtual() {
    removeTimeout("connectAttempt");
    getConnectionState().setLinkOpen(true);
    onOpenVirtual(sessionHooks);
}

/**
 * Tears down the UI of the connection. First it ends the operation inside the session (the OSD
 * font upload), because the link is gone. switchTab is silently rejected while an operation lease
 * is held, which would leave a blank content area. This ends only a child lease of the session,
 * never the lease of another owner. The session lease stays for a reboot window.
 */
function teardownSessionUi() {
    getConnectionManager().endSessionOperation();
    teardownConnectionUi();
}

function disconnectHandler(event: Event) {
    onClosed((event as CustomEvent<unknown>).detail);
}

/**
 * Honor a `?connect=` deeplink by opening the manual connection it names. A shared link (QR
 * code, bookmark, chat message) can point the configurator straight at a network target such
 * as an ELRS Wi-Fi module or a SITL endpoint, so it connects on load without the address being
 * typed. Only ws://, wss:// and tcp:// targets are accepted (see parseConnectDeeplink) — a
 * serial path in a link means nothing on someone else's machine.
 *
 * The parameter is stripped from the URL first: a refresh must not reconnect on its own (the FC
 * side may not be listening again), and the address should not linger in the bar to be re-shared
 * by accident. The target becomes a manual address (parseAddress applies the deeplink rules) and
 * is selected exactly as ConnectButton's own manual path does, so it persists as portOverride and
 * the connect UI labels it correctly.
 */
function connectFromDeeplink() {
    const address = parseAddress(parseConnectDeeplink(window.location.search) ?? "", "deeplink");

    if (!address) {
        return;
    }

    try {
        const url = new URL(window.location.href);
        url.searchParams.delete("connect");
        window.history.replaceState(null, "", url);
    } catch (error) {
        console.warn(`${logHead} Could not strip connect deeplink from URL:`, error);
    }

    console.log(`${logHead} Connecting from deeplink: ${address.target}`);

    useDevicesStore().setPortOverride(address.target);
    useDevicesStore().select({ type: "manual" });

    connectDisconnect();
}

export function initializeConnectionSession() {
    const connectionStore = useConnectionStore();
    // tab_switch imports this module dynamically: a static import would cycle.

    EventBus.$on("device-handler:auto-select-serial-device", function () {
        if (
            // Any lease blocks it: an operation (a flash, a board probe) owns the link, or the
            // session holds it. During its own reboot the session's reconnect loop reconnects.
            !getConnectionManager().held.value &&
            !connectionStore.connectedTo &&
            !connectionStore.connectingTo &&
            // The listener must also stay off the CLI tab: a live CLI session is not an MSP
            // connection and taking the port would end it. The reconnect cycle has its own,
            // wider rule — it runs when a reboot has already ended that session.
            !["cli", "firmware_flasher"].includes(useNavigationStore().activeTab ?? "") &&
            useDevicesStore().autoConnect &&
            !isCliOnlyMode()
        ) {
            // selectActivePort points the selection at the device that sent this event.
            // Connect to it. Automatic: the next event retries a failure here.
            connectDisconnect({ automatic: true });
        }
    });

    // Serial and Bluetooth share these handlers: WebBluetooth turns gattserverdisconnected into the
    // same disconnect / removedDevice events, so save-and-reboot and removal need nothing BLE-specific.

    serial.addEventListener("removedDevice", (event: Event) => {
        const { detail } = event as CustomEvent<{ path?: string } | undefined>;
        // event.detail.path is now a stable per-device id (WebSerial: "serial_N"),
        // so this match is device-specific: removing device A no longer triggers a
        // disconnect when device B is the connected one. A manual target that is a serial
        // path (/dev/rfcomm0) matches its own removal too.
        if (addressMatchesPath(connectionStore.connectedTo, detail?.path)) {
            connectDisconnect();
        }
    });

    DeviceHandler.initialize();
    PortUsage.initialize();

    // On page unload (refresh / tab close) close the serial port so the FC
    // gets a clean disconnect and reconnection works without a physical replug.
    // Unconditional shutdown — ungated by isConnected/connect_lock. A page
    // unload mid-reconnect (loop still running) or while the flasher holds the
    // lock must still cancel the loop, stop timers and force-close the transport,
    // otherwise the FC is left holding a half-open port until a physical replug.
    window.addEventListener("pagehide", () => {
        console.log(`${logHead} Page unloading — shutting down connection state and force-closing transport`);
        getConnectionState().shutdown();
        stopRebootReconnect();
        closeRebootDialog();
        getConnectionManager().forceClose();
    });

    // After the transports are wired up: a manual/network target needs no device enumeration,
    // so a shared connect link can open right away.
    connectFromDeeplink();
}

/**
 * The flasher talks to the board itself (DFU or raw serial), so nothing may take the port
 * while it is open. The CLI tab is deliberately NOT here: the reconnect cycle only runs
 * because a reboot ended the CLI session, and refusing to reconnect there would strand the
 * user on a dead CLI tab.
 * @returns {boolean} true while the flasher is active
 */
function flasherOwnsPort() {
    return useNavigationStore().activeTab === "firmware_flasher";
}

/**
 * May the reconnect cycle connect right now? Read on every tick: Auto-Connect can be switched
 * off mid-window, and the user can walk into the flasher while the FC is still rebooting.
 * @returns {boolean}
 */
function rebootReconnectAllowed() {
    return useDevicesStore().autoConnect && !flasherOwnsPort();
}

function stopRebootReconnect() {
    if (rebootReconnectTimerId !== false) {
        // The id may be a timeout (flush phase) or an interval (retry phase); clear both — they
        // share an id space and clearing the wrong kind is harmless.
        clearTimeout(rebootReconnectTimerId);
        clearInterval(rebootReconnectTimerId);
        rebootReconnectTimerId = false;
    }
}

// Dismiss the reboot progress modal. Called when a user disconnect cancels the reboot — the
// dialog closes itself on a concluded window, but a cancel must not wait for its linger.
function closeRebootDialog() {
    const dialogStore = useDialogStore();
    if (dialogStore.activeDialog?.type === "RebootDialog") {
        dialogStore.close();
    }
}

function prepareDisconnect() {
    // Mark this as an intentional disconnect so the later protocol "disconnect" event
    // (handled by onClosed) does not run the unexpected-disconnect teardown on top of
    // finishClose(). Covers both the Disconnect button and the removedDevice route.
    getConnectionState().markIntentionalDisconnect();

    // Cancel any in-flight reboot reconnect so a user-initiated disconnect during the reboot
    // window is not undone by a retry. (The reboot retry itself reconnects via beginConnect,
    // which does not pass through here, so the loop is unaffected.)
    stopRebootReconnect();

    // NOTE: the reconnect window is NOT ended here. prepareDisconnect() is shared by the
    // user-disconnect path (beginDisconnect → concludeReboot(false) settles to IDLE) and the
    // mid-reboot disconnectForReboot() path (which must KEEP the REBOOTING/RECONNECTING phase so
    // the reconnect can continue). So the reconnect window is owned by those callers, not here.

    killAllTimeouts();
    killAllIntervals();
    tabSwitchCleanup(() => (useNavigationStore().tabSwitchInProgress = false));
}

function beginDisconnect() {
    console.log(`${logHead} Intentional disconnect (user action / removed device / failed handshake)`);
    prepareDisconnect();

    // A user-initiated disconnect during the reboot window must also dismiss the reboot modal —
    // prepareDisconnect() only stops the reconnect timers. (disconnectForReboot does NOT close it:
    // the modal must stay up while the reboot's own reconnect runs.)
    closeRebootDialog();

    // A user disconnect aborts any in-flight reboot in the connection state read-model.
    // (disconnectForReboot is mid-reboot and deliberately does NOT conclude.) The tab a save was
    // reopening goes with it, so a later, unrelated connect does not jump to it.
    getConnectionState().concludeReboot(false);
    dropTabAfterReconnect();

    releaseArming(finishClose);
}

// Disconnect when the FC is rebooting: identical to beginDisconnect but WITHOUT the
// enableArming MSP round-trip, which would hang waiting for a response the rebooting
// FC cannot send. Tears the (now-stale) connection down directly.
function disconnectForReboot() {
    console.log(`${logHead} Dropping stale link for reboot (flush timeout)`);
    prepareDisconnect();
    finishClose();
}

// App-level connection teardown WITHOUT dropping the transport: everything onClosed's
// paths do (listeners, flags, live-data timer, UI back to landing) except the
// close of the link (closeSessionLink). The GATT session stays open underneath.
function resetAppConnectionState() {
    resetConnection();
    teardownSessionUi();
    getConnectionState().setLinkOpen(false);
}

// End-of-window cleanup for a kept BLE link: if the reboot window closes without a live
// handshake, the kept GATT transport must not linger open behind a UI that says
// "disconnected". Drop it for real; a link that made it back to connected (or is
// mid-handshake, owned by its stall watchdog) is left alone.
function releaseKeptRebootLink() {
    const connectionStore = useConnectionStore();
    if (!rebootLinkKept) {
        return;
    }
    rebootLinkKept = false;
    // Skip while a connect attempt is in flight (connecting_to set, linkOpen not yet):
    // disconnecting under a live WebBluetooth.connect() would tear the device out from
    // under the coroutine. The attempt's own watchdog chain finishes the cleanup —
    // its handshake either completes or fails into the normal teardown.
    if (serial.connected && !isConnected() && !connectionStore.connectingTo) {
        // Already app-level disconnected — skip the redundant unexpected-disconnect teardown.
        getConnectionState().markIntentionalDisconnect();
        closeSessionLink();
    }
}

// BLE variant of disconnectForReboot: keep the GATT session OPEN through the reboot, reset
// only app-level state, and let the retry loop ride the existing session. Dropping and
// re-establishing the link is the fragile part — on Linux/BlueZ a rapid disconnect/connect
// cycle yields a "deaf" session (opens and enumerates, but no notifications arrive).
function softResetForReboot() {
    console.log(`${logHead} Keeping BLE link through reboot — app-level reset only (flush timeout)`);
    prepareDisconnect();
    resetAppConnectionState();
    // prepareDisconnect() armed intentionalDisconnect to suppress teardown for a close it
    // triggers — but this path keeps the link and triggers no close, so nothing consumes the
    // flag. Clear it, or a later genuine drop's onClosed reads it stale and skips
    // finishUnexpectedDisconnect().
    getConnectionState().clearIntentionalDisconnect();
    rebootLinkKept = true;
}

// Explicit disconnect entry point. Safer than `connectDisconnect()` for
// callers that know they want to disconnect, because it does not flip back to
// "connect" if `isConnected` has already been toggled off (e.g. when the UI
// state still shows "connected" but the internal flag just changed).
export function disconnect() {
    const connectionStore = useConnectionStore();
    if (connectionStore.connectLock || !isConnected()) {
        return;
    }
    beginDisconnect();
}

/**
 * The connection store's connectingTo is set while an attempt is in flight. A second open() on the same SerialPort
 * gives an InvalidStateError, and its failure dialog hides that the first attempt was good. The
 * reboot loop and the auto-select listener each make this test before they call
 * connectDisconnect(). Make it here, for all callers. Nothing selected, or a DFU device (which is
 * flashed, not connected), cannot start one.
 * @param address - the resolved selection
 * @returns true when a connect attempt can start now
 */
function canStartConnectionAction(address: ResolvedAddress | null): address is ConnectableAddress {
    const connectionStore = useConnectionStore();
    return !connectionStore.connectLock && !connectionStore.connectingTo && isConnectable(address);
}

/**
 * @param address - the resolved selection, with the manual target and virtual version taken now
 * @param automatic - the app started this attempt, not the user
 */
function beginConnect(address: ConnectableAddress, automatic: boolean) {
    const connectionStore = useConnectionStore();
    // The user connects to another device while a reboot waits for its own device: the user
    // ends the reboot, as a user disconnect does. Else the reboot cycle acts on the new link (at
    // the flush it drops or resets the link that it takes for the rebooted one), and the new
    // connect inherits the reboot phase and the tab that a save was going to open. A BLE link kept
    // through the reboot is closed here: serial.connect changes the transport without closing the
    // old one. Its close mark is consumed below.
    const state = getConnectionState();
    if (!automatic && state.isRebootWindowOpen && !sameAddress(address, state.rebootTarget?.address ?? null)) {
        stopRebootReconnect();
        releaseKeptRebootLink();
        closeRebootDialog();
        state.concludeReboot(false);
        dropTabAfterReconnect();
    }

    // Finish the teardown of the old link first, as if its close had already ended. The mark
    // means that we started a close and its "disconnect" event did not reach onClosed yet:
    // - the close is still running, and serial.connect drops its event (the close is replaced);
    // - the transport returned early and sends no event (e.g. WebBluetooth when closeRequested
    //   is already set).
    // onClosed consumes the mark. Do this before the new attempt sets connectingTo or adds its
    // listeners, so that onClosed does not see the new attempt.
    if (getConnectionState().intentionalDisconnect) {
        onClosed(true);
    }

    const lease = holdSessionLease();
    if (!lease) {
        console.log(`${logHead} Connect refused: "${getConnectionManager().operation?.owner}" holds the link`);
        return;
    }

    console.log(`${logHead} Connecting to: ${describeAddress(address)}`);
    // The address as connected: a later edit of the manual target or virtual version does not
    // change what the connection is labelled as or compared against.
    connectionStore.connectingTo = address;

    // lock port select & baud while we are connecting / connected
    useDevicesStore().setPickerDisabled(true);

    // Safety net for the pre-open phase: some protocols (e.g. a ws:// endpoint that errors
    // before onopen) never emit a "connect" event, so onOpen never runs to clear connecting_to
    // and the Connect button would spin forever. If the attempt neither opens nor becomes valid
    // within the window, recover the UI and tell the user. The disconnect-during-connect path in
    // onClosed normally handles this sooner; this covers protocols that signal nothing at all.
    // Manual/TCP targets (e.g. an ELRS Wi-Fi module) have a longer handshake over a slow AP, so
    // give them a wider window than the enumerated-serial default before the safety net calls
    // the attempt failed.
    const connectAttemptTimeout = address.type === "manual" ? 20000 : 10000;
    addTimeout(
        "connectAttempt",
        function () {
            if (connectionStore.connectingTo && !connectionStore.connectionValid) {
                abortConnection("connectionFailed");
            }
        },
        connectAttemptTimeout,
    );

    // Set up event listeners for non-virtual connections
    const virtual = address.type === "virtual";
    if (!virtual) {
        serial.removeEventListener("connect", connectHandler);
        serial.addEventListener("connect", connectHandler);

        serial.removeEventListener("disconnect", disconnectHandler);
        serial.addEventListener("disconnect", disconnectHandler);

        getConnectionState().attemptStarted(automatic);
    }

    void lease.connect(address, { baudRate: DEFAULT_BAUDS }, virtual ? openVirtual : undefined);
    console.log("Press Ctrl+I to open CLI panel");
}

/**
 * Toggle the connection.
 * @param {{automatic?: boolean}} [options] - automatic: the app started this, not the user
 */
export function connectDisconnect({ automatic = false } = {}) {
    const connectionStore = useConnectionStore();
    if (connectionStore.connectLock) {
        return;
    }

    // The flasher owns the port while FLASHING; hard-block connect/disconnect
    // (defence-in-depth alongside connect_lock, for flows that grab the raw port).
    // FLASHING is cleared by the flasher's exits and, as a safety net, by
    // resetConnection — so a post-flash reconnect is never blocked.
    if (getConnectionState().isFlashing) {
        console.log(`${logHead} connect/disconnect ignored — flashing in progress`);
        return;
    }

    // GUI control overrides the user control

    if (isConnected()) {
        beginDisconnect();
    } else {
        const address = useDevicesStore().resolvedSelection();
        if (!canStartConnectionAction(address)) {
            return;
        }
        beginConnect(address, automatic);
    }

    registerCliHotkey();
}

function finishClose() {
    const connectionStore = useConnectionStore();
    const fcStore = useFlightControllerStore();
    const wasConnected = connectionStore.connectionValid;

    if (semver.lt(fcStore.config.apiVersion, API_VERSION_1_46)) {
        // close reset to custom defaults dialog
        (document.getElementById("dialogResetToCustomDefaults") as HTMLDialogElement | null)?.close();
    }

    closeSessionLink();

    if (connectionStore.virtualMode) {
        onClosed(true);
    }

    // close problems dialog
    document.getElementById("dialogReportProblems-closebtn")?.click();

    // unlock port select & baud
    useDevicesStore().setPickerDisabled(false);

    if (wasConnected) {
        // close cliPanel if left open; dismiss Pinia dialogs (e.g. InteractiveDialog, or
        // InformationDialog from showVersionMismatchAndCli) so disconnect does not leave a modal open
        const dialogStore = useDialogStore();
        const activeType = dialogStore.activeDialog?.type;
        if (activeType === "InteractiveDialog" || activeType === "InformationDialog") {
            dialogStore.close();
        }
    }

    teardownSessionUi();

    getConnectionState().setLinkOpen(false);
}

// Complete the teardown for an UNEXPECTED disconnect (cable unplug / FC reboot / BLE drop).
// finishClose() is never reached on this path because the protocol only emits a "disconnect"
// event (no "removedDevice") for BLE/Capacitor/WebSocket/TCP. Deliberately does NOT call
// releaseArming — the link is already gone, so that MSP callback would never fire.
function finishUnexpectedDisconnect() {
    // Clear this connection's handshake watchdogs. addTimeout does NOT de-duplicate
    // names, so a stale timer left armed here would fire into a healthy successor connection.
    removeTimeout("connecting");
    removeTimeout("connectAttempt");

    // Before the UI teardown, so a late removedDevice cannot re-enter connectDisconnect()
    // against a still-"connected" state.
    getConnectionState().setLinkOpen(false);

    teardownSessionUi();
}

// Drop a connection whose MSP handshake stalled during the reboot retry loop, without
// ending the loop: the FC is still booting, so close the dead link and let the next tick
// try again. Not disconnectForReboot() — its prepareDisconnect() would stopRebootReconnect().
function dropStalledRebootConnection() {
    // onOpen advanced the phase to HANDSHAKING; re-assert the reconnect phase so
    // notifyClosed() leaves the window open and selectActivePort() keeps aiming at the
    // rebooting device instead of falling back mid-retry.
    getConnectionState().reconnectStarted();

    // On a kept BLE link, keep riding the known-good session (app-level reset only) and
    // let the next tick re-handshake — dropping it would force the deaf-session reconnect
    // the kept link exists to avoid. Not prepareDisconnect(): its stopRebootReconnect
    // would kill the live retry interval.
    if (rebootLinkKept && serial.connected) {
        resetAppConnectionState();
        return;
    }

    getConnectionState().markIntentionalDisconnect();
    finishClose();
}

function setConnectionTimeout() {
    const connectionStore = useConnectionStore();
    // A reboot-driven reconnect stalls fast and retries: the loop is alive, so a link
    // that opened but never answers MSP belongs to a still-booting FC. The normal 10s
    // wait would eat the remaining reboot window (the loop skips ticks while a
    // connection is open) and its FAILED/connectDisconnect path would end the window.
    // With Auto-Connect off or in the flasher tab the loop does not retry: use the normal path.
    const duringRebootLoop = rebootReconnectTimerId !== false && rebootReconnectAllowed();

    // disconnect after the timeout with error if we don't get IDENT data
    addTimeout(
        "connecting",
        function () {
            if (connectionStore.connectionValid) {
                return;
            }

            // Re-check the loop live: it may have ended (or been cancelled) while we
            // stalled, in which case the normal failure path below owns the teardown.
            if (rebootReconnectTimerId !== false && rebootReconnectAllowed()) {
                // Progress-based deadline: bytes in the last stall slice mean the FC is
                // answering, just slowly (BLE bridges chunk MSP into small GATT frames) —
                // grant another slice rather than restart the handshake. Only a silent
                // link is dropped. The reboot window waits for this handshake, so a link that
                // keeps sending bytes but never completes the handshake can extend the window.
                if (rebootHandshakeSawTraffic) {
                    rebootHandshakeSawTraffic = false;
                    setConnectionTimeout();
                    return;
                }
                console.log(`${logHead} Handshake stalled during reboot reconnect — dropping link to retry`);
                dropStalledRebootConnection();
                return;
            }

            gui_log(i18n.getMessage("noConfigurationReceived"));

            // Bounded HANDSHAKING timeout — the FC opened the link but
            // never completed the MSP chain. HANDSHAKING -> FAILED; the
            // disconnect below tears it down (-> onClosed -> notifyClosed -> IDLE).
            getConnectionState().setPhase(ConnPhase.FAILED);
            connectDisconnect();
        },
        duringRebootLoop ? REBOOT_HANDSHAKE_STALL_MS : 10000,
    );
}

function resetConnection() {
    // Safety net: any normal teardown clears a lingering FLASHING state, so the
    // hard-block above can never strand a post-flash reconnect even if a flasher
    // exit path missed its endFlashing().
    getConnectionState().endFlashing();

    // Remove them whatever the selection is now: after an unplug the selection can fall back to
    // virtual before this runs. A virtual connect does not add them.
    serial.removeEventListener("connect", connectHandler);
    serial.removeEventListener("disconnect", disconnectHandler);

    resetApplication();

    // unlock port select & baud
    useDevicesStore().setPickerDisabled(false);
}

function abortConnection(messageKey?: string) {
    removeTimeout("connecting"); // kill post-open connecting timer
    removeTimeout("connectAttempt"); // kill pre-open watchdog

    // Read before the phase changes below, which ends the attempt it describes.
    const reportFailure = getConnectionState().failureIsUserFacing;
    // A retry of the reboot reconnect loop failed (its open, or its handshake). The loop tries
    // again on its next tick, and the reboot window ends the wait. With Auto-Connect off or in the
    // flasher tab the loop does not retry, so the failure is reported as usual.
    const rebootRetry =
        rebootReconnectTimerId !== false && getConnectionState().isRebootWindowOpen && rebootReconnectAllowed();

    // Default message reflects how far the attempt got: a port that already opened but failed
    // the handshake (e.g. invalid API version) did not "fail to open". A manual/TCP/WebSocket
    // target (e.g. an ELRS Wi-Fi bridge) never opens a "serial port" either, so report a
    // network-appropriate failure rather than the misleading serial one.
    const connectionStore = useConnectionStore();
    const isManualTarget =
        connectionStore.connectingTo?.type === "manual" || isNetworkAddress(connectionStore.connectingTo);
    const effectiveKey =
        messageKey ?? (connectionStore.connectedTo || isManualTarget ? "connectionFailed" : "serialPortOpenFail");
    const message = i18n.getMessage(effectiveKey);

    if (rebootRetry) {
        // Keep the reconnect phase, as for a stalled handshake (dropStalledRebootConnection).
        // FAILED is not a reconnecting phase: selectActivePort() would then move the selection
        // off the rebooting device before the next tick.
        getConnectionState().reconnectStarted();
    } else {
        // A failed handshake (invalid/garbage API version) is a HANDSHAKING -> FAILED edge.
        // onClosed does not run for this attempt (resetConnection removes its listener), so the
        // phase stays FAILED until the next attempt moves it to CONNECTING. FAILED is not a
        // reconnecting phase, so selectActivePort() resumes its normal fallback rather than
        // staying aimed at a dead target.
        getConnectionState().setPhase(ConnPhase.FAILED);
    }

    connectionStore.connectedTo = null;
    connectionStore.connectingTo = null;

    // The log panel keeps every failure; only the dialog is withheld. The loop retries a
    // failed reboot retry, and the reboot dialog reports a window that ends without a reconnect.
    gui_log(message);
    if (reportFailure && !rebootRetry) {
        showConnectionFailedDialog(message);
    }

    resetConnection();
    // The transport can still wait for an earlier close before it opens. Cancel that open:
    // otherwise the port opens later with nobody listening, and stays held.
    sessionLease?.cancelPendingOpen();

    // On a BLE link kept through the reboot, keep riding the session and let the next tick
    // handshake again, as for a stalled handshake: a new session can be deaf (Linux/BlueZ).
    if (rebootRetry && rebootLinkKept && serial.connected) {
        getConnectionState().setLinkOpen(false);
        return;
    }
    closeRejectedLink();
}

/**
 * A handshake that fails after the open (for example, an API version that cannot be parsed) leaves
 * the link open. Close it, or the port stays held and the next connect cannot open it. Call this
 * after resetConnection: it removes the disconnect listener, so onClosed does not tear down twice.
 * Do not use finishClose or connectDisconnect here: finishClose compares the API version with
 * semver, which throws on the unparseable versions that this path rejects.
 */
function closeRejectedLink() {
    const connectionState = getConnectionState();
    if (!connectionState.linkOpen) {
        return;
    }
    connectionState.setLinkOpen(false);
    // A real close ends a BLE link kept through a reboot, as in onClosed.
    rebootLinkKept = false;
    closeSessionLink();
}

// Surface a connection failure to the user with a dismissible dialog, not just a log line
// that is easy to miss. `text` may contain HTML markup (InformationDialog renders it).
function showConnectionFailedDialog(text: string, title = i18n.getMessage("connectionFailedTitle")) {
    const dialogStore = useDialogStore();
    dialogStore.open(
        "InformationDialog",
        {
            title,
            text,
            confirmText: i18n.getMessage("close"),
        },
        {
            confirm: () => dialogStore.close(),
        },
    );
}

function onClosed(result: unknown) {
    const connectionStore = useConnectionStore();
    // A "disconnect" that arrives while we are still in the connect phase (onOpen never ran, so
    // the link never became valid) is a *failed connection attempt*, not the loss of an
    // established link — e.g. a ws:// endpoint refused before onopen, which dispatches only
    // "disconnect" and never "connect". Recover the Connect button and tell the user instead of
    // running the established-connection teardown.
    if (
        connectionStore.connectingTo &&
        !connectionStore.connectionValid &&
        !getConnectionState().intentionalDisconnect
    ) {
        abortConnection("connectionFailed");
        return;
    }

    gui_log(i18n.getMessage(result ? "serialPortClosedOk" : "serialPortClosedFail"));

    clearConnectionTimestamp();

    console.log(`${logHead} Connection closed:`, result);

    // A real transport close ends any kept-BLE-link session: after this, a stalled
    // handshake means a re-established (possibly deaf) session, not the pre-reboot one.
    rebootLinkKept = false;

    // USB/cable disconnect invokes this path (not finishClose). Clear any Pinia modal
    // (e.g. InformationDialog from showVersionMismatchAndCli) so it does not linger — but
    // NOT the reboot progress dialog: a reboot's own port-drop lands here, and the dialog
    // dismisses itself once the reconnect cycle concludes the window.
    const dialogStore = useDialogStore();
    if (dialogStore.activeDialog?.type !== "RebootDialog") {
        dialogStore.close();
    }

    resetConnection();

    // onClosed runs for BOTH disconnect paths: intentional (finishClose → closeSessionLink()
    // → protocol "disconnect" event, which fires on a later microtask) and unexpected (unplug /
    // FC reboot / BLE drop). Read-and-reset the guard here — it cannot be cleared in finishClose(),
    // which returns before this microtask runs. Intentional disconnects are already fully torn
    // down by finishClose(); for unexpected ones complete the same UI teardown now.
    const wasIntentional = getConnectionState().consumeIntentionalDisconnect();
    if (!wasIntentional) {
        finishUnexpectedDisconnect();
    }

    // Single teardown convergence point — settle the connection state to IDLE for both
    // intentional and unexpected closes. A reboot's link drop is left alone
    // (notifyClosed ignores REBOOTING/RECONNECTING); its conclude settles it.
    getConnectionState().notifyClosed();

    // Raise the dead-link notice now that teardown has settled: the dialog dismissal above
    // (and finishClose's own) would otherwise clobber a dialog opened by the watchdog before
    // this event fired.
    if (connectionTimeoutPending) {
        connectionTimeoutPending = false;
        showConnectionFailedDialog(
            i18n.getMessage("connectionLostUnresponsive"),
            i18n.getMessage("connectionLostTitle"),
        );
    }
}

/**
 * Idle window, in milliseconds, of complete FC silence before the link is treated as dead.
 *
 * A single MSP request exhausting its retries spans only `MSP.MAX_RETRIES × MSP.TIMEOUT`
 * (~3 s) of silence — a threshold a high-latency transport (WiFi/TCP bridge, BLE) can cross
 * on a transient spike while the link is otherwise healthy. This window is set above one
 * request's retry span so a lone slow request never triggers teardown, yet short enough that
 * a genuinely hung FC is dropped promptly.
 *
 * @constant {number}
 */
const DEAD_LINK_TIMEOUT = 5000;

/**
 * `MSP.onTimeout` hook — runs when an errorAware request exhausts `MSP.MAX_RETRIES`.
 *
 * A single exhausted request does not imply the FC is gone, so teardown is gated on the link's
 * measured liveness rather than one request's failure. `MSP.last_received_timestamp` advances on
 * every inbound byte, so any traffic within {@link DEAD_LINK_TIMEOUT} means the FC is responsive
 * but slow — the link is kept open for the poller to retry. Only uninterrupted silence for the
 * full window is classified as a dead link.
 *
 * A hung FC keeps the transport physically open, so no `disconnect` event fires on its own. When
 * the link is dead this mirrors the reboot teardown path: it flags the disconnect as intentional
 * (so {@link onClosed} skips unexpected-disconnect handling) and closes without the
 * `enableArming` round-trip, which would itself hang against the dead FC. Re-entrancy is
 * bounded by the `isConnected()` guard — teardown clears `MSP.onTimeout` and the connection-valid
 * flag before a subsequent timeout can re-enter.
 *
 * @returns {void}
 */
function handleConnectionTimeout() {
    if (!isConnected()) {
        return;
    }

    const lastReceived = MSP.last_received_timestamp;
    if (lastReceived !== null && Date.now() - lastReceived < DEAD_LINK_TIMEOUT) {
        // Inbound traffic within the window: the FC is responding, just slowly — keep the link.
        return;
    }

    connectionTimeoutPending = true;
    prepareDisconnect();
    getConnectionState().concludeReboot(false);
    dropTabAfterReconnect();
    finishClose();
}

export function reinitializeConnection() {
    const connectionStore = useConnectionStore();
    // Virtual has no FC to reboot: toggle the fake link, and toggle it back with Auto-Connect
    // on. No reboot window — nothing is going away that we have to wait for, and the phase
    // follows the toggle instead of being declared CONNECTED before the reconnect runs.
    if (connectionStore.virtualMode) {
        connectDisconnect();
        if (useDevicesStore().autoConnect) {
            setTimeout(() => connectDisconnect({ automatic: true }), 500);
        }
        return;
    }

    // Open the reboot window in the connection state: the single owner of the reboot
    // lifecycle's start time, duration, phase — and which device it is waiting for, captured
    // now while that device is still listed.
    openRebootWindow();

    // openRebootWindow() above sets the connection state to REBOOTING. selectActivePort() then
    // reports isReconnecting and keeps the current selection. It does not change the selection
    // to the expert-mode virtual or manual device while the FC is off the port list, and it
    // re-points the selection when the device returns under a new id.

    // Send reboot command to the flight controller
    MSP.send_message(MSPCodes.MSP_REBOOT, false, false);

    // A BLE/manual link survives the reboot command (only the MCU restarts), so
    // connectionValid stays stale-true until the flush drops it ~1.5s later. Force it
    // false now so the reboot dialog and retry loop wait for a real reconnect.
    connectionStore.connectionValid = false;

    // One reconnect cycle for every hardware target. It owns the window: it waits for the FC
    // to answer, retries while Auto-Connect is on, and concludes on success or timeout —
    // including for serial, which previously had no owner at all and relied on a device event
    // reaching the auto-select listener.
    const activeTab = useNavigationStore().activeTab;
    if (activeTab === "cli" || activeTab === "presets") {
        console.log(`${logHead} Rebooting in ${activeTab} tab, skipping reboot dialog`);
        gui_log(i18n.getMessage("deviceRebooting"));
    } else {
        showRebootDialog();
    }

    rebootReconnect();
}

/**
 * Drive a reconnect for a reboot initiated OUTSIDE this module (CLI `save`/`exit` via
 * useMspCliSession, which already rebooted the FC — so no MSP_REBOOT is sent). Needed
 * for transports that never re-enumerate (BLE, manual/TCP): they emit no addedDevice for a
 * reboot, so nothing else would trigger the reconnect. Runs the same flush -> drop-stale-link
 * -> retry cycle as a BLE/manual Save & Reboot; Auto-Connect is honored inside rebootReconnect().
 */
export function scheduleRebootReconnect() {
    // A window from prepareRebootReconnect() keeps the target that it recorded before the port
    // closed. Open the window again with that target, to start its clock when the cycle starts.
    const target = getConnectionState().rebootTarget;
    openRebootWindow(target ?? undefined);
    // A BLE, manual or USB-UART bridge link survives the reboot, so connectionValid stays true
    // until the flush drops the link. Set it false now, as Save & Reboot does, so that no tab
    // starts a request on the rebooting FC. The flush drops these links also when the FC did not
    // reboot. A native USB port closes on the reboot; when a save did not reboot the FC, its
    // link stays open and valid, so it is not changed.
    if (isDrivenRebootTarget(target) || linkSurvivesReboot(target)) {
        useConnectionStore().connectionValid = false;
    }
    rebootReconnect();
}

/**
 * Open the reboot window before a CLI command that reboots the FC (`save`, `exit`). The port
 * closes during or after the command. Without the window, the close clears
 * the connected address and a removedDevice event moves the selection to a fallback (another
 * device, or virtual or manual in expert mode), and the reconnect then goes there. Save & Reboot
 * opens its window before MSP_REBOOT for the same reason. Call scheduleRebootReconnect() after
 * the command, also when the command fails.
 */
export function prepareRebootReconnect() {
    openRebootWindow();
}

/**
 * Close the reboot window from prepareRebootReconnect() when the FC refused the command and does
 * not reboot (a `save` that replies `###ERROR`). The link stays open, so no reconnect starts.
 */
export function cancelRebootReconnect() {
    getConnectionState().concludeReboot(useConnectionStore().connectionValid);
}

// A reboot window that ends without a reconnect (timed out, Auto-Connect off, board unplugged)
// drops the tab a save-and-reboot was heading for, so a later, unrelated connect opens the
// remembered tab or Setup instead of jumping to it.
function dropTabAfterReconnect() {
    useNavigationStore().tabAfterReconnect = null;
}

// Drive the disconnect/reconnect cycle for a BLE/manual reboot. The link bounces (or survives)
// as the FC restarts, and no single disconnect event marks "FC ready". Runs whether or not the
// reboot dialog is shown.
function rebootReconnect() {
    const connectionStore = useConnectionStore();
    // Cancel any prior reboot cycle (e.g. a second Save-and-Reboot within the window) so we
    // never run two overlapping retry loops.
    stopRebootReconnect();

    rebootReconnectTimerId = setTimeout(() => {
        // The target recorded when the reboot started: by now the selection can have changed,
        // and the device can be off the list.
        const rebootTarget = getConnectionState().rebootTarget;
        const driven = isDrivenRebootTarget(rebootTarget);

        // Only a driven link is dropped here. It survives the reboot — just the MCU restarts —
        // and gets no disconnect event, so without this the app holds a dead connection. A
        // serial link that is still open means the FC did not reboot after all (or the OS has
        // not noticed yet): dropping it would tear down a working connection and bounce the
        // user off the tab they just opened, which is what leaving the CLI tab does. Leave it
        // to the transport. The exception is a BLE target about to auto-reconnect: keep its
        // GATT session (softResetForReboot), because re-establishing it produces deaf sessions
        // on Linux/BlueZ. A serial port behind a USB-UART bridge also survives the reboot (the
        // bridge does not re-enumerate), so it is closed and reopened like a manual link.
        if ((driven || linkSurvivesReboot(rebootTarget)) && isConnected()) {
            const keepBleLink = rebootTarget?.address?.type === "bluetooth" && useDevicesStore().autoConnect;
            if (keepBleLink) {
                softResetForReboot();
            } else {
                disconnectForReboot();
            }
        }

        // Auto-Connect is read live (not snapshotted at reboot start) so toggling it off
        // mid-window takes effect. With it off a driven target has nothing left to wait for —
        // the link is down and nothing will reconnect it — so end the window now. Serial waits
        // for its port to re-enumerate (below) so the user can reconnect to a device that is
        // actually back.
        if (driven && !rebootReconnectAllowed()) {
            rebootReconnectTimerId = false;
            getConnectionState().concludeReboot(false);
            dropTabAfterReconnect();
            return;
        }

        // Entering the retry phase: REBOOTING -> RECONNECTING in the connection state read-model.
        // A handshake that started before the flush (the user connected again) keeps HANDSHAKING,
        // so that the loop waits for it. If the flush dropped its link, no handshake runs.
        if (getConnectionState().state !== ConnPhase.HANDSHAKING || !isConnected()) {
            getConnectionState().reconnectStarted();
        }

        // Wait for the rebooted FC. With Auto-Connect on, retry the connection: early attempts
        // may reach a still-booting FC and get dropped; the device stays listed (we never remove
        // it on disconnect), so a later attempt succeeds once it is stable. connectDisconnect
        // takes the connect branch (isConnected is false). With Auto-Connect on, a serial device
        // that re-enumerates is normally connected by the addedDevice listener before a tick
        // comes round — this loop is the backstop for when that event does not arrive, and the
        // owner that ends the window either way.
        rebootReconnectTimerId = setInterval(() => {
            // Stop when the window has run out OR another owner already concluded it:
            // the reboot dialog's check timer and this loop share one window, and
            // whoever reaches the deadline first nulls it — a closed window reads as
            // not-expired, so a live loop must treat "no longer open" as a stop too.
            const state = getConnectionState();
            const timedOut = state.rebootWindowExpired || !state.isRebootWindowOpen;
            // Read live: Auto-Connect can be switched off mid-window, and the user can walk
            // into a tab that owns the port while the FC is still rebooting.
            const mayConnect = rebootReconnectAllowed();
            // Auto-Connect off: nothing will reconnect, so the wait ends as soon as there is
            // nothing left to wait for — our device listed again for serial, immediately for a
            // driven target (its link is already down). The question is about THIS device, not
            // about port count: a machine with other serial ports must not end the wait while
            // the rebooting one is still away.
            const target = state.rebootTarget;
            const ourDeviceBack = target?.device
                ? Boolean(DeviceHandler.findDescribedDevice(target.device))
                : DeviceHandler.isListedDevice(useDevicesStore().selected);
            // A tab that owns the port ends the window without waiting for the device (after a
            // retry that is opening settles, below): holding it open keeps selectActivePort
            // pinned to the serial selection, which is exactly what stops the flasher from
            // picking up the board.
            const waitedOut = !mayConnect && (driven || flasherOwnsPort() || ourDeviceBack);

            // A retry that still runs settles before the window ends. An open ends when it opens,
            // or when its connectAttempt watchdog (10 s, 20 s for a manual target) fires. If the
            // window ended first, the session lease would end while the open runs, and an open
            // that completes then has no owner (#5889 task 9). A handshake (HANDSHAKING) ends when
            // it connects, or when it fails; the window then reports the result once. A serial link
            // that the flush kept open (the FC did not reboot) runs no handshake, so the window
            // still ends at its deadline. This also delays a window that Auto-Connect off or the
            // flasher tab ends. An open that completes after its watchdog is a separate case: the
            // transport must close it (serial.cancelPendingOpen).
            const retryRunning = Boolean(connectionStore.connectingTo) || state.state === ConnPhase.HANDSHAKING;
            if (!connectionStore.connectionValid && retryRunning && state.isRebootWindowOpen) {
                return;
            }
            if (connectionStore.connectionValid || timedOut || waitedOut) {
                stopRebootReconnect();
                // The reboot window has closed (reconnected, timed out, or nothing left to wait
                // for): concludeReboot settles to IDLE so normal selection resumes. A kept BLE
                // link that never made it back to connected is dropped for real here.
                getConnectionState().concludeReboot(connectionStore.connectionValid);
                if (!connectionStore.connectionValid) {
                    dropTabAfterReconnect();
                    reportRebootFailure(mayConnect);
                }
                releaseKeptRebootLink();
                return;
            }
            if (mayConnect && !isConnected() && !connectionStore.connectingTo) {
                // Re-derive the kept-link flag from protocol truth before reconnecting.
                // A real transport close normally clears it via onClosed, but between
                // attempts the session's disconnect listener is detached
                // (resetConnection), so a drop in that gap goes unheard — and a session
                // re-established after it must NOT be soft-ridden as "known-good".
                if (rebootLinkKept && !serial.connected) {
                    rebootLinkKept = false;
                }

                // Drain any leftover MSP state from the reboot command (queued resends and
                // their callbacks) before the fresh handshake, so stale reboot-command
                // traffic can't collide with the new connection's request chain.
                MSP.disconnect_cleanup();

                // selectActivePort keeps the current selection during a reconnect
                // (isReconnecting). The selection points at the device from before the reboot.
                // The attempt fails while that device is absent. The loop then tries again.
                connectDisconnect({ automatic: true });
            }
        }, REBOOT_RECONNECT_RETRY_MS);
    }, REBOOT_FLUSH_DELAY_MS);
}

/**
 * Reports a reboot window that ends without a reconnect. While the loop retried, it kept the
 * failures of its retries quiet (abortConnection), so the end of the window reports them. The
 * reboot dialog shows the result itself; the CLI and Presets tabs do not show that dialog.
 * @param retried - the loop retried the connect (Auto-Connect on, no flasher tab)
 */
function reportRebootFailure(retried: boolean) {
    if (!retried || useDialogStore().activeDialog?.type === "RebootDialog") {
        return;
    }
    const message = i18n.getMessage("rebootFlightControllerFailed");
    gui_log(message);
    showConnectionFailedDialog(message);
}

function showRebootDialog() {
    gui_log(i18n.getMessage("deviceRebooting"));

    // The dialog is a view of the reboot window: it renders progress from the window the
    // reconnect cycle opened, reports what that cycle concluded, and closes itself. It does
    // not decide when the reboot is over — that owner is rebootReconnect().
    useDialogStore().open("RebootDialog");
}
