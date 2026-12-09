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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { ResolvedAddress } from "../../src/js/device_address";
import type { LeaseLink } from "../../src/js/connection_manager";

// ---------------------------------------------------------------------------
// connection_session and serial_backend (the handshake under it) pull in a very large
// import graph (MSP, MSPHelper, FC, localization, Analytics, BuildApi, crypto, ...). We mock
// every collaborator so the modules load in isolation and we can drive the connect/disconnect
// event handlers directly and observe the UI-teardown side effects.
// ---------------------------------------------------------------------------

// vi.mock factories are hoisted above all module-level declarations, so any
// shared mutable objects they reference must be created with vi.hoisted().
const {
    timers,
    connectionStore,
    serial,
    serialHandlers,
    unmountVueTab,
    switchTab,
    selectDefaultTabWhenConnected,
    dialogStore,
    mspHelperInstance,
} = vi.hoisted(() => {
    const serialHandlers: Record<string, (event: { detail: unknown }) => void> = {};
    return {
        // The timer registry: the session's watchdogs never fire on their own here.
        timers: {
            addTimeout: vi.fn(),
            removeTimeout: vi.fn(),
            killAllTimeouts: vi.fn(),
            killAllIntervals: vi.fn(),
        },
        // One shared object, so what serial_backend writes is what the test reads back.
        connectionStore: {
            liveDataPaused: false,
            // Read-only. Redefined below, after the imports, to read the connection manager.
            get connectLock(): boolean {
                return false;
            },
            connectedTo: null as ResolvedAddress | null,
            connectingTo: null as ResolvedAddress | null,
        },
        // serial: capture the connect/disconnect handlers registered by beginConnect.
        serialHandlers,
        serial: {
            connected: false,
            addEventListener: vi.fn((type: string, handler: (event: { detail: unknown }) => void) => {
                serialHandlers[type] = handler;
            }),
            removeEventListener: vi.fn(),
            connect: vi.fn(),
            // The real facade always returns a promise.
            disconnect: vi.fn(async () => true),
            cancelPendingOpen: vi.fn(),
            forceClose: vi.fn(),
            refuseConnect: vi.fn(),
        },
        unmountVueTab: vi.fn(),
        switchTab: vi.fn(),
        selectDefaultTabWhenConnected: vi.fn(),
        dialogStore: {
            activeDialog: null as { type: string } | null,
            open: vi.fn(),
            close: vi.fn(),
            updateProps: vi.fn(),
        },
        mspHelperInstance: {
            enableArming: vi.fn(),
            disableArming: vi.fn(),
            process_data: vi.fn(),
            crunch: vi.fn(() => []),
            RESET_TYPES: { CUSTOM_DEFAULTS: 0 },
        },
    };
});

vi.mock("../../src/js/timers", () => ({
    __esModule: true,
    ...timers,
}));

vi.mock("../../src/js/tab_adapters", () => ({
    __esModule: true,
    TABS: {},
    tabSwitchCleanup: vi.fn((cb) => cb && cb()),
}));

vi.mock("../../src/js/cli_panel", () => ({
    __esModule: true,
    showCliPanel: vi.fn(),
}));

vi.mock("../../src/js/serial", async () => {
    // The facade registers itself as the link of the leases; this mock does it in its place.
    const { registerLeaseLink } = await import("../../src/js/connection_manager");
    registerLeaseLink(serial as unknown as LeaseLink);
    return { __esModule: true, serial };
});

// MSP — send_message is a no-op so onOpen's MSP chain stalls harmlessly
// (its callback never fires, so nothing past MSP_API_VERSION runs).
vi.mock("../../src/js/msp", () => ({
    __esModule: true,
    default: {
        send_message: vi.fn(),
        promise: vi.fn(() => Promise.resolve()),
        listen: vi.fn(),
        clearListeners: vi.fn(),
        disconnect_cleanup: vi.fn(),
        read: vi.fn(),
    },
}));

vi.mock("../../src/js/msp/MSPHelper", () => ({
    __esModule: true,
    default: vi.fn(function () {
        return mspHelperInstance;
    }),
}));

vi.mock("../../src/js/msp/MSPCodes", () => ({
    __esModule: true,
    default: new Proxy({}, { get: (_t, p) => p }),
    MSP2TextType: new Proxy({}, { get: (_t, p) => p }),
}));

vi.mock("../../src/js/port_usage", () => ({
    __esModule: true,
    default: { initialize: vi.fn(), reset: vi.fn() },
}));

vi.mock("../../src/js/device_handler", () => ({
    __esModule: true,
    default: {
        initialize: vi.fn(),
        isListedDevice: vi.fn(() => false),
        // The reboot window captures which device it waits for; the cycle asks whether it is back.
        describeDevice: vi.fn((address) => ({ path: address?.id, vendorId: 1155, productId: 22336 })),
        findDescribedDevice: vi.fn(() => undefined),
    },
}));

vi.mock("../../src/js/vue_tab_mounter", () => ({
    __esModule: true,
    unmountVueTab,
}));

vi.mock("../../src/js/tab_switch", () => ({
    __esModule: true,
    switchTab,
    selectDefaultTabWhenConnected,
}));

vi.mock("../../src/stores/dialog", () => ({
    __esModule: true,
    useDialogStore: () => dialogStore,
}));

vi.mock("../../src/stores/connection", () => ({
    __esModule: true,
    useConnectionStore: () => connectionStore,
}));

vi.mock("../../src/js/data_storage", () => ({
    __esModule: true,
    API_VERSION_ACCEPTED: "1.46.0",
    API_VERSION_1_45: "1.45.0",
    API_VERSION_1_46: "1.46.0",
    API_VERSION_1_47: "1.47.0",
}));

vi.mock("../../src/js/Analytics", () => {
    const tracking = { sendEvent: vi.fn(), EVENT_CATEGORIES: { FLIGHT_CONTROLLER: "fc" } };
    return { __esModule: true, getTracking: () => tracking };
});

vi.mock("../../src/js/localization", () => ({
    __esModule: true,
    i18n: { getMessage: (k: string) => k },
}));

vi.mock("../../src/js/gui_log", () => ({
    __esModule: true,
    gui_log: vi.fn(),
}));

// Remaining graph members that get imported but are not central to these tests.
vi.mock("../../src/js/Features", () => ({ __esModule: true, default: vi.fn() }));
vi.mock("../../src/js/Beepers", () => ({ __esModule: true, default: vi.fn() }));
vi.mock("../../src/js/VirtualFC", () => ({
    __esModule: true,
    default: { setVirtualConfig: vi.fn() },
}));
vi.mock("../../src/js/BuildApi", () => ({ __esModule: true, default: vi.fn() }));
vi.mock("../../src/js/bit", () => ({ __esModule: true, bit_check: () => false }));
vi.mock("../../src/js/sensor_helpers", () => ({ __esModule: true, have_sensor: () => false }));
vi.mock("../../src/js/utils/updateTabList", () => ({ __esModule: true, updateTabList: vi.fn() }));
vi.mock("../../src/js/utils/applyExpertMode", () => ({ __esModule: true, applyExpertMode: vi.fn() }));
vi.mock("../../src/js/ConfigStorage", () => ({ __esModule: true, get: () => ({}), set: vi.fn() }));
vi.mock("../../src/js/utils/connection", () => ({ __esModule: true, ispConnected: () => false }));
vi.mock("../../src/components/eventBus", () => ({
    __esModule: true,
    EventBus: { $on: vi.fn(), $emit: vi.fn() },
}));

import {
    connectDisconnect,
    disconnect,
    initializeConnectionSession,
    prepareRebootReconnect,
    cancelRebootReconnect,
    reinitializeConnection,
    scheduleRebootReconnect,
} from "../../src/js/connection_session";
import DeviceHandler from "../../src/js/device_handler";
import { useDevicesStore } from "../../src/stores/devices";
import { set as setConfig } from "../../src/js/ConfigStorage";
import MSP from "../../src/js/msp";
import MSPCodes from "../../src/js/msp/MSPCodes";
import { useFlightControllerStore } from "../../src/stores/fc";
import { EventBus } from "../../src/components/eventBus";
import { State } from "../../src/js/connection_state";
import { registerLeaseLink } from "../../src/js/connection_manager";

// As in the real store: connectLock is read-only and reads the connection manager.
Object.defineProperty(connectionStore, "connectLock", {
    get: () => getConnectionManager().busy.value,
});
import { useNavigationStore } from "../../src/stores/navigation";
import { gui_log } from "../../src/js/gui_log";
import { useConnectionStore } from "../../src/stores/connection";
import { getConnectionManager, getConnectionState } from "../../src/stores/connectionInstances";

// Reset all mock state and bring the module to a known DISCONNECTED state
// before each test. Because module-private state (isConnected,
// intentionalDisconnect) persists across tests in the same module instance,
// each test that needs a connection establishes it explicitly and tears it
// down so the next test starts clean.
function resetMocks() {
    vi.clearAllMocks();
    // A fresh Pinia for every test, whether or not its describe block installs one: it also makes
    // a new connection state and manager, so no case inherits a reboot phase or a lease.
    setActivePinia(createPinia());
    const connectionStore = useConnectionStore();
    Object.keys(serialHandlers).forEach((k) => delete serialHandlers[k]);
    connectionStore.liveDataPaused = false;
    connectionStore.connectedTo = null;
    connectionStore.connectingTo = null;
    const navigationStore = useNavigationStore();
    navigationStore.pendingTab = null;
    navigationStore.activeTab = "landing";
    navigationStore.allowedTabs = [];
    serial.connected = false;
    dialogStore.activeDialog = null;
    // The port picker the tests start from (the reboot tests mutate it).
    useDevicesStore().$patch({
        selected: { type: "serial", id: "/dev/ttyACM0" },
        portOverride: "/dev/ttyACM0",
        autoConnect: false,
        virtualApiVersion: "1.46.0",
    });
    // Restore the connection flags the reboot/virtual tests mutate.
    connectionStore.virtualMode = false;
    connectionStore.connectionValid = false;
}

// Drive the module into a "connected" state without the heavy MSP chain.
// connectDisconnect() (disconnected branch) -> beginConnect() registers the
// handlers and calls serial.connect(); we then fire the captured "connect"
// handler which calls onOpen() (MSP chain stalls on the mocked no-op
// send_message) and toggleStatus() -> module isConnected becomes true.
function establishConnection() {
    connectDisconnect();
    expect(serial.connect).toHaveBeenCalled();
    // onOpen needs connecting_to so connected_to is set; beginConnect set it.
    serialHandlers.connect({ detail: true });
    // The mocked MSP chain stalls in the handshake. A reboot starts from a connected FC.
    getConnectionState().setPhase(State.CONNECTED);
}

