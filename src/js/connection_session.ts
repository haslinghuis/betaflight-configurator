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
 * The interactive MSP session. It holds the session lease and owns the connect, the disconnect,
 * the failure path and the reboot reconnect. serial_backend.ts gets the session hooks at each
 * handshake, so it does not import this module.
 */
import { i18n } from "./localization";
import MSP from "./msp";
import MSPCodes from "./msp/MSPCodes";
import { mspHelper } from "./msp/MSPHelper";
import PortUsage from "./port_usage";
import Discovery from "./discovery";
import { isPersistentUsbBridge } from "./protocols/devices";
import { gui_log } from "./gui_log";
import { parseConnectDeeplink } from "./utils/connectDeeplink";
import { serial } from "./serial";
import {
    addressMatchesPath,
    describeAddress,
    isConnectable,
    isListedAddress,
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
import { tabSwitchCleanup } from "./tab_adapters";
import { addTimeout, killAllIntervals, killAllTimeouts, removeTimeout } from "./timers";
import { useNavigationStore } from "../stores/navigation";
import {
    clearConnectionTimestamp,
    endHandshakeAttempt,
    isCliOnlyMode,
    onOpen,
    onOpenVirtual,
    registerCliHotkey,
    resetApplication,
    teardownConnectionUi,
    type SessionHooks,
} from "./serial_backend";
import { getConnectionManager, getConnectionState } from "../stores/connectionInstances";

const logHead = "[CONNECTION-SESSION]";

// The reboot cycle that owns the open reboot window, or null. Only this cycle acts.
let currentCycle: RebootCycle | null = null;

const isConnected = () => getConnectionState().linkOpen;

const REBOOT_CONNECT_MAX_TIME_MS = 10000;
// A BLE bridge (SpeedyBee) accepts GATT connections while the FC boots and drops them when the
// FC resets the bridge. Thus the first attempts after a reboot fail, and driven links need more time.
const REBOOT_CONNECT_MAX_TIME_DRIVEN_MS = 20000;
// A BLE, manual or TCP link survives an FC reboot and gets no disconnect event. The reboot cycle waits
// for the reboot command to flush, drops the stale link, then retries at this interval.
const REBOOT_FLUSH_DELAY_MS = 1500;
const REBOOT_RECONNECT_RETRY_MS = 1000;
// The handshake stall limit during a reboot reconnect. The normal 10 s timeout would use all of
// the reboot window, because the loop skips ticks while a link is open.
const REBOOT_HANDSHAKE_STALL_MS = 3000;
// The BLE link stays open across the current reboot (softResetForReboot). A real close clears it.
let rebootLinkKept = false;

// Taken at a connect, kept through a reboot window, released by endSessionIfOver().
let sessionLease: Lease | null = null;

/** @returns the session lease that the session holds, or a new one; null when another owner holds a lease */
function holdSessionLease(): Lease | null {
    if (!sessionLease || sessionLease !== getConnectionManager().session) {
        sessionLease = getConnectionManager().acquireSession("connection_session");
    }
    return sessionLease;
}

/** Releases the session lease when no reboot window, open link or connect attempt is left. */
function endSessionIfOver() {
    const state = getConnectionState();
    if (state.isRebootWindowOpen || state.linkOpen || useConnectionStore().connectingTo) {
        return;
    }
    sessionLease?.release();
    sessionLease = null;
}

function closeSessionLink() {
    void sessionLease?.disconnect();
}

/**
 * BLE, manual and listed TCP (mDNS) links do not re-enumerate after an FC reboot and get no
 * disconnect event: the bridge keeps the link open.
 */
function isDrivenRebootTarget(target: RebootTarget | null): boolean {
    const type = target?.address?.type;
    return type === "bluetooth" || type === "manual" || type === "tcp";
}

/** A serial port behind a USB-UART bridge stays open across an FC reboot. */
function linkSurvivesReboot(target: RebootTarget | null): boolean {
    const device = target?.device;
    return Boolean(device && isPersistentUsbBridge(device.vendorId, device.productId));
}

/**
 * Records the device that a reboot waits for, while it is still listed. Use the open link: a
 * device event can move the selection away from a manual link. The selection applies only when
 * no link is open (a CLI save closes the port before the reboot).
 */
function snapshotRebootTarget(): RebootTarget {
    const devicesStore = useDevicesStore();
    const connectedTo = useConnectionStore().connectedTo;
    return {
        address: connectedTo ?? devicesStore.resolvedSelection(),
        device: Discovery.describeDevice(connectedTo ?? devicesStore.selected),
    };
}

/** Opens the reboot window. BLE/manual reboots get the longer window. */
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
};