// Drive the module into a "connected" state for a VIRTUAL port. beginConnect passes
// onOpenVirtual as serial.connect's third argument (only for the virtual port); the default
// mock ignores it, so here we make serial.connect invoke that callback once, which sets
// module isConnected = true (and the connection store's virtualMode).
function establishVirtualConnection() {
    const connectionStore = useConnectionStore();
    useDevicesStore().selected = { type: "virtual" };
    connectionStore.virtualMode = true;
    serial.connect.mockImplementationOnce((_port, _opts, onOpenVirtual) => {
        onOpenVirtual?.();
    });
    connectDisconnect();
    expect(serial.connect).toHaveBeenCalled();
}

// The timer registry is mocked, so the connectAttempt watchdog of a connect never fires on its
// own. Fire the last one, as the real registry does when an open does not complete.
function fireConnectAttemptWatchdog() {
    const call = timers.addTimeout.mock.calls.filter((c) => c[0] === "connectAttempt").at(-1);
    expect(call).toBeDefined();
    (call![1] as () => void)();
}

// Granting permission from the Connect button starts two connects: the addedDevice event that
// requestPermissionDevice() raises reaches the auto-select listener, and ConnectButton then
// connects again when the await returns. The second open() on the same SerialPort throws
// InvalidStateError, and its "Connection failed" dialog hides that the first open worked.
describe("connection_session connectDisconnect — attempt already in flight", () => {
    beforeEach(() => {
        resetMocks();
    });

    it("does not start a second connect while one is in flight", () => {
        connectDisconnect();

        expect(serial.connect).toHaveBeenCalledTimes(1);
        expect(connectionStore.connectingTo).toEqual({ type: "serial", id: "/dev/ttyACM0" });

        connectDisconnect();

        expect(serial.connect).toHaveBeenCalledTimes(1);
    });

    it("connects again once the attempt has settled", () => {
        connectDisconnect();
        connectionStore.connectingTo = null;

        connectDisconnect();

        expect(serial.connect).toHaveBeenCalledTimes(2);
    });
});

// A bookmarked address (an ELRS Wi-Fi module, SITL) reaches the transport only through the
// manual selection: the picker holds { type: "manual" } and the address lives in portOverride.
// If the connect path stopped reading portOverride, every bookmark would open the last
// enumerated serial port instead.
describe("connection_session connectDisconnect — manual target", () => {
    beforeEach(() => {
        resetMocks();
        useDevicesStore().portOverride = "/dev/rfcomm0";
    });

    it("opens the remembered address rather than the picker's device path", () => {
        useDevicesStore().selected = { type: "manual" };
        useDevicesStore().portOverride = "tcp://192.168.4.1:5761";

        connectDisconnect();

        expect(serial.connect).toHaveBeenCalledTimes(1);
        expect(serial.connect.mock.calls[0][0]).toEqual({ type: "manual", target: "tcp://192.168.4.1:5761" });
        expect(connectionStore.connectingTo).toEqual({ type: "manual", target: "tcp://192.168.4.1:5761" });
    });

    // The attempt is labelled, compared and reported by what it was opened to.
    it("keeps the target it connected with when portOverride is edited later", () => {
        useDevicesStore().selected = { type: "manual" };
        useDevicesStore().portOverride = "tcp://192.168.4.1:5761";

        connectDisconnect();
        useDevicesStore().portOverride = "ws://elsewhere.local";

        expect(connectionStore.connectingTo).toEqual({ type: "manual", target: "tcp://192.168.4.1:5761" });
    });

    // A manual target is opened as such, whatever it says: the facade picks serial or a network
    // transport for it (serial.test.ts), never virtual mode.
    it.each(["virtual", "bluetooth-x"])("opens a manual target of %s as a manual address", (target) => {
        useDevicesStore().selected = { type: "manual" };
        useDevicesStore().portOverride = target;

        connectDisconnect();

        expect(serial.connect).toHaveBeenCalledTimes(1);
        expect(serial.connect.mock.calls[0][0]).toEqual({ type: "manual", target });
        // Only the virtual selection passes the virtual open callback.
        expect(serial.connect.mock.calls[0][2]).toBeUndefined();
    });

    it("does not connect with nothing selected, or a DFU device", () => {
        useDevicesStore().selected = null;
        connectDisconnect();
        useDevicesStore().selected = { type: "usb", id: "usb_1" };
        connectDisconnect();

        expect(serial.connect).not.toHaveBeenCalled();
        expect(connectionStore.connectingTo).toBeNull();
    });
});

// A shared connect link opens the manual connection it names: the address arrives as a
// `?connect=` query parameter, is persisted as portOverride and reaches the transport through
// the manual selection. This drives the whole connectFromDeeplink flow via
// initializeConnectionSession rather than poking the selection/portOverride, so a regression
// anywhere along parse -> persist -> select "manual" -> open is caught. Once connecting, the
// picker must stay on "manual" even as device enumeration finishes and offers a serial port —
// a deeplink target is not one of the enumerated devices.
describe("connection_session connect deeplink", () => {
    const DEEPLINK_TARGET = "tcp://192.168.4.1:5761";

    beforeEach(() => {
        setActivePinia(createPinia());
        resetMocks();
        useDevicesStore().selected = null;
        useDevicesStore().portOverride = "/dev/rfcomm0";
        // Auto-Connect on is the adverse case: a discovered serial port would auto-select and
        // connect if the deeplink attempt did not already own the connection.
        useDevicesStore().autoConnect = true;
        // Put the target in the URL exactly as a shared link would; connectFromDeeplink reads
        // window.location.search and then strips the parameter via history.replaceState.
        window.history.replaceState(null, "", `/?connect=${DEEPLINK_TARGET}`);
    });

    it("connects to the deeplink target through the manual selection and holds it through device discovery", async () => {
        initializeConnectionSession();

        // Persisted so the connect UI labels it and a manual reconnect can reuse it.
        expect(setConfig).toHaveBeenCalledWith({ portOverride: DEEPLINK_TARGET });
        // Opened via the manual selection: the picker holds { type: "manual" }, the address rides portOverride.
        expect(useDevicesStore().selected).toEqual({ type: "manual" });
        expect(useDevicesStore().portOverride).toBe(DEEPLINK_TARGET);
        // The transport is opened on the deeplink address, not the picker's device path.
        expect(serial.connect).toHaveBeenCalledTimes(1);
        expect(serial.connect.mock.calls[0][0]).toEqual({ type: "manual", target: DEEPLINK_TARGET });
        expect(connectionStore.connectingTo).toEqual({ type: "manual", target: DEEPLINK_TARGET });
        // Single-use: the parameter must not linger to reconnect on refresh.
        expect(window.location.search).toBe("");

        // Device enumeration is asynchronous; let it settle, then deliver the auto-select event it
        // raises when it finds a serial port. The in-flight deeplink connect (connectionStore.connectingTo set)
        // must make that listener stand down instead of stealing the connection.
        await Promise.resolve();
        const autoSelect = vi
            .mocked(EventBus.$on)
            .mock.calls.find((c) => c[0] === "device-handler:auto-select-serial-device")?.[1];
        expect(autoSelect).toBeTypeOf("function");

        serial.connect.mockClear();
        autoSelect!();

        // No competing open, and the selection is still the manual deeplink target.
        expect(serial.connect).not.toHaveBeenCalled();
        expect(useDevicesStore().selected).toEqual({ type: "manual" });
    });

    // A link cannot pick virtual mode, a listed device or a serial path.
    it.each(["virtual", "bluetooth_1", "serial_0", "/dev/ttyACM0"])("ignores a deeplink to %s", (target) => {
        window.history.replaceState(null, "", `/?connect=${encodeURIComponent(target)}`);

        initializeConnectionSession();

        expect(useDevicesStore().selected).toBeNull();
        expect(useDevicesStore().portOverride).toBe("/dev/rfcomm0");
        expect(serial.connect).not.toHaveBeenCalled();
    });
});

describe("connection_session disconnect convergence", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        resetMocks();
    });

    it("UNEXPECTED disconnect runs the shared UI teardown", () => {
        establishConnection();

        // Sanity: connect path registered a disconnect handler.
        expect(typeof serialHandlers.disconnect).toBe("function");

        // Pre-teardown baseline. Simulate leaving a connected tab so teardown takes the
        // blank-and-replace path (unmount old tab, switch to landing).
        useNavigationStore().activeTab = "configuration";
        switchTab.mockClear();
        unmountVueTab.mockClear();
        // An OSD font upload in progress: a child lease of the session lease.
        const session = getConnectionManager().session;
        expect(session).not.toBeNull();
        const upload = getConnectionManager().acquireOperation("osd_font_upload", { parent: session! });
        expect(connectionStore.connectLock).toBe(true);
        connectionStore.connectedTo = { type: "serial", id: "/dev/ttyACM0" };
        // switchTab refuses while an operation lease is held, so the upload lease must end first.
        let lockAtSwitch: boolean | undefined;
        switchTab.mockImplementationOnce(() => {
            lockAtSwitch = connectionStore.connectLock;
        });

        // Fire the protocol "disconnect" event -> disconnectHandler -> onClosed(true).
        serialHandlers.disconnect({ detail: true });

        expect(switchTab).toHaveBeenCalledWith("landing", { mode: "disconnected" });
        expect(lockAtSwitch).toBe(false);
        expect(upload?.released).toBe(true);
        expect(unmountVueTab).toHaveBeenCalledTimes(1);
        expect(connectionStore.connectLock).toBe(false);
        expect(connectionStore.connectedTo).toBeNull();
    });

    it("repeated disconnects while already on landing do NOT blank the content (no stuck black screen)", () => {
        // Reproduces the unstable-BLE burst: after the first teardown we sit on the
        // landing tab, and each further unexpected disconnect must not unmount it — an
        // unmount here previously left a blank content area that switchTab() would not
        // remount (it no-ops on the same tab).
        establishConnection();
        useNavigationStore().activeTab = "landing";
        unmountVueTab.mockClear();

        serialHandlers.disconnect({ detail: true });
        serialHandlers.disconnect({ detail: true });

        expect(unmountVueTab).not.toHaveBeenCalled();
    });

    it("does NOT dismiss an active RebootDialog on an unexpected disconnect (reboot owns its modal)", () => {
        establishConnection();
        dialogStore.close.mockClear();
        // A reboot's own port-drop lands in onClosed; it must not close the reboot progress
        // modal — the reboot flow (showRebootDialog's timer / closeRebootDialog) owns it.
        dialogStore.activeDialog = { type: "RebootDialog" };

        serialHandlers.disconnect({ detail: true });

        expect(dialogStore.close).not.toHaveBeenCalled();
    });

    it("DOES dismiss a non-reboot modal on an unexpected disconnect", () => {
        establishConnection();
        dialogStore.close.mockClear();
        dialogStore.activeDialog = { type: "InformationDialog" };

        serialHandlers.disconnect({ detail: true });

        expect(dialogStore.close).toHaveBeenCalled();
    });

    it("clears the dead connection's handshake watchdogs on an UNEXPECTED disconnect", () => {
        establishConnection();
        timers.removeTimeout.mockClear();

        serialHandlers.disconnect({ detail: true });

        // addTimeout does not de-duplicate names, so a stale watchdog left armed
        // here would later fire into a healthy successor connection.
        expect(timers.removeTimeout).toHaveBeenCalledWith("connecting");
        expect(timers.removeTimeout).toHaveBeenCalledWith("connectAttempt");
    });

    it("UNEXPECTED disconnect does NOT change the arming state", () => {
        establishConnection();
        mspHelperInstance.enableArming.mockClear();
        mspHelperInstance.disableArming.mockClear();

        serialHandlers.disconnect({ detail: true });

        expect(mspHelperInstance.enableArming).not.toHaveBeenCalled();

        expect(mspHelperInstance.disableArming).not.toHaveBeenCalled();
    });

    it("after an UNEXPECTED disconnect, module isConnected is reset (next action takes connect branch)", () => {
        establishConnection();
        serialHandlers.disconnect({ detail: true });

        // If isConnected were still true, connectDisconnect would take the
        // disconnect branch. It must instead attempt a fresh connect.
        serial.connect.mockClear();
        connectDisconnect();

        expect(serial.connect).toHaveBeenCalled();
    });

    it("INTENTIONAL disconnect does NOT double-fire teardown on the later disconnect event", () => {
        establishConnection();

        switchTab.mockClear();
        unmountVueTab.mockClear();

        // User presses Disconnect -> exported disconnect() -> beginDisconnect()
        // sets intentionalDisconnect = true and (because mspHelper exists)
        // invokes the enableArming callback synchronously in our mock?
        // Our mock does NOT call the callback, so finishClose runs only when
        // the callback fires. To exercise the guard deterministically, invoke
        // the enableArming callback ourselves to run finishClose once.
        mspHelperInstance.enableArming.mockClear();
        mspHelperInstance.disableArming.mockClear();
        disconnect();

        // beginDisconnect should have requested arming-enable with a callback.
        expect(mspHelperInstance.enableArming).toHaveBeenCalledTimes(1);
        expect(mspHelperInstance.disableArming).not.toHaveBeenCalled();
        const finishClose = mspHelperInstance.enableArming.mock.calls[0][0];
        expect(typeof finishClose).toBe("function");

        // Run the intentional teardown (finishClose) once.
        finishClose();
        const switchTabCallsAfterIntentional = switchTab.mock.calls.length;
        expect(switchTabCallsAfterIntentional).toBeGreaterThanOrEqual(1);

        // Now the protocol emits its "disconnect" event on a later microtask.
        // The guard (intentionalDisconnect) should make onClosed skip the
        // unexpected-disconnect teardown -> no ADDITIONAL switchTab call.
        serialHandlers.disconnect({ detail: true });

        expect(switchTab.mock.calls).toHaveLength(switchTabCallsAfterIntentional);
    });

    it("finishes the old link's teardown when a connect starts before its close event", () => {
        const connectionStore = useConnectionStore();
        establishConnection();
        connectionStore.connectionValid = true;
        mspHelperInstance.enableArming.mockClear();
        disconnect();
        mspHelperInstance.enableArming.mock.calls[0][0](); // finishClose
        const switchTabCalls = switchTab.mock.calls.length;

        // A connect before the close event. The facade drops that event, so the backend
        // must not wait for it.
        serial.connect.mockClear();
        vi.mocked(timers.addTimeout).mockClear();
        connectDisconnect();
        expect(serial.connect).toHaveBeenCalledTimes(1);
        expect(connectionStore.connectionValid).toBe(false);
        // The teardown counts as intentional: no second UI teardown.
        expect(switchTab.mock.calls).toHaveLength(switchTabCalls);

        // The open stalls. The watchdog ends the attempt.
        const watchdog = vi.mocked(timers.addTimeout).mock.calls.find(([name]) => name === "connectAttempt");
        watchdog![1]();
        expect(connectionStore.connectingTo).toBeNull();
        // The open can still wait for the old close. It must not open later.
        expect(serial.cancelPendingOpen).toHaveBeenCalled();
    });

    it("a FAILED open does not mark the module connected (reconnect retries keep working)", () => {
        connectDisconnect();
        expect(serial.connect).toHaveBeenCalled();

        // Fire the connect handler with a falsy detail = open failed.
        serialHandlers.connect({ detail: false });

        // isConnected must stay false: the next action attempts a fresh connect,
        // not a disconnect. (Before the fix, connectHandler toggled unconditionally.)
        serial.connect.mockClear();
        connectDisconnect();
        expect(serial.connect).toHaveBeenCalled();
    });
});

describe("connection_session listener removal", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        resetMocks();
    });

    it("removes the link listeners when the selection fell back to virtual before the close", () => {
        establishConnection();
        // The FC is unplugged: the device list falls back to virtual before the close completes.
        useDevicesStore().selected = { type: "virtual" };
        serial.removeEventListener.mockClear();

        serialHandlers.disconnect({ detail: true });

        const removed = serial.removeEventListener.mock.calls.map((c) => c[0]);
        expect(removed).toEqual(expect.arrayContaining(["connect", "disconnect", "receive"]));
    });
});

// A handshake rejected after the open must close the link it opened. A failure before the open
// has no link to close, and must not disconnect a transport that is still opening.
describe("connection_session rejected handshake", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        resetMocks();
    });

    it("closes the transport when the API version is rejected after the open", () => {
        connectDisconnect();
        serialHandlers.connect({ detail: true }); // opened -> linkOpen, HANDSHAKING

        useFlightControllerStore().config.apiVersion = "0.0.0";
        const apiVersionCall = vi.mocked(MSP.send_message).mock.calls.find((c) => c[0] === MSPCodes.MSP_API_VERSION);
        expect(apiVersionCall).toBeDefined();
        (apiVersionCall?.[3] as (() => void) | undefined)?.(); // MSP_API_VERSION callback -> abortConnection

        expect(serial.disconnect).toHaveBeenCalledTimes(1);
        expect(getConnectionState().linkOpen).toBe(false);
    });

    it("does not disconnect the transport when the open fails", () => {
        connectDisconnect();
        serialHandlers.connect({ detail: false }); // open failed -> onOpen(false) -> abortConnection

        expect(serial.disconnect).not.toHaveBeenCalled();
    });
});

// The failure dialog follows who started the attempt, not the lifecycle phase. A reboot
// reconnect is one instance of that rule, not a special case.
describe("connection_session connect-failure dialog", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        resetMocks();
    });

    function infoDialogCount() {
        return dialogStore.open.mock.calls.filter((c) => c[0] === "InformationDialog").length;
    }

    it("shows the dialog when a user-initiated connect fails to open", () => {
        connectDisconnect();
        expect(serial.connect).toHaveBeenCalled();

        serialHandlers.connect({ detail: false }); // open failed -> onOpen(false) -> abortConnection

        expect(infoDialogCount()).toBe(1);
    });

    it("still shows the dialog for a user-initiated failure while Auto-Connect is ON", () => {
        // A port held by another application fails every time; no device event retries it.
        useDevicesStore().autoConnect = true;

        connectDisconnect();
        serialHandlers.connect({ detail: false });

        expect(infoDialogCount()).toBe(1);
    });

    it("stays silent when an app-initiated open fails, and recovers on the next device event", () => {
        // The port vanished between the list refresh and the open (issue #5368).
        useDevicesStore().autoConnect = true;

        connectDisconnect({ automatic: true });
        expect(serial.connect).toHaveBeenCalled();

        serialHandlers.connect({ detail: false }); // port vanished -> abortConnection

        expect(infoDialogCount()).toBe(0);
        // Torn down, so the next event can attempt again and the UI is not stuck mid-connect.
        expect(connectionStore.connectingTo).toBeNull();
        expect(useDevicesStore().pickerDisabled).toBe(false);

        serial.connect.mockClear();
        connectDisconnect({ automatic: true });
        expect(serial.connect).toHaveBeenCalled();
        serialHandlers.connect({ detail: true });
        expect(connectionStore.connectedTo).toEqual({ type: "serial", id: "/dev/ttyACM0" });
        expect(infoDialogCount()).toBe(0);
    });

    it("reports an app-initiated failure AFTER the link opened (handshake rejected)", () => {
        // A handshake rejected after the open is terminal, whoever started the attempt.
        useDevicesStore().autoConnect = true;

        connectDisconnect({ automatic: true });
        serialHandlers.connect({ detail: true }); // opened -> linkOpen, HANDSHAKING
        dialogStore.open.mockClear();

        useFlightControllerStore().config.apiVersion = "0.0.0";
        (vi.mocked(MSP.send_message).mock.calls.at(-1)?.[3] as (() => void) | undefined)?.(); // MSP_API_VERSION callback -> abortConnection

        expect(infoDialogCount()).toBe(1);
    });

    it("reports a handshake rejected synchronously, inside onOpen", () => {
        // MSP.send_message calls back synchronously when the link dropped again, so
        // abortConnection runs before connectHandler returns.
        useDevicesStore().autoConnect = true;

        connectDisconnect({ automatic: true });
        dialogStore.open.mockClear();

        vi.mocked(MSP.send_message).mockImplementationOnce((_code, _data, _sent, callback) => {
            useFlightControllerStore().config.apiVersion = "0.0.0";
            (callback as (() => void) | undefined)?.();
            // The real send_message returns false after calling back synchronously.
            return false;
        });

        serialHandlers.connect({ detail: true });

        expect(infoDialogCount()).toBe(1);
    });

    it("stays silent when a reboot reconnect's open fails (the loop retries)", () => {
        // The retry loop drives the attempt, so a premature open is expected and silent.
        useDevicesStore().autoConnect = true;
        getConnectionState().reconnectStarted(); // RECONNECTING
        dialogStore.open.mockClear();

        connectDisconnect({ automatic: true }); // beginConnect preserves RECONNECTING
        expect(serial.connect).toHaveBeenCalled();

        serialHandlers.connect({ detail: false }); // premature failed open -> abortConnection

        expect(infoDialogCount()).toBe(0);
        expect(connectionStore.connectingTo).toBeNull();
    });

    it("makes no automatic attempt at all with Auto-Connect OFF", () => {
        // Why abortConnection() no longer tests autoConnect: with it off nothing connects on
        // the app's own initiative, so every failure left is a user's to see.
        initializeConnectionSession();
        const autoSelect = vi
            .mocked(EventBus.$on)
            .mock.calls.find((c) => c[0] === "device-handler:auto-select-serial-device")?.[1];
        expect(autoSelect).toBeTypeOf("function");

        useDevicesStore().autoConnect = false;
        serial.connect.mockClear();
        autoSelect!();
        expect(serial.connect).not.toHaveBeenCalled();

        // With it on the same listener connects, and its failure stays silent.
        useDevicesStore().autoConnect = true;
        dialogStore.open.mockClear();
        autoSelect!();
        expect(serial.connect).toHaveBeenCalled();

        serialHandlers.connect({ detail: false });
        expect(infoDialogCount()).toBe(0);
    });
});