function connectHandler(event: Event) {
    // Set linkOpen before onOpen: its handshake can abort synchronously, and abortConnection reads it.
    const { detail } = event as CustomEvent<unknown>;
    if (detail) {
        removeTimeout("connectAttempt");
        getConnectionState().setLinkOpen(true);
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
 * Ends the session operation (the OSD font upload) before the UI teardown: switchTab is rejected
 * while an operation lease is held, which leaves a blank content area.
 *
 * The dialogs of the session close too, also the covered ones: they must not come back without the
 * link. The reboot dialog closes itself when the window ends.
 * @param keepNotices - keep the notices and the quick CLI panel, for example to tell why a connect
 * failed, or during a reboot
 */
function teardownSessionUi({ keepNotices }: { keepNotices: boolean }) {
    useDialogStore().closeAll(({ type }) => {
        const isNotice = type === "InformationDialog" || type === "InteractiveDialog";
        return type !== "RebootDialog" && !(keepNotices && isNotice);
    });
    getConnectionManager().endSessionOperation();
    teardownConnectionUi();
}

function disconnectHandler(event: Event) {
    onClosed((event as CustomEvent<unknown>).detail);
}

/**
 * Connects to the network target of a `?connect=` deeplink (ws, wss or tcp only). The parameter
 * is removed from the URL first, so that a refresh does not connect again.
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

    EventBus.$on("device-handler:auto-select-serial-device", function () {
        if (
            // Any lease blocks it. During a reboot, the reconnect loop of the session reconnects.
            !getConnectionManager().held.value &&
            !connectionStore.connectedTo &&
            !connectionStore.connectingTo &&
            // A live CLI session is not an MSP connection: taking the port ends it.
            !["cli", "firmware_flasher"].includes(useNavigationStore().activeTab ?? "") &&
            useDevicesStore().autoConnect &&
            !isCliOnlyMode()
        ) {
            // Automatic: the next event retries a failure.
            connectDisconnect({ automatic: true });
        }
    });

    serial.addEventListener("removedDevice", (event: Event) => {
        const { detail } = event as CustomEvent<{ path?: string; protocolType?: string } | undefined>;
        // A DFU device is never the device of the session. A manual target is free text, so check the tag.
        if (detail?.protocolType === "usb") {
            return;
        }
        if (addressMatchesPath(connectionStore.connectedTo, detail?.path)) {
            connectDisconnect();
        }
    });

    Discovery.initialize();
    PortUsage.initialize();

    // Always close the port on page unload, also during a reconnect or a flash. Else the FC keeps
    // a half-open port until a physical replug.
    window.addEventListener("pagehide", () => {
        console.log(`${logHead} Page unloading — shutting down connection state and force-closing transport`);
        getConnectionState().shutdown();
        endRebootCycle();
        closeRebootDialog();
        getConnectionManager().forceClose();
    });

    connectFromDeeplink();
}

/**
 * The flasher uses the port itself. The CLI tab is not here: a reboot already ended the CLI
 * session, and no reconnect would leave the user on a dead CLI tab.
 */
function flasherOwnsPort() {
    return useNavigationStore().activeTab === "firmware_flasher";
}

/** Read on every tick: the user can change Auto-Connect or open the flasher during the window. */
function rebootReconnectAllowed() {
    return useDevicesStore().autoConnect && !flasherOwnsPort();
}

function rebootLoopRuns(): boolean {
    return Boolean(currentCycle?.running) && rebootReconnectAllowed();
}

// The dialog closes itself after a concluded window, but a cancel must not wait for its delay.
function closeRebootDialog() {
    useDialogStore().closeAll((dialog) => dialog.type === "RebootDialog");
}

function prepareDisconnect() {
    // onClosed then skips the unexpected-disconnect teardown.
    getConnectionState().markIntentionalDisconnect();
    // The link stays open until the FC releases arming, so the handshake must not disarm the craft.
    endHandshakeAttempt();
    // The reboot cycle is not ended here: the flush of the cycle also uses this function.
    killAllTimeouts();
    killAllIntervals();
    tabSwitchCleanup(() => (useNavigationStore().tabSwitchInProgress = false));
}

// The fallback close of the current disconnect, or null.
let closeTimer: ReturnType<typeof setTimeout> | null = null;

function clearCloseTimer() {
    if (closeTimer !== null) {
        clearTimeout(closeTimer);
        closeTimer = null;
    }
}

function beginDisconnect() {
    console.log(`${logHead} Intentional disconnect (user action / removed device / failed handshake)`);
    prepareDisconnect();
    // A user disconnect ends a reboot window, and no reconnect starts.
    abandonReboot();

    // The FC keeps arming disabled until it gets the release, so send it. A request that gets no
    // reply or is cancelled gives no callback, so the close also starts after the retry time.
    // A second click replaces the timer. Only the callback of the newest click closes the link.
    clearCloseTimer();
    const timer = setTimeout(() => {
        MSP.callbacks_cleanup(); // a late reply must not start a second close
        finishClose();
    }, MSP.TIMEOUT * MSP.MAX_RETRIES);
    closeTimer = timer;
    mspHelper.enableArming(() => {
        if (closeTimer === timer) {
            finishClose();
        }
    });
}

// Same as beginDisconnect, but without the enableArming request: the rebooting FC cannot reply,
// and the close would wait for the full retry time.
function disconnectForReboot() {
    console.log(`${logHead} Dropping stale link for reboot (flush timeout)`);
    prepareDisconnect();
    finishClose();
}

// The teardown of onClosed without the close of the link.
function resetAppConnectionState() {
    resetConnection();
    teardownSessionUi({ keepNotices: true });
    getConnectionState().setLinkOpen(false);
}

// Close a BLE link kept through the reboot when the window ends without a handshake on it. A
// connected link, or a link in its handshake, stays.
function releaseKeptRebootLink() {
    const connectionStore = useConnectionStore();
    if (!rebootLinkKept) {
        return;
    }
    rebootLinkKept = false;
    // Not during a connect attempt: a close under WebBluetooth.connect() breaks it. The watchdog
    // of the attempt does the cleanup.
    if (serial.connected && !isConnected() && !connectionStore.connectingTo) {
        getConnectionState().markIntentionalDisconnect();
        closeSessionLink();
    }
}

/**
 * Ends a reboot window without a reconnect: a user action or a dead link replaces the reboot.
 * @param keepTab - the user connects to the rebooted device, so its tab after the save stays
 */
function abandonReboot({ keepTab = false } = {}) {
    endRebootCycle();
    releaseKeptRebootLink();
    closeRebootDialog();
    getConnectionState().concludeReboot(false);
    if (!keepTab) {
        dropTabAfterReconnect();
    }
}

// Keeps the BLE link open through the reboot. On Linux/BlueZ a fast close and open gives a
// "deaf" GATT session: it opens, but no notifications arrive.
function softResetForReboot() {
    console.log(`${logHead} Keeping BLE link through reboot — app-level reset only (flush timeout)`);
    prepareDisconnect();
    resetAppConnectionState();
    // No close follows, so clear the mark. Else a later real drop skips finishUnexpectedDisconnect().
    getConnectionState().clearIntentionalDisconnect();
    rebootLinkKept = true;
}

/**
 * Ends the session after a CLI command rebooted the FC into a mode with no MSP (the bootloader or
 * mass storage). No reconnect can succeed, so no reboot window opens and no failure shows. No
 * enableArming request: the FC cannot answer it.
 *
 * The board is power-cycled to leave that mode, and this also resets its BLE module. A listed
 * BLE device then does not connect again, so forget it: the user discovers it again.
 */
export function endSessionForModeReboot() {
    const connectionStore = useConnectionStore();
    if (connectionStore.connectLock || !isConnected()) {
        return;
    }
    // Read before finishClose(), which clears it.
    const address = connectionStore.connectedTo;
    console.log(`${logHead} The FC rebooted into a mode with no MSP: ending the session`);
    prepareDisconnect();
    abandonReboot();
    finishClose();
    // After the close starts: the facade waits for the close before it forgets the device.
    if (address?.type === "bluetooth") {
        void serial.forgetDevice(address);
    }
}

// Unlike connectDisconnect(), this never starts a connect.
export function disconnect() {
    const connectionStore = useConnectionStore();
    if (connectionStore.connectLock || !isConnected()) {
        return;
    }
    beginDisconnect();
}

/**
 * A second open() on the same SerialPort gives an InvalidStateError, and its failure dialog hides
 * that the first attempt was good. A DFU device is flashed, not connected.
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
    // A user connect ends the reboot. Else the reboot cycle acts on the new link. A kept BLE link
    // to another device closes here: serial.connect does not close the old transport.
    const state = getConnectionState();
    if (!automatic && state.isRebootWindowOpen) {
        // To the rebooted device, the attempt uses the kept BLE link. A close and a fast open
        // give a deaf GATT session on Linux/BlueZ.
        const sameTarget = sameAddress(address, state.rebootTarget?.address ?? null);
        if (sameTarget) {
            rebootLinkKept = false;
        }
        abandonReboot({ keepTab: sameTarget });
    }

    // A close started but its "disconnect" event can never come: serial.connect drops it, or the
    // transport returned early. Finish the old teardown before the new attempt sets connectingTo.
    if (getConnectionState().intentionalDisconnect) {
        onClosed(true);
    }

    const lease = holdSessionLease();
    if (!lease) {
        console.log(`${logHead} Connect refused: "${getConnectionManager().operation?.owner}" holds the link`);
        return;
    }

    console.log(`${logHead} Connecting to: ${describeAddress(address)}`);
    connectionStore.connectingTo = address;

    // lock the device picker while we are connecting / connected
    useDevicesStore().setPickerDisabled(true);

    // An ELRS Wi-Fi module on a slow AP needs more time.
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

/** @param {{automatic?: boolean}} [options] - automatic: the app started this, not the user */
export function connectDisconnect({ automatic = false } = {}) {
    const connectionStore = useConnectionStore();
    // connectLock also covers a flash: the flash holds an operation lease to its end.
    if (connectionStore.connectLock) {
        return;
    }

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
    const wasConnected = connectionStore.connectionValid;
    clearCloseTimer();

    closeSessionLink();

    if (connectionStore.virtualMode) {
        onClosed(true);
    }

    // unlock the device picker
    useDevicesStore().setPickerDisabled(false);

    teardownSessionUi({ keepNotices: !wasConnected });

    getConnectionState().setLinkOpen(false);
    endSessionIfOver();
}

// The teardown of an unexpected disconnect. No enableArming: the link is gone.
function finishUnexpectedDisconnect() {
    // addTimeout does not de-duplicate names: a stale timer fires into the next connection.
    removeTimeout("connecting");
    removeTimeout("connectAttempt");

    // Before the UI teardown, so that a late removedDevice does not call connectDisconnect() again.
    getConnectionState().setLinkOpen(false);

    teardownSessionUi({ keepNotices: false });
}

function setConnectionTimeout() {
    const connectionStore = useConnectionStore();
    // During the reboot loop, a short timeout drops a still-booting FC for the next retry.
    addTimeout(
        "connecting",
        function () {
            if (connectionStore.connectionValid) {
                return;
            }

            // Read again: the loop can stop during the wait. Then the normal failure path runs.
            if (rebootLoopRuns()) {
                // Bytes in the last stall slice: the FC answers slowly (BLE chunks MSP). Wait one more slice.
                const lastReceived = MSP.last_received_timestamp;
                if (lastReceived !== null && performance.now() - lastReceived < REBOOT_HANDSHAKE_STALL_MS) {
                    setConnectionTimeout();
                    return;
                }
                console.log(`${logHead} Handshake stalled during reboot reconnect, dropping link to retry`);
                abortConnection("noConfigurationReceived");
                return;
            }

            gui_log(i18n.getMessage("noConfigurationReceived"));

            getConnectionState().setPhase(ConnPhase.FAILED);
            connectDisconnect();
        },
        rebootLoopRuns() ? REBOOT_HANDSHAKE_STALL_MS : 10000,
    );
}

function resetConnection() {
    // Always remove them: after an unplug the selection can already be virtual.
    serial.removeEventListener("connect", connectHandler);
    serial.removeEventListener("disconnect", disconnectHandler);

    resetApplication();

    // unlock the device picker
    useDevicesStore().setPickerDisabled(false);
}

/**
 * @param messageKey - the failure message; by default it tells how far the attempt got
 * @param report - show the failure dialog when the failure is user-facing
 */
function abortConnection(messageKey?: string, report = true) {
    removeTimeout("connecting");
    removeTimeout("connectAttempt");

    const state = getConnectionState();
    // Read before the phase changes below, which ends the attempt it describes.
    const reportFailure = state.failureIsUserFacing;
    // The reboot loop tries again on its next tick, and the end of the window reports a failure.
    const rebootRetry = rebootLoopRuns();

    // An opened port or a network target did not "fail to open a serial port".
    const connectionStore = useConnectionStore();
    const isManualTarget =
        connectionStore.connectingTo?.type === "manual" || isNetworkAddress(connectionStore.connectingTo);
    const effectiveKey =
        messageKey ?? (connectionStore.connectedTo || isManualTarget ? "connectionFailed" : "serialPortOpenFail");
    const message = i18n.getMessage(effectiveKey);

    // A retry keeps the reconnect phase: with FAILED, selectActivePort() moves the selection off
    // the rebooting device. FAILED stays until the next attempt.
    if (rebootRetry) {
        state.reconnectStarted();
    } else {
        state.setPhase(ConnPhase.FAILED);
        dropTabAfterReconnect();
    }

    connectionStore.connectedTo = null;
    connectionStore.connectingTo = null;

    // The log panel keeps every failure; only the dialog is withheld.
    gui_log(message);
    if (report && reportFailure && !rebootRetry) {
        showConnectionFailedDialog(message);
    }

    resetConnection();
    // Pending handshake requests reject with MspCancelledError now, so the handshake chain stops.
    MSP.disconnect_cleanup();
    // The transport can still wait for an earlier close before it opens. Cancel that open:
    // otherwise the port opens later with nobody listening, and stays held.
    sessionLease?.cancelPendingOpen();

    // resetConnection removed the disconnect listener, so onClosed does not run: close the link
    // here. A BLE link kept through the reboot stays open (BlueZ deaf session).
    if (state.linkOpen) {
        state.setLinkOpen(false);
        if (!(rebootRetry && rebootLinkKept && serial.connected)) {
            rebootLinkKept = false;
            closeSessionLink();
        }
    }
    endSessionIfOver();
}

// `text` can contain HTML (InformationDialog renders it).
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
    // A "disconnect" before the link became valid is a failed attempt (for example a refused
    // ws:// endpoint sends no "connect").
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

    rebootLinkKept = false;

    resetConnection();

    // The "disconnect" event of an intentional close comes after finishClose() returns, so the
    // mark is consumed here. finishClose() already did that teardown.
    const wasIntentional = getConnectionState().consumeIntentionalDisconnect();
    if (!wasIntentional) {
        finishUnexpectedDisconnect();
    }

    getConnectionState().notifyClosed();
    endSessionIfOver();
}

// FC silence (ms) before the link is dead. Longer than the retry time of one request (~3 s),
// which a slow Wi-Fi or BLE link can cross on a short delay.
const DEAD_LINK_TIMEOUT = 5000;

/**
 * Runs when a request uses all its retries. Any received byte within DEAD_LINK_TIMEOUT keeps the
 * link. A hung FC keeps the transport open and sends no "disconnect", so close it here without the
 * enableArming request, which the dead FC cannot answer.
 */
function handleConnectionTimeout() {
    if (!isConnected()) {
        return;
    }

    const lastReceived = MSP.last_received_timestamp;
    if (lastReceived !== null && performance.now() - lastReceived < DEAD_LINK_TIMEOUT) {
        return;
    }

    prepareDisconnect();
    abandonReboot();
    finishClose();
    showConnectionFailedDialog(i18n.getMessage("connectionLostUnresponsive"), i18n.getMessage("connectionLostTitle"));
}

export function reinitializeConnection() {
    const connectionStore = useConnectionStore();
    // Virtual has no FC to reboot: toggle the link, and toggle it back with Auto-Connect on.
    if (connectionStore.virtualMode) {
        connectDisconnect();
        if (useDevicesStore().autoConnect) {
            setTimeout(() => connectDisconnect({ automatic: true }), 500);
        }
        return;
    }

    // While REBOOTING, selectActivePort() keeps the selection on the device that is off the list.
    openRebootWindow();

    MSP.send_message(MSPCodes.MSP_REBOOT, false, false);

    // A BLE/manual link survives the reboot, so the dialog and the loop wait for a real reconnect.
    connectionStore.connectionValid = false;

    const activeTab = useNavigationStore().activeTab;
    if (activeTab === "cli" || activeTab === "presets") {
        console.log(`${logHead} Rebooting in ${activeTab} tab, skipping reboot dialog`);
        gui_log(i18n.getMessage("deviceRebooting"));
    } else {
        showRebootDialog();
    }

    newRebootCycle().start();
}

/**
 * Opens the reboot window before a CLI `save` or `exit`, or when a CLI reply ends on the reboot
 * line, while the link still records the target.
 * @returns the cycle: call schedule() after the command, or cancel() when the FC refused it
 */
export function prepareRebootReconnect(): RebootCycle {
    openRebootWindow();
    return newRebootCycle();
}

// A later, unrelated connect must not open the tab of a failed save-and-reboot.
function dropTabAfterReconnect() {
    useNavigationStore().tabAfterReconnect = null;
}

/** Stops the current reboot cycle and makes a new one the owner of the reboot window. */
function newRebootCycle(): RebootCycle {
    endRebootCycle();
    currentCycle = new RebootCycle();
    return currentCycle;
}

function endRebootCycle() {
    currentCycle?.stop();
    currentCycle = null;
}

/** The reconnect cycle of one reboot. No single event tells that the FC is ready. */
class RebootCycle {
    private timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval> | undefined;

    get running(): boolean {
        return this.timer !== undefined;
    }

    /** Starts the reconnect after a CLI reboot command, unless another cycle replaced this one. */
    schedule(): void {
        if (currentCycle !== this) {
            console.log(`${logHead} Reboot window closed during the command, no reconnect`);
            return;
        }
        const target = getConnectionState().rebootTarget;
        openRebootWindow(target ?? undefined);
        // A native USB link of a save that did not reboot the FC stays valid.
        if (isDrivenRebootTarget(target) || linkSurvivesReboot(target)) {
            useConnectionStore().connectionValid = false;
        }
        this.start();
    }

    /** The FC refused the command (`###ERROR`). The link stays open. */
    cancel(): void {
        if (currentCycle === this) {
            this.end(false);
        }
    }

    start(): void {
        this.timer = setTimeout(() => this.flush(), REBOOT_FLUSH_DELAY_MS);
    }

    stop(): void {
        clearTimeout(this.timer);
        clearInterval(this.timer);
        this.timer = undefined;
    }

    private flush() {
        const rebootTarget = getConnectionState().rebootTarget;
        const driven = isDrivenRebootTarget(rebootTarget);

        // An open native serial link means that the FC did not reboot: leave it to the transport.
        if ((driven || linkSurvivesReboot(rebootTarget)) && isConnected()) {
            const keepBleLink = rebootTarget?.address?.type === "bluetooth" && useDevicesStore().autoConnect;
            if (keepBleLink) {
                softResetForReboot();
            } else {
                disconnectForReboot();
            }
        }

        if (driven && !rebootReconnectAllowed()) {
            this.end(false);
            return;
        }

        getConnectionState().reconnectStarted();

        this.timer = setInterval(() => this.tick(driven), REBOOT_RECONNECT_RETRY_MS);
    }

    private tick(driven: boolean) {
        const connectionStore = useConnectionStore();
        const state = getConnectionState();
        const mayConnect = rebootReconnectAllowed();
        // Without retries, a serial target waits until its device is listed again.
        const waitedOut = !mayConnect && (driven || flasherOwnsPort() || rebootDeviceBack(state.rebootTarget));
        if (connectionStore.connectionValid || state.rebootWindowExpired || waitedOut) {
            this.end(mayConnect);
            return;
        }
        if (mayConnect && !isConnected() && !connectionStore.connectingTo) {
            // resetConnection removed the listener, so a drop between attempts is not heard.
            if (rebootLinkKept && !serial.connected) {
                rebootLinkKept = false;
            }
            const address = rebootReconnectAddress(state.rebootTarget);
            if (!canStartConnectionAction(address)) {
                return;
            }
            // The picker shows the device that the cycle connects to.
            const devicesStore = useDevicesStore();
            if (isListedAddress(address) && !sameAddress(devicesStore.selected, address)) {
                devicesStore.select(address);
            }
            // Drop the queued resends of the reboot command before the new handshake.
            MSP.disconnect_cleanup();
            beginConnect(address, true);
        }
    }

    /** @param retried - the loop retried the connect (Auto-Connect on, no flasher tab) */
    private end(retried: boolean) {
        const state = getConnectionState();
        const valid = useConnectionStore().connectionValid;
        // A user connect ends the cycle, so an attempt in flight is of the cycle.
        const inFlight = !valid && attemptInFlight();
        endRebootCycle();
        // The window reports the failure once.
        if (inFlight) {
            abortConnection(undefined, false);
        }
        state.concludeReboot(valid);
        if (!valid) {
            dropTabAfterReconnect();
            reportRebootFailure(retried);
        }
        releaseKeptRebootLink();
        endSessionIfOver();
    }
}

/** A connect attempt opens the link, or its handshake runs. */
function attemptInFlight(): boolean {
    const state = getConnectionState();
    return Boolean(useConnectionStore().connectingTo) || (state.linkOpen && state.state === ConnPhase.HANDSHAKING);
}

/**
 * The device that the cycle reconnects to: the recorded target, not the selection. A device
 * event can move the selection to another recognised device during the window.
 */
function rebootReconnectAddress(target: RebootTarget | null): ConnectableAddress | null {
    // A serial device can come back on a new path.
    const address = Discovery.findDescribedDevice(target?.device) ?? target?.address ?? null;
    return isConnectable(address) ? address : null;
}

function rebootDeviceBack(target: RebootTarget | null): boolean {
    return target?.device
        ? Boolean(Discovery.findDescribedDevice(target.device))
        : Discovery.isListedDevice(useDevicesStore().selected);
}

/** The loop kept the failures of its retries quiet, so report the end of the window once. */
function reportRebootFailure(retried: boolean) {
    if (!retried) {
        return;
    }
    const message = i18n.getMessage("rebootFlightControllerFailed");
    gui_log(message);
    // The reboot dialog shows the result itself.
    if (!useDialogStore().dialogs.some((dialog) => dialog.type === "RebootDialog")) {
        showConnectionFailedDialog(message);
    }
}

function showRebootDialog() {
    gui_log(i18n.getMessage("deviceRebooting"));

    // The dialog only shows the reboot window. The reboot cycle decides when the reboot is over.
    useDialogStore().open("RebootDialog");
}