describe("connection_session BLE Save-and-Reboot reconnect", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        resetMocks();
    });

    it("keeps the BLE link open at the flush delay (soft reset) and re-handshakes on it (auto-connect on)", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
            useDevicesStore().autoConnect = true;
            establishConnection();

            serial.disconnect.mockClear();
            serial.connect.mockClear();
            switchTab.mockClear();

            reinitializeConnection();

            // Nothing happens until the reboot command has had time to flush.
            expect(serial.disconnect).not.toHaveBeenCalled();

            // After the flush delay the app-level state resets (back to landing) but the
            // GATT session is deliberately KEPT — dropping and re-establishing it is what
            // produces deaf sessions on Linux/BlueZ.
            vi.advanceTimersByTime(1500);
            expect(serial.disconnect).not.toHaveBeenCalled();
            expect(switchTab).toHaveBeenCalledWith("landing", { mode: "disconnected" });

            // Then the retry loop re-handshakes over the kept session.
            vi.advanceTimersByTime(1000);
            expect(serial.connect).toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it("closes the kept BLE link when the user connects to another device in the window", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
            useDevicesStore().autoConnect = true;
            establishConnection();
            serial.connected = true; // the GATT session stays open through the reboot

            reinitializeConnection();
            vi.advanceTimersByTime(1500); // the flush: app-level reset, the link is kept
            serial.connect.mockClear();
            serial.disconnect.mockClear();

            // Before the next tick, the user picks a USB device and connects to it.
            useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
            connectDisconnect();

            expect(serial.disconnect).toHaveBeenCalledTimes(1);
            expect(serial.connect).toHaveBeenCalledTimes(1);
            expect(serial.disconnect.mock.invocationCallOrder[0]).toBeLessThan(
                serial.connect.mock.invocationCallOrder[0],
            );
            expect(serial.connect).toHaveBeenLastCalledWith(
                { type: "serial", id: "/dev/ttyACM0" },
                expect.anything(),
                undefined,
            );
            expect(getConnectionState().isRebootWindowOpen).toBe(false);
            expect(getConnectionState().intentionalDisconnect).toBe(false); // the close mark is consumed
        } finally {
            vi.advanceTimersByTime(30000); // drain
            vi.useRealTimers();
        }
    });

    it("forces connectionValid false on reboot so the dialog waits for a real reconnect", () => {
        const connectionStore = useConnectionStore();
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
            useDevicesStore().autoConnect = true;
            establishConnection();
            // A BLE link survives the reboot command, so connectionValid is still true when
            // the reboot starts. If left stale-true, the reboot dialog's check-timer would
            // conclude the reboot and null the shared reconnect window before the retry loop
            // arms — no reconnect ever runs. reinitializeConnection must reset it.
            connectionStore.connectionValid = true;

            reinitializeConnection();

            expect(connectionStore.connectionValid).toBe(false);
        } finally {
            vi.advanceTimersByTime(30000); // drain the loop
            vi.useRealTimers();
        }
    });

    it("does not auto-reconnect when auto-connect is off (clean disconnect only)", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
            useDevicesStore().autoConnect = false;
            establishConnection();

            serial.disconnect.mockClear();
            serial.connect.mockClear();

            reinitializeConnection();
            vi.advanceTimersByTime(1500);

            // Stale link dropped...
            expect(serial.disconnect).toHaveBeenCalled();

            // ...but no reconnect attempts over the rest of the reboot window.
            vi.advanceTimersByTime(10000);
            expect(serial.connect).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it("drops the tab a save was reopening when the reboot window times out without a reconnect", () => {
        const navigationStore = useNavigationStore();
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
            useDevicesStore().autoConnect = true;
            establishConnection();
            navigationStore.tabAfterReconnect = { tab: "ports", mode: "connected" };

            reinitializeConnection();

            // Still waiting for the FC: the target is kept for the reconnect.
            vi.advanceTimersByTime(5000);
            expect(navigationStore.tabAfterReconnect).toEqual({ tab: "ports", mode: "connected" });

            // The FC never answers, so the window runs out and a later connect opens the default.
            // The retry that is opening at the end settles first: its watchdog ends it.
            vi.advanceTimersByTime(30000);
            fireConnectAttemptWatchdog();
            vi.advanceTimersByTime(1000);
            expect(navigationStore.tabAfterReconnect).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    it("drops the tab a save was reopening when Auto-Connect is off and nothing will reconnect", () => {
        const navigationStore = useNavigationStore();
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
            useDevicesStore().autoConnect = false;
            establishConnection();
            navigationStore.tabAfterReconnect = { tab: "ports", mode: "connected" };

            reinitializeConnection();
            vi.advanceTimersByTime(1500);

            expect(navigationStore.tabAfterReconnect).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    it("drops the tab a save was reopening when the user disconnects during the reboot window", () => {
        const navigationStore = useNavigationStore();
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
            useDevicesStore().autoConnect = true;
            establishConnection();
            navigationStore.tabAfterReconnect = { tab: "ports", mode: "connected" };

            reinitializeConnection();
            disconnect();
            mspHelperInstance.enableArming.mock.calls.at(-1)?.[0]?.();

            expect(navigationStore.tabAfterReconnect).toBeNull();
        } finally {
            vi.advanceTimersByTime(30000);
            vi.useRealTimers();
        }
    });

    it("drops the tab a save was reopening when the reconnect lands in a CLI-only session", () => {
        const navigationStore = useNavigationStore();
        navigationStore.tabAfterReconnect = { tab: "backups", mode: "loggedin" };

        connectDisconnect();
        serialHandlers.connect({ detail: true });
        useFlightControllerStore().config.apiVersion = "1.0.0"; // too old -> version mismatch -> CLI
        (vi.mocked(MSP.send_message).mock.calls.at(-1)?.[3] as (() => void) | undefined)?.(); // MSP_API_VERSION callback

        expect(getConnectionState().state).toBe("CLI");
        expect(navigationStore.tabAfterReconnect).toBeNull();
    });

    it("an intentional disconnect during the reboot window cancels the reconnect retry", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
            useDevicesStore().autoConnect = true;
            establishConnection();

            reinitializeConnection(); // schedules the reboot reconnect

            // User hits Disconnect before/while the reboot reconnect is pending — it must be
            // cancelled, not resurrect the connection on a later tick.
            disconnect();
            // Complete the disconnect (the mocked enableArming doesn't auto-invoke its
            // callback) so module-private isConnected resets and doesn't leak into later tests.
            mspHelperInstance.enableArming.mock.calls.at(-1)?.[0]?.();

            serial.connect.mockClear();
            vi.advanceTimersByTime(15000); // cover flush + the full retry window
            expect(serial.connect).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });
});

// ---------------------------------------------------------------------------
// removedDevice listener — exercises the REAL inline predicate registered by
// initializeConnectionSession (serial.addEventListener("removedDevice", ...)). The
// handler is captured in serialHandlers.removedDevice by the serial mock, so we
// fire it directly and observe whether the disconnect branch of connectDisconnect
// runs. beginDisconnect() calls mspHelper.enableArming exactly once, so that
// call is our proxy for "a disconnect was triggered".
// ---------------------------------------------------------------------------
describe("connection_session removedDevice matching is device-specific", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        resetMocks();
        // initializeConnectionSession registers the real removedDevice listener on the
        // serial mock, capturing the handler in serialHandlers.removedDevice.
        initializeConnectionSession();
    });

    // Each test establishes a real connection (so module isConnected === true and
    // the disconnect branch is reachable), then tears it down via the captured
    // disconnect handler so module-private state does not leak into later tests.
    it("removing a DIFFERENT device does NOT disconnect the active connection", () => {
        establishConnection();
        connectionStore.connectedTo = { type: "serial", id: "serial_1" }; // device B is the active connection
        mspHelperInstance.enableArming.mockClear();
        mspHelperInstance.disableArming.mockClear();

        expect(typeof serialHandlers.removedDevice).toBe("function");
        serialHandlers.removedDevice({ detail: { path: "serial_0" } });

        expect(mspHelperInstance.enableArming).not.toHaveBeenCalled();

        expect(mspHelperInstance.disableArming).not.toHaveBeenCalled();

        serialHandlers.disconnect({ detail: true }); // teardown
    });

    it("removing the CONNECTED device DOES disconnect", () => {
        establishConnection();
        connectionStore.connectedTo = { type: "serial", id: "serial_1" };
        mspHelperInstance.enableArming.mockClear();
        mspHelperInstance.disableArming.mockClear();

        serialHandlers.removedDevice({ detail: { path: "serial_1" } });

        // beginDisconnect -> enableArming with the finishClose callback.
        expect(mspHelperInstance.enableArming).toHaveBeenCalledTimes(1);
        expect(mspHelperInstance.disableArming).not.toHaveBeenCalled();

        // Run finishClose to complete the disconnect and reset module state.
        mspHelperInstance.enableArming.mock.calls.at(-1)?.[0]?.();
    });

    // A manual target can be a serial path (an rfcomm Bluetooth SPP port). Removing that port
    // ends the connection just like removing a listed device does.
    it("removing a manually entered serial path DOES disconnect", () => {
        useDevicesStore().selected = { type: "manual" };
        useDevicesStore().portOverride = "/dev/rfcomm0";
        establishConnection();
        expect(connectionStore.connectedTo).toEqual({ type: "manual", target: "/dev/rfcomm0" });
        mspHelperInstance.enableArming.mockClear();

        serialHandlers.removedDevice({ detail: { path: "/dev/rfcomm0" } });

        expect(mspHelperInstance.enableArming).toHaveBeenCalledTimes(1);
        mspHelperInstance.enableArming.mock.calls.at(-1)?.[0]?.();
    });

    it("a null/empty removal detail never triggers a disconnect", () => {
        establishConnection();
        connectionStore.connectedTo = { type: "serial", id: "serial_1" };
        mspHelperInstance.enableArming.mockClear();
        mspHelperInstance.disableArming.mockClear();

        serialHandlers.removedDevice({ detail: undefined });
        serialHandlers.removedDevice({ detail: {} });
        serialHandlers.removedDevice({ detail: { path: "" } });

        expect(mspHelperInstance.enableArming).not.toHaveBeenCalled();

        expect(mspHelperInstance.disableArming).not.toHaveBeenCalled();

        serialHandlers.disconnect({ detail: true }); // teardown
    });

    it("an empty removal path does not match connected_to === false", () => {
        establishConnection();
        connectionStore.connectedTo = null; // guard against the pre-fix empty-path bug
        mspHelperInstance.enableArming.mockClear();
        mspHelperInstance.disableArming.mockClear();

        serialHandlers.removedDevice({ detail: { path: "" } });

        expect(mspHelperInstance.enableArming).not.toHaveBeenCalled();

        expect(mspHelperInstance.disableArming).not.toHaveBeenCalled();

        serialHandlers.disconnect({ detail: true }); // teardown
    });
});

// ---------------------------------------------------------------------------
// reinitializeConnection reboot contract per transport. These are the only net over the
// serial/USB and virtual reboot paths, which this PR also touches (the connectionValid
// reset). They assert the contract — command sent or not, self-driven loop or not,
// connectionValid forced invalid — so a regression on those paths is caught.
// ---------------------------------------------------------------------------
// The reboot rules read the target recorded when the reboot started, not the live selection: the
// selection can change, and the device can leave the list, before the flush timer fires.
describe("connection_session reboot target — recorded when the reboot starts", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        resetMocks();
    });

    afterEach(() => {
        vi.mocked(DeviceHandler.describeDevice).mockImplementation((address) => ({
            path: (address as { id: string }).id,
            vendorId: 1155,
            productId: 22336,
        }));
    });

    it("gives a manual /dev/rfcomm0 link the driven reboot window and drops the link at the flush", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "manual" };
            useDevicesStore().portOverride = "/dev/rfcomm0";
            useDevicesStore().autoConnect = true;
            establishConnection();
            serial.disconnect.mockClear();

            reinitializeConnection();

            expect(getConnectionState().rebootWindowMs).toBe(20000);
            expect(getConnectionState().rebootTarget?.address).toEqual({ type: "manual", target: "/dev/rfcomm0" });

            vi.advanceTimersByTime(1500);
            expect(serial.disconnect).toHaveBeenCalledTimes(1);
        } finally {
            vi.advanceTimersByTime(30000);
            vi.useRealTimers();
        }
    });

    // A manual target is in no device list, so a device event moves the selection to another
    // device while the manual link stays open. The reboot is about the open link.
    it("records the open manual link when the selection moved to another device before the reboot", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "manual" };
            useDevicesStore().portOverride = "tcp://192.168.4.1:5761";
            useDevicesStore().autoConnect = true;
            establishConnection();
            serial.disconnect.mockClear();

            useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
            reinitializeConnection();

            expect(getConnectionState().rebootTarget?.address).toEqual({
                type: "manual",
                target: "tcp://192.168.4.1:5761",
            });
            expect(getConnectionState().rebootWindowMs).toBe(20000);
            vi.advanceTimersByTime(1500);
            expect(serial.disconnect).toHaveBeenCalledTimes(1);
        } finally {
            vi.advanceTimersByTime(30000);
            vi.useRealTimers();
        }
    });

    // The Presets and CLI tabs show no reboot dialog, and the loop keeps the failures of its retries
    // quiet. The end of the window reports that the FC did not reconnect.
    describe("a reboot window that ends without a reconnect", () => {
        function rebootWithoutReconnect(tab: string, opens = false) {
            useDevicesStore().autoConnect = true;
            useNavigationStore().activeTab = tab;
            establishConnection();
            reinitializeConnection();
            serialHandlers.disconnect({ detail: true }); // the FC goes away and does not come back
            // Each retry fails to open, or it opens and its handshake gets no answer.
            serial.connect.mockImplementation(() => {
                setTimeout(() => serialHandlers.connect?.({ detail: opens }), 0);
            });
            dialogStore.open.mockClear();
        }

        function failureDialogs() {
            return dialogStore.open.mock.calls.filter(
                (c) =>
                    c[0] === "InformationDialog" &&
                    (c[1] as { text?: string })?.text === "rebootFlightControllerFailed",
            ).length;
        }

        afterEach(() => serial.connect.mockReset());

        it("reports the failure when no reboot dialog shows it (Presets tab)", () => {
            vi.useFakeTimers();
            try {
                rebootWithoutReconnect("presets");
                vi.advanceTimersByTime(30000);

                expect(getConnectionState().isRebootWindowOpen).toBe(false);
                expect(failureDialogs()).toBe(1);
            } finally {
                vi.useRealTimers();
            }
        });

        it("waits for a handshake that still runs, then reports a stall once", () => {
            vi.useFakeTimers();
            try {
                rebootWithoutReconnect("presets", true);
                vi.advanceTimersByTime(30000);

                // The retry opened, and its handshake gets no answer: the window waits for it.
                expect(getConnectionState().isRebootWindowOpen).toBe(true);
                expect(failureDialogs()).toBe(0);

                // The stall watchdog drops the link; the next tick ends the window and reports.
                serial.connect.mockImplementation(() => {
                    setTimeout(() => serialHandlers.connect?.({ detail: false }), 0);
                });
                const stall = timers.addTimeout.mock.calls.filter((c) => c[0] === "connecting").at(-1);
                (stall![1] as () => void)();
                vi.advanceTimersByTime(2000);

                expect(getConnectionState().isRebootWindowOpen).toBe(false);
                expect(failureDialogs()).toBe(1);
            } finally {
                vi.useRealTimers();
            }
        });

        it("ends the window at its deadline when the FC did not reboot (the serial link stays open)", () => {
            vi.useFakeTimers();
            try {
                useDevicesStore().autoConnect = true;
                useNavigationStore().activeTab = "presets";
                establishConnection();
                reinitializeConnection(); // the FC ignores the reboot: no disconnect event
                dialogStore.open.mockClear();

                vi.advanceTimersByTime(30000);

                expect(getConnectionState().linkOpen).toBe(true);
                expect(getConnectionState().isRebootWindowOpen).toBe(false);
            } finally {
                vi.useRealTimers();
            }
        });

        it("waits for a handshake that the user started before the flush", () => {
            vi.useFakeTimers();
            try {
                useDevicesStore().autoConnect = false;
                establishConnection();
                reinitializeConnection();
                serialHandlers.disconnect({ detail: true }); // the FC re-enumerates
                vi.mocked(DeviceHandler.findDescribedDevice).mockReturnValue({ type: "serial", id: "/dev/ttyACM0" });

                // Before the flush, the user connects again; the handshake gets no answer yet.
                connectDisconnect();
                serialHandlers.connect({ detail: true });

                vi.advanceTimersByTime(1500 + 1000); // the flush, then the first tick
                expect(getConnectionState().state).toBe(State.HANDSHAKING);
                expect(getConnectionState().isRebootWindowOpen).toBe(true);
            } finally {
                vi.mocked(DeviceHandler.findDescribedDevice).mockReturnValue(undefined);
                vi.useRealTimers();
            }
        });

        it("retries when the flush drops the link of a handshake that started before it", () => {
            vi.useFakeTimers();
            try {
                useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
                useDevicesStore().autoConnect = true;
                useNavigationStore().activeTab = "cli";
                establishConnection();
                reinitializeConnection();
                serialHandlers.disconnect({ detail: true }); // the BLE link drops on the reboot
                connectDisconnect(); // the user connects again before the flush
                serialHandlers.connect({ detail: true }); // the handshake gets no answer
                serial.connected = true;
                serial.connect.mockClear();

                vi.advanceTimersByTime(1500); // the flush keeps the GATT link, resets the app state
                expect(getConnectionState().state).toBe(State.RECONNECTING);

                vi.advanceTimersByTime(1000);
                expect(serial.connect).toHaveBeenCalled(); // the loop retries
            } finally {
                vi.advanceTimersByTime(60000); // drain
                vi.useRealTimers();
            }
        });

        it("leaves the report to the reboot dialog when it is open", () => {
            vi.useFakeTimers();
            try {
                rebootWithoutReconnect("configuration");
                dialogStore.activeDialog = { type: "RebootDialog" };
                vi.advanceTimersByTime(30000);

                expect(getConnectionState().isRebootWindowOpen).toBe(false);
                expect(failureDialogs()).toBe(0);
            } finally {
                vi.useRealTimers();
            }
        });
    });

    // A CLI save closes the port before the reconnect cycle starts. The close clears the connected
    // address, and a device event can move the selection to a fallback in that gap.
    it("keeps the target that a CLI save recorded before the port closed", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
            useDevicesStore().autoConnect = true;
            useNavigationStore().activeTab = "presets";
            establishConnection();

            prepareRebootReconnect();
            const startedAt = getConnectionState().rebootWindowStartedAt;

            // The FC reboots: the port closes (teardown, back to landing), and a device event
            // moves the selection to the virtual fallback before the save command returns.
            unmountVueTab.mockClear();
            serialHandlers.disconnect({ detail: true });
            expect(unmountVueTab).toHaveBeenCalledTimes(1);
            expect(useConnectionStore().connectedTo).toBeNull();
            expect(getConnectionState().isRebootWindowOpen).toBe(true);
            useDevicesStore().selected = { type: "virtual" };
            vi.advanceTimersByTime(800);
            scheduleRebootReconnect();

            const state = getConnectionState();
            expect(state.rebootTarget?.address).toEqual({ type: "serial", id: "/dev/ttyACM0" });
            expect(state.rebootTarget?.device).toEqual({ path: "/dev/ttyACM0", vendorId: 1155, productId: 22336 });
            // The clock starts again with the cycle, so a slow save does not shorten the window.
            expect(state.rebootWindowStartedAt).toBeGreaterThan(startedAt);
        } finally {
            vi.advanceTimersByTime(30000);
            vi.useRealTimers();
        }
    });

    // The link drops at once after a CLI save, and the user connects to another device before
    // the flush. The user ends the reboot: the flush must not drop or reset the new link.
    it("ends the reboot when the user connects to another device during the window", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
            useDevicesStore().autoConnect = false;
            establishConnection();
            prepareRebootReconnect();
            serialHandlers.disconnect({ detail: true });
            scheduleRebootReconnect();

            serial.disconnect.mockClear();
            serial.connect.mockClear();
            useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
            establishConnection();
            expect(getConnectionState().isRebootWindowOpen).toBe(false);

            vi.advanceTimersByTime(1500);
            expect(serial.disconnect).not.toHaveBeenCalled();
            expect(useConnectionStore().connectedTo).toEqual({ type: "serial", id: "/dev/ttyACM0" });
        } finally {
            vi.advanceTimersByTime(30000);
            vi.useRealTimers();
        }
    });

    // A BLE link stays open through a CLI save. The tabs must not see a valid connection then.
    it("marks a BLE link not valid when a CLI save schedules the reconnect", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
            establishConnection();
            useConnectionStore().connectionValid = true;
            prepareRebootReconnect();

            scheduleRebootReconnect();

            expect(useConnectionStore().connectionValid).toBe(false);
        } finally {
            vi.advanceTimersByTime(30000);
            vi.useRealTimers();
        }
    });

    // The FC refused the save and does not reboot. The window closes at once, and the session
    // stays connected.
    it("closes the reboot window and stays connected when the FC refused the save", () => {
        useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
        establishConnection();
        useConnectionStore().connectionValid = true;
        prepareRebootReconnect();
        expect(getConnectionState().isRebootWindowOpen).toBe(true);

        cancelRebootReconnect();

        expect(getConnectionState().isRebootWindowOpen).toBe(false);
        expect(getConnectionState().state).toBe(State.CONNECTED);
        expect(useConnectionStore().connectionValid).toBe(true);
    });

    // A save that did not reboot the FC leaves a native USB link open. It stays valid, and the
    // reboot window ends as connected.
    it("keeps a native USB link valid when a CLI save did not reboot the FC", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
            useDevicesStore().autoConnect = true;
            establishConnection();
            useConnectionStore().connectionValid = true;
            prepareRebootReconnect();

            scheduleRebootReconnect();
            expect(useConnectionStore().connectionValid).toBe(true);

            vi.advanceTimersByTime(5000);
            expect(getConnectionState().isRebootWindowOpen).toBe(false);
            expect(useConnectionStore().connectionValid).toBe(true);
        } finally {
            vi.advanceTimersByTime(30000);
            vi.useRealTimers();
        }
    });

    it("keeps the reboot when the user connects to the rebooting device itself", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
            useDevicesStore().autoConnect = false;
            establishConnection();
            prepareRebootReconnect();
            serialHandlers.disconnect({ detail: true });
            scheduleRebootReconnect();

            connectDisconnect();

            expect(getConnectionState().isRebootWindowOpen).toBe(true);
        } finally {
            vi.advanceTimersByTime(30000);
            vi.useRealTimers();
        }
    });

    it("treats a BLE link as driven when the selection is gone before the flush timer fires", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
            useDevicesStore().autoConnect = true;
            establishConnection();
            serial.disconnect.mockClear();
            switchTab.mockClear();

            reinitializeConnection();
            expect(getConnectionState().rebootWindowMs).toBe(20000);

            // The BLE device drops off the list, and the selection with it.
            useDevicesStore().selected = null;
            vi.advanceTimersByTime(1500);

            // Still the BLE reboot: the GATT session is kept (soft reset), not left as a
            // serial link that the transport owns, and the window stays open for the reconnect.
            expect(serial.disconnect).not.toHaveBeenCalled();
            expect(switchTab).toHaveBeenCalledWith("landing", { mode: "disconnected" });
            expect(getConnectionState().isRebootWindowOpen).toBe(true);
        } finally {
            vi.advanceTimersByTime(30000);
            vi.useRealTimers();
        }
    });

    it("ends the window of a BLE reboot with Auto-Connect off when the selection changed to a serial port", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
            useDevicesStore().autoConnect = false;
            establishConnection();
            serial.disconnect.mockClear();

            reinitializeConnection();
            useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
            vi.advanceTimersByTime(1500);

            // Driven: the stale link is dropped and nothing is left to wait for.
            expect(serial.disconnect).toHaveBeenCalledTimes(1);
            expect(getConnectionState().isRebootWindowOpen).toBe(false);
        } finally {
            vi.advanceTimersByTime(30000);
            vi.useRealTimers();
        }
    });

    it("drops a USB-UART bridge link at the flush when the device is no longer listed", () => {
        const connectionStore = useConnectionStore();
        vi.useFakeTimers();
        try {
            vi.mocked(DeviceHandler.describeDevice).mockImplementation((address) => ({
                path: (address as { id: string }).id,
                vendorId: 0x10c4, // CP210x
                productId: 0xea60,
            }));
            useDevicesStore().selected = { type: "serial", id: "/dev/ttyUSB0" };
            useDevicesStore().autoConnect = true;
            connectionStore.connectionValid = true;
            establishConnection();
            serial.disconnect.mockClear();

            reinitializeConnection();
            // The port leaves the list before the flush timer fires: a new lookup finds nothing.
            vi.mocked(DeviceHandler.describeDevice).mockReturnValue(null);
            vi.advanceTimersByTime(1500);

            expect(serial.disconnect).toHaveBeenCalledTimes(1);
        } finally {
            vi.advanceTimersByTime(30000);
            vi.useRealTimers();
        }
    });
});

// A retry of the reboot reconnect loop opens the link, and the FC rejects the handshake (an API
// version that cannot be parsed, from a board that is still booting). The loop owns the retry.
describe("connection_session rejected handshake inside the reboot loop", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        resetMocks();
    });

    function rejectApiVersion() {
        useFlightControllerStore().config.apiVersion = "0.0.0";
        const call = vi
            .mocked(MSP.send_message)
            .mock.calls.filter((c) => c[0] === MSPCodes.MSP_API_VERSION)
            .at(-1);
        expect(call).toBeDefined();
        (call![3] as () => void)(); // the MSP_API_VERSION callback -> abortConnection
    }

    function infoDialogCount() {
        return dialogStore.open.mock.calls.filter((c) => c[0] === "InformationDialog").length;
    }

    it("keeps the reconnect phase and the lease, and opens again only on the next tick", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().autoConnect = true;
            establishConnection();
            const session = getConnectionManager().session;

            reinitializeConnection();
            serialHandlers.disconnect({ detail: true }); // the FC re-enumerates
            serial.connect.mockClear();
            serial.disconnect.mockClear();
            dialogStore.open.mockClear();

            vi.advanceTimersByTime(1500 + 1000); // the flush, then the first retry tick
            expect(serial.connect).toHaveBeenCalledTimes(1);
            serialHandlers.connect({ detail: true }); // the retry opens: HANDSHAKING

            rejectApiVersion();

            const state = getConnectionState();
            expect(state.isReconnecting).toBe(true);
            expect(state.isRebootWindowOpen).toBe(true);
            expect(getConnectionManager().session).toBe(session);
            // The rejected link is closed, and the loop reports nothing while it retries.
            expect(serial.disconnect).toHaveBeenCalledTimes(1);
            expect(infoDialogCount()).toBe(0);
            // No open during the teardown: the next attempt waits for the next tick.
            expect(serial.connect).toHaveBeenCalledTimes(1);

            vi.advanceTimersByTime(1000);
            expect(serial.connect).toHaveBeenCalledTimes(2);
            expect(serial.connect).toHaveBeenLastCalledWith(
                { type: "serial", id: "/dev/ttyACM0" },
                expect.anything(),
                undefined,
            );
        } finally {
            vi.advanceTimersByTime(30000); // drain the window
            vi.useRealTimers();
        }
    });

    it("keeps the reconnect phase when the retry's open fails, and retries on the next tick", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().autoConnect = true;
            establishConnection();

            reinitializeConnection();
            serialHandlers.disconnect({ detail: true }); // the FC re-enumerates
            serial.connect.mockClear();
            dialogStore.open.mockClear();

            vi.advanceTimersByTime(1500 + 1000); // the flush, then the first retry tick
            expect(serial.connect).toHaveBeenCalledTimes(1);
            serialHandlers.connect({ detail: false }); // the port is not back yet

            expect(getConnectionState().isReconnecting).toBe(true);
            expect(infoDialogCount()).toBe(0);

            vi.advanceTimersByTime(1000);
            expect(serial.connect).toHaveBeenCalledTimes(2);
        } finally {
            vi.advanceTimersByTime(30000); // drain the window
            vi.useRealTimers();
        }
    });

    it("reports a failed user connect when the loop does not retry (Auto-Connect off)", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().autoConnect = false;
            establishConnection();

            reinitializeConnection();
            serialHandlers.disconnect({ detail: true }); // the FC re-enumerates
            dialogStore.open.mockClear();

            connectDisconnect(); // the user presses Connect inside the reboot window
            serialHandlers.connect({ detail: false });

            expect(getConnectionState().isReconnecting).toBe(false);
            expect(infoDialogCount()).toBe(1);
        } finally {
            vi.advanceTimersByTime(30000); // drain the window
            vi.useRealTimers();
        }
    });

    it("reports a stalled user handshake when the loop does not retry (Auto-Connect off)", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().autoConnect = false;
            establishConnection();

            reinitializeConnection();
            serialHandlers.disconnect({ detail: true }); // the FC re-enumerates
            timers.addTimeout.mockClear();
            vi.mocked(gui_log).mockClear();

            connectDisconnect(); // the user presses Connect inside the reboot window
            serialHandlers.connect({ detail: true }); // the port opens, the FC does not answer MSP

            const stall = timers.addTimeout.mock.calls.filter((c) => c[0] === "connecting").at(-1);
            expect(stall).toBeDefined();
            (stall![1] as () => void)();

            expect(gui_log).toHaveBeenCalledWith("noConfigurationReceived");
            expect(getConnectionState().isReconnecting).toBe(false);
        } finally {
            vi.advanceTimersByTime(30000); // drain the window
            vi.useRealTimers();
        }
    });

    it("keeps a BLE link that was kept through the reboot, as for a stalled handshake", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
            useDevicesStore().autoConnect = true;
            establishConnection();
            serial.connected = true; // the GATT session stays open through the reboot

            reinitializeConnection();
            vi.advanceTimersByTime(1500); // the flush: app-level reset, the link is kept
            serial.connect.mockClear();
            serial.disconnect.mockClear();

            vi.advanceTimersByTime(1000); // the first retry tick handshakes on the kept link
            expect(serial.connect).toHaveBeenCalledTimes(1);
            serialHandlers.connect({ detail: true });

            rejectApiVersion();

            expect(serial.disconnect).not.toHaveBeenCalled();
            expect(getConnectionState().isReconnecting).toBe(true);
            expect(getConnectionState().linkOpen).toBe(false);

            vi.advanceTimersByTime(1000);
            expect(serial.connect).toHaveBeenCalledTimes(2);
        } finally {
            vi.advanceTimersByTime(30000); // drain the window
            vi.useRealTimers();
        }
    });
});

describe("connection_session reinitializeConnection — serial/USB reboot path", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        resetMocks();
    });

    it("sends MSP_REBOOT, forces connectionValid false, and leaves a live serial link alone", () => {
        const connectionStore = useConnectionStore();
        vi.useFakeTimers();
        try {
            // Plain USB/serial path: not bluetooth, not manual, not virtual.
            useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
            useDevicesStore().autoConnect = true;
            connectionStore.virtualMode = false;
            connectionStore.connectionValid = true; // established before the reboot
            establishConnection();

            vi.mocked(MSP.send_message).mockClear();
            serial.disconnect.mockClear();
            serial.connect.mockClear();

            reinitializeConnection();

            expect(MSP.send_message).toHaveBeenCalledWith(MSPCodes.MSP_REBOOT, false, false);
            // The reboot forces the connection invalid so the cycle waits for a real reconnect.
            expect(connectionStore.connectionValid).toBe(false);

            // A serial link that is still open after the flush means the FC did not reboot, or
            // the OS has not noticed yet. Dropping it would tear down a working connection and
            // throw the user off the tab they just opened — the CLI-tab exit path does exactly
            // this. The transport owns that link; only driven targets and USB-UART bridges are
            // dropped here.
            vi.advanceTimersByTime(1500);
            expect(serial.disconnect).not.toHaveBeenCalled();
        } finally {
            vi.advanceTimersByTime(30000); // drain the window
            vi.useRealTimers();
        }
    });

    describe("port behind a USB-UART bridge", () => {
        // The bridge's USB side does not restart with the FC (e.g. ESP32 behind a CP2102), so
        // the port stays open and no disconnect event ever arrives.
        const describeAs = (vendorId: number, productId: number) =>
            vi.mocked(DeviceHandler.describeDevice).mockImplementation((address) => ({
                path: (address as { id: string }).id,
                vendorId,
                productId,
            }));

        afterEach(() => {
            vi.mocked(DeviceHandler.describeDevice).mockImplementation((address) => ({
                path: (address as { id: string }).id,
                vendorId: 1155,
                productId: 22336,
            }));
            vi.mocked(DeviceHandler.findDescribedDevice).mockReturnValue(undefined);
        });

        it("drops the surviving link at the flush delay and reopens it from the cycle", () => {
            const connectionStore = useConnectionStore();
            vi.useFakeTimers();
            try {
                describeAs(0x10c4, 0xea60); // CP210x
                useDevicesStore().autoConnect = true;
                connectionStore.connectionValid = true;
                establishConnection();
                serial.disconnect.mockClear();
                serial.connect.mockClear();

                reinitializeConnection();
                expect(serial.disconnect).not.toHaveBeenCalled(); // reboot command still flushing

                vi.advanceTimersByTime(1500);
                expect(serial.disconnect).toHaveBeenCalledTimes(1);
                expect(getConnectionState().isRebootWindowOpen).toBe(true);

                vi.advanceTimersByTime(1000);
                expect(serial.connect).toHaveBeenCalledTimes(1);
                expect(vi.mocked(serial.connect).mock.calls[0][0]).toEqual({ type: "serial", id: "/dev/ttyACM0" }); // same path: no re-enumeration
            } finally {
                vi.advanceTimersByTime(30000);
                vi.useRealTimers();
            }
        });

        it("matches a vendor-wide bridge by vendor id alone", () => {
            const connectionStore = useConnectionStore();
            vi.useFakeTimers();
            try {
                describeAs(0x0403, 0xbeef); // FTDI, a product id not in any filter list
                useDevicesStore().autoConnect = true;
                connectionStore.connectionValid = true;
                establishConnection();
                serial.disconnect.mockClear();

                reinitializeConnection();
                vi.advanceTimersByTime(1500);
                expect(serial.disconnect).toHaveBeenCalledTimes(1);
            } finally {
                vi.advanceTimersByTime(30000);
                vi.useRealTimers();
            }
        });

        it("leaves an unlisted product of a product-scoped vendor alone", () => {
            const connectionStore = useConnectionStore();
            vi.useFakeTimers();
            try {
                describeAs(0x04d8, 0x000a); // Microchip, but a PIC with native USB CDC
                useDevicesStore().autoConnect = true;
                connectionStore.connectionValid = true;
                establishConnection();
                serial.disconnect.mockClear();

                reinitializeConnection();
                vi.advanceTimersByTime(1500);
                expect(serial.disconnect).not.toHaveBeenCalled();
            } finally {
                vi.advanceTimersByTime(30000);
                vi.useRealTimers();
            }
        });

        // Nothing reconnects with Auto-Connect off, and the port never left the list, so the
        // window must end right after the drop instead of holding the UI for the full timeout.
        it("with Auto-Connect off, drops the link and ends the window without reconnecting", () => {
            const connectionStore = useConnectionStore();
            vi.useFakeTimers();
            try {
                describeAs(0x0403, 0x6001); // FT232R
                vi.mocked(DeviceHandler.findDescribedDevice).mockReturnValue({ type: "serial", id: "/dev/ttyACM0" });
                useDevicesStore().autoConnect = false;
                connectionStore.connectionValid = true;
                establishConnection();
                serial.disconnect.mockClear();
                serial.connect.mockClear();

                reinitializeConnection();
                vi.advanceTimersByTime(1500);
                expect(serial.disconnect).toHaveBeenCalledTimes(1);

                vi.advanceTimersByTime(1000);
                expect(getConnectionState().isRebootWindowOpen).toBe(false);
                expect(serial.connect).not.toHaveBeenCalled();
            } finally {
                vi.advanceTimersByTime(30000);
                vi.useRealTimers();
            }
        });
    });

    // Serial used to have no owner: the reconnect depended on an addedDevice event reaching the
    // auto-select listener. That listener is still the fast path, but the cycle now backstops it
    // and ends the window either way.
    it("reconnects a serial target from the cycle when no device event arrives", () => {
        const connectionStore = useConnectionStore();
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
            useDevicesStore().autoConnect = true;
            connectionStore.connectionValid = true;
            establishConnection();

            reinitializeConnection();
            serialHandlers.disconnect({ detail: true }); // the FC's re-enumeration drops the link
            serial.connect.mockClear();

            vi.advanceTimersByTime(1500 + 1000); // flush, then the first retry tick
            expect(serial.connect).toHaveBeenCalled();
        } finally {
            vi.advanceTimersByTime(30000); // drain the window
            vi.useRealTimers();
        }
    });

    it("a user disconnect during the reboot cancels the cycle and closes the window", () => {
        const connectionStore = useConnectionStore();
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
            useDevicesStore().autoConnect = true;
            connectionStore.connectionValid = true;
            establishConnection();

            reinitializeConnection();
            disconnect(); // user hits Disconnect mid-reboot
            mspHelperInstance.enableArming.mock.calls.at(-1)?.[0]?.(); // complete the close
            serial.connect.mockClear();

            vi.advanceTimersByTime(30000);

            expect(serial.connect).not.toHaveBeenCalled();
            expect(getConnectionState().isRebootWindowOpen).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    // Auto-Connect off: nothing reconnects, so the wait ends as soon as there is nothing left
    // to wait for. For serial that is the port coming back — the user can reconnect to a device
    // that is actually there. (Was shouldConcludeRebootDialog's serial branch.)
    it("with Auto-Connect off, ends the window when OUR device is back — not any port", () => {
        const connectionStore = useConnectionStore();
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
            useDevicesStore().autoConnect = false;
            useDevicesStore().setDevices("serial", [{ path: "/dev/ttyUSB1", displayName: "other" }]); // other serial ports are present throughout
            vi.mocked(DeviceHandler.isListedDevice).mockReturnValue(true); // and one shares our path shape
            vi.mocked(DeviceHandler.findDescribedDevice).mockReturnValue(undefined); // but ours is away
            connectionStore.connectionValid = true;
            establishConnection();

            reinitializeConnection();
            serialHandlers.disconnect({ detail: true });
            serial.connect.mockClear(); // establishConnection's own open

            vi.advanceTimersByTime(1500 + 3000); // flush plus several ticks
            expect(getConnectionState().isRebootWindowOpen).toBe(true); // ours is gone: keep waiting

            vi.mocked(DeviceHandler.findDescribedDevice).mockReturnValue({ type: "serial", id: "serial_9" }); // back, new id
            vi.advanceTimersByTime(1000);
            expect(getConnectionState().isRebootWindowOpen).toBe(false);
            expect(serial.connect).not.toHaveBeenCalled(); // nothing auto-reconnects
        } finally {
            vi.mocked(DeviceHandler.isListedDevice).mockReturnValue(false);
            vi.mocked(DeviceHandler.findDescribedDevice).mockReturnValue(undefined);
            vi.useRealTimers();
        }
    });

    // The window is shared: another owner can conclude it first. A closed window reads as
    // NOT expired, so a loop testing expiry alone would spin forever.
    it("stops when another owner concludes the window", () => {
        const connectionStore = useConnectionStore();
        vi.useFakeTimers();
        try {
            useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
            useDevicesStore().autoConnect = true;
            connectionStore.connectionValid = true;
            establishConnection();

            reinitializeConnection();
            serialHandlers.disconnect({ detail: true });
            vi.advanceTimersByTime(1500); // into the retry phase

            getConnectionState().concludeReboot(false); // another owner settles it
            serial.connect.mockClear();

            vi.advanceTimersByTime(30000);
            expect(serial.connect).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });
});

// #5889 task 9: one owner at a time. The auto-select listener and the board probe must not
// open the link while a lease is held, and a reboot reconnect runs under the session lease.
describe("connection_session link ownership", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        resetMocks();
    });

    function autoSelectListener(): () => void {
        initializeConnectionSession();
        const listener = vi
            .mocked(EventBus.$on)
            .mock.calls.find((c) => c[0] === "device-handler:auto-select-serial-device")?.[1];
        expect(listener).toBeTypeOf("function");
        return listener as () => void;
    }

    it("does not auto-connect while an operation lease is held, and does after it ends", () => {
        useDevicesStore().autoConnect = true;
        const autoSelect = autoSelectListener();
        const probe = getConnectionManager().acquireOperation("AutoDetect");
        serial.connect.mockClear();

        autoSelect();
        expect(serial.connect).not.toHaveBeenCalled();

        probe!.release();
        autoSelect();
        expect(serial.connect).toHaveBeenCalledTimes(1);
    });

    it("holds the session lease from the connect, and ends it when the link closes", () => {
        establishConnection();
        expect(getConnectionManager().session?.owner).toBe("connection_session");

        serialHandlers.disconnect({ detail: true }); // an unexpected drop

        expect(getConnectionManager().held.value).toBe(false);
    });

    /** Runs a test with a separate link, so that a call that goes past the lease to the facade mock is seen. */
    function withSeparateLink(test: (link: { [K in keyof LeaseLink]: ReturnType<typeof vi.fn> }) => void) {
        const link = {
            connect: vi.fn(async () => true),
            disconnect: vi.fn(async () => true),
            cancelPendingOpen: vi.fn(),
            forceClose: vi.fn(),
            takeNativePort: vi.fn(),
            refuseConnect: vi.fn(),
        };
        registerLeaseLink(link as unknown as LeaseLink);
        try {
            test(link);
        } finally {
            registerLeaseLink(serial as unknown as LeaseLink);
        }
    }

    it("opens the link through the session lease", () => {
        withSeparateLink((link) => {
            connectDisconnect();

            expect(link.connect).toHaveBeenCalledTimes(1);
            expect(serial.connect).not.toHaveBeenCalled();
            expect(getConnectionManager().session?.owner).toBe("connection_session");
        });
    });

    it("force-closes the transport at a page unload, also while the flasher holds the link", () => {
        withSeparateLink((link) => {
            initializeConnectionSession();
            getConnectionManager().acquireOperation("firmware_flasher");
            serial.forceClose.mockClear();

            window.dispatchEvent(new Event("pagehide"));

            expect(link.forceClose).toHaveBeenCalled();
            expect(serial.forceClose).not.toHaveBeenCalled();
        });
    });

    it("ends the session lease when the connect fails", () => {
        connectDisconnect();
        expect(getConnectionManager().session).not.toBeNull();

        serialHandlers.connect({ detail: false });

        expect(getConnectionManager().held.value).toBe(false);
    });

    it("keeps the session lease through a reboot, so that no probe and no auto-connect can take the link", () => {
        const connectionStore = useConnectionStore();
        vi.useFakeTimers();
        try {
            useDevicesStore().autoConnect = true;
            const autoSelect = autoSelectListener();
            connectionStore.connectionValid = true;
            establishConnection();
            const session = getConnectionManager().session;

            reinitializeConnection();
            serialHandlers.disconnect({ detail: true }); // the FC re-enumerates
            expect(getConnectionManager().session).toBe(session);
            expect(getConnectionManager().acquireOperation("AutoDetect")).toBeNull();

            serial.connect.mockClear();
            autoSelect(); // the port is back: the listener stands down, the reboot cycle owns the reconnect
            expect(serial.connect).not.toHaveBeenCalled();

            vi.advanceTimersByTime(1500 + 1000); // flush, then the first retry tick
            expect(serial.connect).toHaveBeenCalledTimes(1);

            autoSelect();
            vi.advanceTimersByTime(3000); // more ticks while that attempt is in flight
            expect(serial.connect).toHaveBeenCalledTimes(1);
            expect(getConnectionManager().session).toBe(session);
        } finally {
            vi.advanceTimersByTime(30000); // drain the window
            vi.useRealTimers();
        }
    });

    it("lets a retry that is opening settle before the reboot window ends, then ends the session lease", () => {
        const connectionStore = useConnectionStore();
        vi.useFakeTimers();
        try {
            useDevicesStore().autoConnect = true;
            connectionStore.connectionValid = true;
            establishConnection();
            const session = getConnectionManager().session;

            reinitializeConnection();
            serialHandlers.disconnect({ detail: true });
            connectionStore.connectionValid = false;
            vi.advanceTimersByTime(60000); // past the window, with a retry that does not open

            // The window waits for the retry: the lease stays, so a late open has an owner.
            expect(connectionStore.connectingTo).not.toBeNull();
            expect(getConnectionState().isRebootWindowOpen).toBe(true);
            expect(getConnectionManager().session).toBe(session);

            fireConnectAttemptWatchdog(); // the retry does not open in time
            vi.advanceTimersByTime(1000);

            expect(getConnectionState().isRebootWindowOpen).toBe(false);
            expect(getConnectionManager().held.value).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it("with Auto-Connect switched off while a retry is opening, ends the window when the retry settles", () => {
        const connectionStore = useConnectionStore();
        vi.useFakeTimers();
        try {
            useDevicesStore().autoConnect = true;
            connectionStore.connectionValid = true;
            establishConnection();

            reinitializeConnection();
            serialHandlers.disconnect({ detail: true });
            vi.advanceTimersByTime(1500 + 1000); // a retry starts, and its open does not complete
            expect(connectionStore.connectingTo).not.toBeNull();

            // Nothing else will reconnect, and the device is back: the window can end.
            useDevicesStore().autoConnect = false;
            vi.mocked(DeviceHandler.isListedDevice).mockReturnValue(true);
            vi.mocked(DeviceHandler.findDescribedDevice).mockReturnValue({ type: "serial", id: "/dev/ttyACM0" });
            vi.advanceTimersByTime(3000);
            expect(getConnectionState().isRebootWindowOpen).toBe(true); // the retry still opens

            fireConnectAttemptWatchdog();
            serial.connect.mockClear();
            vi.advanceTimersByTime(1000);

            expect(getConnectionState().isRebootWindowOpen).toBe(false);
            expect(getConnectionManager().held.value).toBe(false);
            expect(serial.connect).not.toHaveBeenCalled();
        } finally {
            vi.mocked(DeviceHandler.isListedDevice).mockReturnValue(false);
            vi.mocked(DeviceHandler.findDescribedDevice).mockReturnValue(undefined);
            vi.useRealTimers();
        }
    });

    it("keeps the session lease after a user disconnect until the link closes", () => {
        establishConnection();
        const session = getConnectionManager().session;

        disconnect();
        expect(getConnectionManager().session).toBe(session); // the close has not completed

        mspHelperInstance.enableArming.mock.calls.at(-1)?.[0]?.(); // complete the close
        expect(getConnectionManager().held.value).toBe(false);
    });
});

describe("connection_session reinitializeConnection — virtualMode reboot path", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        resetMocks();
    });

    it("toggles immediately then reconnects after 500ms when auto-connect is on (no MSP_REBOOT)", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().autoConnect = true;
            establishVirtualConnection();

            vi.mocked(MSP.send_message).mockClear();
            serial.disconnect.mockClear();
            mspHelperInstance.enableArming.mockClear();
            mspHelperInstance.disableArming.mockClear();

            reinitializeConnection();

            // Virtual path just toggles the link — no reboot command.
            expect(MSP.send_message).not.toHaveBeenCalledWith(MSPCodes.MSP_REBOOT, false, false);
            expect(mspHelperInstance.enableArming).toHaveBeenCalledTimes(1);
            expect(mspHelperInstance.disableArming).not.toHaveBeenCalled();
            // Mocked enableArming doesn't auto-invoke its callback — drive it to finish the close.
            mspHelperInstance.enableArming.mock.calls.at(-1)?.[0]?.();
            expect(serial.disconnect).toHaveBeenCalledTimes(1);

            // A single follow-up toggle 500ms later (one-shot, not a retry loop).
            serial.connect.mockClear();
            vi.advanceTimersByTime(500);
            expect(serial.connect).toHaveBeenCalledTimes(1);

            serial.connect.mockClear();
            vi.advanceTimersByTime(20000);
            expect(serial.connect).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it("toggles once and schedules no reconnect when auto-connect is off", () => {
        vi.useFakeTimers();
        try {
            useDevicesStore().autoConnect = false;
            establishVirtualConnection();

            serial.disconnect.mockClear();
            serial.connect.mockClear();
            mspHelperInstance.enableArming.mockClear();
            mspHelperInstance.disableArming.mockClear();

            reinitializeConnection();

            expect(mspHelperInstance.enableArming).toHaveBeenCalledTimes(1);

            expect(mspHelperInstance.disableArming).not.toHaveBeenCalled();
            mspHelperInstance.enableArming.mock.calls.at(-1)?.[0]?.();
            expect(serial.disconnect).toHaveBeenCalledTimes(1);

            vi.advanceTimersByTime(20000);
            expect(serial.connect).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe("connection_session MSP unresponsive-FC teardown", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        resetMocks();
    });

    afterEach(() => {
        // These cases drive MSP.last_received_timestamp directly; clear the singleton so a
        // later test can't inherit stale traffic state.
        MSP.last_received_timestamp = null;
    });

    it("registers MSP.onTimeout on connect and clears it on teardown", () => {
        establishConnection();
        expect(typeof MSP.onTimeout).toBe("function");

        serialHandlers.disconnect({ detail: true }); // teardown -> resetConnection
        expect(MSP.onTimeout).toBeNull();
    });

    it("drops the link and shows a dialog when the FC has gone fully silent", () => {
        establishConnection();
        getConnectionState().setLinkOpen(true);
        serial.disconnect.mockClear();
        dialogStore.open.mockClear();

        // last_received_timestamp older than DEAD_LINK_TIMEOUT (5 s): no inbound bytes for the
        // whole window, so the link classifies as dead.
        MSP.last_received_timestamp = Date.now() - 10_000;

        // MSP.onTimeout hook — fired after an errorAware request exhausts MAX_RETRIES.
        MSP.onTimeout!(MSPCodes.MSP_ANALOG);

        // Teardown runs via finishClose -> serial.disconnect, with no MSP round-trip to the dead FC.
        expect(serial.disconnect).toHaveBeenCalledTimes(1);

        // The protocol "disconnect" event drives onClosed, which raises the notice only after
        // the close settles (so it is not clobbered by onClosed's dialog dismissal).
        serialHandlers.disconnect({ detail: true });
        expect(dialogStore.open).toHaveBeenCalledWith(
            "InformationDialog",
            expect.objectContaining({ title: "connectionLostTitle", text: "connectionLostUnresponsive" }),
            expect.anything(),
        );
    });

    it("shows the dead-link notice once when a connect replaces the close", () => {
        establishConnection();
        getConnectionState().setLinkOpen(true);
        MSP.last_received_timestamp = Date.now() - 10_000;
        MSP.onTimeout!(MSPCodes.MSP_ANALOG);
        expect(serial.disconnect).toHaveBeenCalled();
        dialogStore.open.mockClear();

        // The user connects again before the close ends. The facade drops the old close's
        // "disconnect" event, so the connect finishes the old link's teardown and shows the notice.
        serial.connect.mockClear();
        establishConnection();
        expect(dialogStore.open).toHaveBeenCalledWith(
            "InformationDialog",
            expect.objectContaining({ text: "connectionLostUnresponsive" }),
            expect.anything(),
        );
        dialogStore.open.mockClear();

        // The new link closes normally: no second notice.
        serialHandlers.disconnect({ detail: true });
        expect(dialogStore.open).not.toHaveBeenCalledWith(
            "InformationDialog",
            expect.objectContaining({ text: "connectionLostUnresponsive" }),
            expect.anything(),
        );
    });

    it("keeps the link up when the FC is still sending data (slow, not dead)", () => {
        establishConnection();
        getConnectionState().setLinkOpen(true);
        serial.disconnect.mockClear();

        // last_received_timestamp inside DEAD_LINK_TIMEOUT: inbound traffic just arrived, so the
        // exhausted request is a latency spike, not a dead link.
        MSP.last_received_timestamp = Date.now();

        MSP.onTimeout!(MSPCodes.MSP_ANALOG);

        expect(serial.disconnect).not.toHaveBeenCalled();
    });

    it("ignores the timeout hook when not connected", () => {
        establishConnection();
        getConnectionState().setLinkOpen(false);
        serial.disconnect.mockClear();

        MSP.onTimeout!(MSPCodes.MSP_ANALOG);

        expect(serial.disconnect).not.toHaveBeenCalled();
    });
});
