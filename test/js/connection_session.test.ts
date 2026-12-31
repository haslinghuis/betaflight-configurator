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
import type { MspResponse } from "../../src/js/msp";
import { createPinia, setActivePinia } from "pinia";
import type { ResolvedAddress } from "../../src/js/device_address";
import type { LeaseLink } from "../../src/js/connection_manager";

// connection_session and serial_backend pull in a large import graph. Every collaborator is
// mocked, so the tests drive the connect/disconnect handlers directly.
const {
    timers,
    connectionStore,
    serial,
    serialHandlers,
    unmountVueTab,
    switchTab,
    selectDefaultTabWhenConnected,
    mspHelperInstance,
} = vi.hoisted(() => {
    const serialHandlers: Record<string, (event: { detail: unknown }) => void> = {};
    return {
        // The timer registry: the session's watchdogs never fire on their own here.
        timers: {
            addTimeout: vi.fn((_name: string, _code: () => void, _timeout: number) => {}),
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
            forgetDevice: vi.fn(async () => undefined),
        },
        unmountVueTab: vi.fn(),
        switchTab: vi.fn(),
        selectDefaultTabWhenConnected: vi.fn(),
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
    return (await import("./leaseLinkMock")).serialModule(serial);
});

// MSP — send_message is a no-op so onOpen's MSP chain stalls harmlessly
// (its callback never fires, so nothing past MSP_API_VERSION runs).
vi.mock("../../src/js/msp", () => ({
    __esModule: true,
    default: {
        send_message: vi.fn(),
        // A real link always resolves with a reply; "undefined" is for the virtual FC only.
        promise: vi.fn(() => Promise.resolve({ unsupported: 0 })),
        listen: vi.fn(),
        clearListeners: vi.fn(),
        disconnect_cleanup: vi.fn(),
        callbacks_cleanup: vi.fn(),
        read: vi.fn(),
        last_received_timestamp: null,
        TIMEOUT: 1000,
        MAX_RETRIES: 3,
    },
}));

vi.mock("../../src/js/msp/MSPHelper", () => ({
    __esModule: true,
    mspHelper: mspHelperInstance,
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

vi.mock("../../src/js/discovery", () => ({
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

vi.mock("../../src/stores/connection", () => ({
    __esModule: true,
    useConnectionStore: () => connectionStore,
}));

vi.mock("../../src/js/data_storage", () => ({
    __esModule: true,
    API_VERSION_ACCEPTED: "1.44.0",
    API_VERSION_1_44: "1.44.0",
    API_VERSION_1_45: "1.45.0",
    API_VERSION_1_46: "1.46.0",
    API_VERSION_1_47: "1.47.0",
    API_VERSION_MAX_SUPPORTED: "1.50.0",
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
vi.mock("../../src/js/bit", () => ({ __esModule: true, bit_check: vi.fn(() => false) }));
vi.mock("../../src/js/sensor_helpers", () => ({ __esModule: true, have_sensor: () => false }));
vi.mock("../../src/js/utils/updateTabList", () => ({ __esModule: true, updateTabList: vi.fn() }));
vi.mock("../../src/js/utils/applyExpertMode", () => ({ __esModule: true, applyExpertMode: vi.fn() }));
vi.mock("../../src/js/ConfigStorage", () => ({ __esModule: true, get: () => ({}), set: vi.fn() }));
vi.mock("../../src/js/utils/connection", () => ({ __esModule: true, ispConnected: vi.fn(() => false) }));
vi.mock("../../src/components/eventBus", () => ({
    __esModule: true,
    EventBus: { $on: vi.fn(), $emit: vi.fn() },
}));

import {
    connectDisconnect,
    disconnect,
    endSessionForModeReboot,
    initializeConnectionSession,
    prepareRebootReconnect,
    reinitializeConnection,
} from "../../src/js/connection_session";
import Discovery from "../../src/js/discovery";
import { useDevicesStore } from "../../src/stores/devices";
import { set as setConfig } from "../../src/js/ConfigStorage";
import MSP from "../../src/js/msp";
import MSPCodes from "../../src/js/msp/MSPCodes";
import { useFlightControllerStore } from "../../src/stores/fc";
import { EventBus } from "../../src/components/eventBus";
import { State } from "../../src/js/connection_state";
import { registerLeaseLink } from "../../src/js/connection_manager";
import { bit_check } from "../../src/js/bit";
import BuildApi from "../../src/js/BuildApi";
import { ispConnected } from "../../src/js/utils/connection";
import { MspCancelledError } from "../../src/js/msp/mspErrors";
import { getTracking } from "../../src/js/Analytics";

function loadedEvents() {
    return vi.mocked(getTracking()!.sendEvent).mock.calls.filter((c) => c[1] === "Loaded").length;
}

// As in the real store: connectLock is read-only and reads the connection manager.
Object.defineProperty(connectionStore, "connectLock", {
    get: () => getConnectionManager().busy.value,
});
import { useNavigationStore } from "../../src/stores/navigation";
import { gui_log } from "../../src/js/gui_log";
import { useConnectionStore } from "../../src/stores/connection";
import { getConnectionManager, getConnectionState } from "../../src/stores/connectionInstances";
import { useDialogStore } from "../../src/stores/dialog";

/** The real store, with spies on open and close. */
let dialogStore: ReturnType<typeof useDialogStore>;

const openTypes = () => dialogStore.dialogs.map(({ type }) => type);

// A fresh Pinia also makes a new connection state and manager, so no case inherits a reboot
// phase or a lease.
function resetMocks() {
    vi.clearAllMocks();
    vi.mocked(bit_check).mockReturnValue(false);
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
    dialogStore = useDialogStore();
    vi.spyOn(dialogStore, "open");
    vi.spyOn(dialogStore, "close");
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

// The mocked MSP chain stalls in the handshake, so the phase is set by hand.
function establishConnection() {
    connectDisconnect();
    expect(serial.connect).toHaveBeenCalled();
    serialHandlers.connect({ detail: true });
    getConnectionState().setPhase(State.CONNECTED);
}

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

// The timer registry is mocked: fire the last connectAttempt watchdog by hand.
function fireConnectAttemptWatchdog() {
    const call = timers.addTimeout.mock.calls.filter((c) => c[0] === "connectAttempt").at(-1);
    expect(call).toBeDefined();
    (call![1] as () => void)();
}

/** Fake timers for the reboot window, which each test ends before the timers go real again. */
function useRebootTimers() {
    beforeEach(() => {
        resetMocks();
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.advanceTimersByTime(60000);
        vi.useRealTimers();
    });
}

function infoDialogCount() {
    return vi.mocked(dialogStore.open).mock.calls.filter((c) => c[0] === "InformationDialog").length;
}

// Answers the last request of the code that the mocked MSP chain sent.
function replyTo(code: keyof typeof MSPCodes) {
    const call = vi
        .mocked(MSP.send_message)
        .mock.calls.filter((c) => c[0] === MSPCodes[code])
        .at(-1);
    expect(call).toBeDefined();
    (call![3] as () => void)();
}

// Drives the MSP handshake of the open link through MSP_BOARD_INFO.
function replyHandshakeToBoardInfo(apiVersion: string) {
    const fcStore = useFlightControllerStore();
    fcStore.config.apiVersion = apiVersion;
    replyTo("MSP_API_VERSION");
    fcStore.config.flightControllerIdentifier = "BTFL";
    replyTo("MSP_FC_VARIANT");
    replyTo("MSP_FC_VERSION");
    replyTo("MSP_BUILD_INFO");
    replyTo("MSP_BOARD_INFO");
}

// Granting permission from the Connect button starts two connects (the addedDevice event and
// the button itself). A second open() of the same port throws.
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

// A bookmarked address reaches the transport only through the manual selection and portOverride.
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

    it("keeps the target it connected with when portOverride is edited later", () => {
        useDevicesStore().selected = { type: "manual" };
        useDevicesStore().portOverride = "tcp://192.168.4.1:5761";

        connectDisconnect();
        useDevicesStore().portOverride = "ws://elsewhere.local";

        expect(connectionStore.connectingTo).toEqual({ type: "manual", target: "tcp://192.168.4.1:5761" });
    });

    // Never virtual mode, whatever the manual target says.
    it.each(["virtual", "bluetooth-x"])("opens a manual target of %s as a manual address", (target) => {
        useDevicesStore().selected = { type: "manual" };
        useDevicesStore().portOverride = target;

        connectDisconnect();

        expect(serial.connect).toHaveBeenCalledTimes(1);
        expect(serial.connect.mock.calls[0][0]).toEqual({ type: "manual", target });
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

// A `?connect=` link opens the manual connection it names, and keeps it through device discovery.
describe("connection_session connect deeplink", () => {
    const DEEPLINK_TARGET = "tcp://192.168.4.1:5761";

    beforeEach(() => {
        resetMocks();
        useDevicesStore().selected = null;
        useDevicesStore().portOverride = "/dev/rfcomm0";
        // A discovered serial port would auto-connect if the deeplink did not own the connection.
        useDevicesStore().autoConnect = true;
        window.history.replaceState(null, "", `/?connect=${DEEPLINK_TARGET}`);
    });

    it("connects to the deeplink target through the manual selection and holds it through device discovery", async () => {
        initializeConnectionSession();

        expect(setConfig).toHaveBeenCalledWith({ portOverride: DEEPLINK_TARGET });
        expect(useDevicesStore().selected).toEqual({ type: "manual" });
        expect(useDevicesStore().portOverride).toBe(DEEPLINK_TARGET);
        expect(serial.connect).toHaveBeenCalledTimes(1);
        expect(serial.connect.mock.calls[0][0]).toEqual({ type: "manual", target: DEEPLINK_TARGET });
        expect(connectionStore.connectingTo).toEqual({ type: "manual", target: DEEPLINK_TARGET });
        // Single-use: the parameter must not reconnect on refresh.
        expect(window.location.search).toBe("");

        // The real selectActivePort must keep the manual selection while the open is pending.
        const { default: realDiscovery } =
            await vi.importActual<typeof import("../../src/js/discovery")>("../../src/js/discovery");
        useDevicesStore().lists.serial = [{ path: "/dev/ttyACM0", displayName: "Betaflight STM Electronics" }];
        expect(realDiscovery.selectActivePort({ type: "serial", id: "/dev/ttyACM0" })).toEqual({ type: "manual" });
        expect(useDevicesStore().selected).toEqual({ type: "manual" });

        // The auto-select listener stands down while the deeplink connect is in flight.
        const autoSelect = vi
            .mocked(EventBus.$on)
            .mock.calls.find((c) => c[0] === "device-handler:auto-select-serial-device")?.[1];
        expect(autoSelect).toBeTypeOf("function");

        serial.connect.mockClear();
        autoSelect!();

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
        resetMocks();
    });

    it("UNEXPECTED disconnect runs the shared UI teardown", () => {
        establishConnection();
        useNavigationStore().activeTab = "configuration";
        switchTab.mockClear();
        unmountVueTab.mockClear();
        timers.removeTimeout.mockClear();
        mspHelperInstance.enableArming.mockClear();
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

        serialHandlers.disconnect({ detail: true });

        expect(switchTab).toHaveBeenCalledWith("landing", { mode: "disconnected" });
        expect(lockAtSwitch).toBe(false);
        expect(upload?.released).toBe(true);
        expect(unmountVueTab).toHaveBeenCalledTimes(1);
        expect(connectionStore.connectLock).toBe(false);
        expect(connectionStore.connectedTo).toBeNull();
        expect(getConnectionManager().held.value).toBe(false);
        // A stale watchdog would fire into the next connection.
        expect(timers.removeTimeout).toHaveBeenCalledWith("connecting");
        expect(timers.removeTimeout).toHaveBeenCalledWith("connectAttempt");
        expect(mspHelperInstance.enableArming).not.toHaveBeenCalled();
        expect(mspHelperInstance.disableArming).not.toHaveBeenCalled();

        // The next action is a connect, not a disconnect.
        serial.connect.mockClear();
        connectDisconnect();
        expect(serial.connect).toHaveBeenCalled();
    });

    // An unmount here left a blank content area that switchTab() does not remount.
    it("repeated disconnects while already on landing do NOT blank the content", () => {
        establishConnection();
        useNavigationStore().activeTab = "landing";
        unmountVueTab.mockClear();

        serialHandlers.disconnect({ detail: true });
        serialHandlers.disconnect({ detail: true });

        expect(unmountVueTab).not.toHaveBeenCalled();
    });

    // The reboot flow owns its own modal.
    it("on an unexpected disconnect, closes all dialogs but the reboot dialog", () => {
        establishConnection();
        dialogStore.open("RebootDialog");
        dialogStore.open("EscDshotDirectionDialog");
        dialogStore.open("InformationDialog");

        serialHandlers.disconnect({ detail: true });

        expect(openTypes()).toEqual(["RebootDialog"]);
    });

    // A covered dialog of the session must not come back without the link.
    it("on an intentional disconnect, closes all dialogs", () => {
        establishConnection();
        useConnectionStore().connectionValid = true;
        dialogStore.open("UnsavedChangesDialog");
        dialogStore.open("InteractiveDialog");
        dialogStore.open("InformationDialog");

        disconnect();
        mspHelperInstance.enableArming.mock.calls.at(-1)![0]();

        expect(openTypes()).toEqual([]);
    });

    it("after a failed handshake, keeps only the notice", () => {
        establishConnection();
        dialogStore.open("ReportProblemsDialog");
        dialogStore.open("InformationDialog");

        disconnect();
        mspHelperInstance.enableArming.mock.calls.at(-1)![0]();

        expect(openTypes()).toEqual(["InformationDialog"]);
    });

    it("INTENTIONAL disconnect does NOT double-fire teardown on the later disconnect event", () => {
        establishConnection();
        switchTab.mockClear();
        unmountVueTab.mockClear();
        mspHelperInstance.enableArming.mockClear();
        mspHelperInstance.disableArming.mockClear();

        disconnect();

        expect(mspHelperInstance.enableArming).toHaveBeenCalledTimes(1);
        expect(mspHelperInstance.disableArming).not.toHaveBeenCalled();
        const finishClose = mspHelperInstance.enableArming.mock.calls[0][0];
        expect(typeof finishClose).toBe("function");
        finishClose();
        const switchTabCallsAfterIntentional = switchTab.mock.calls.length;
        expect(switchTabCallsAfterIntentional).toBeGreaterThanOrEqual(1);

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

        // The facade drops the close event of the old link, so the backend must not wait for it.
        serial.connect.mockClear();
        vi.mocked(timers.addTimeout).mockClear();
        connectDisconnect();
        expect(serial.connect).toHaveBeenCalledTimes(1);
        expect(connectionStore.connectionValid).toBe(false);
        expect(switchTab.mock.calls).toHaveLength(switchTabCalls);

        // The open stalls and the watchdog ends it. It must not open later.
        fireConnectAttemptWatchdog();
        expect(connectionStore.connectingTo).toBeNull();
        expect(serial.cancelPendingOpen).toHaveBeenCalled();
    });

    it("removes the link listeners when the selection fell back to virtual before the close", () => {
        establishConnection();
        useDevicesStore().selected = { type: "virtual" };
        serial.removeEventListener.mockClear();

        serialHandlers.disconnect({ detail: true });

        const removed = serial.removeEventListener.mock.calls.map((c) => c[0]);
        expect(removed).toEqual(expect.arrayContaining(["connect", "disconnect", "receive"]));
    });
});

describe("connection_session failed connect", () => {
    beforeEach(() => {
        resetMocks();
    });

    // A port held by another application fails every time, also with Auto-Connect on.
    it.each([false, true])(
        "shows the dialog when a user connect fails to open, and leaves no link (Auto-Connect %s)",
        (autoConnect) => {
            useDevicesStore().autoConnect = autoConnect;
            connectDisconnect();
            expect(getConnectionManager().session).not.toBeNull();

            serialHandlers.connect({ detail: false });

            expect(infoDialogCount()).toBe(1);
            expect(serial.disconnect).not.toHaveBeenCalled();
            expect(getConnectionManager().held.value).toBe(false);
            // Not marked connected: the next action is a connect.
            serial.connect.mockClear();
            connectDisconnect();
            expect(serial.connect).toHaveBeenCalled();
        },
    );

    it("closes the transport when the API version is rejected after the open", () => {
        connectDisconnect();
        serialHandlers.connect({ detail: true });

        useFlightControllerStore().config.apiVersion = "0.0.0";
        const apiVersionCall = vi.mocked(MSP.send_message).mock.calls.find((c) => c[0] === MSPCodes.MSP_API_VERSION);
        expect(apiVersionCall).toBeDefined();
        (apiVersionCall?.[3] as (() => void) | undefined)?.();

        expect(serial.disconnect).toHaveBeenCalledTimes(1);
        expect(getConnectionState().linkOpen).toBe(false);
    });

    // The port vanished between the list refresh and the open (issue #5368).
    it("stays silent when an app-initiated open fails, and recovers on the next device event", () => {
        useDevicesStore().autoConnect = true;

        connectDisconnect({ automatic: true });
        serialHandlers.connect({ detail: false });

        expect(infoDialogCount()).toBe(0);
        expect(connectionStore.connectingTo).toBeNull();
        expect(useDevicesStore().pickerDisabled).toBe(false);

        serial.connect.mockClear();
        connectDisconnect({ automatic: true });
        expect(serial.connect).toHaveBeenCalled();
        serialHandlers.connect({ detail: true });
        expect(connectionStore.connectedTo).toEqual({ type: "serial", id: "/dev/ttyACM0" });
        expect(infoDialogCount()).toBe(0);
    });

    // A handshake rejected after the open is terminal, whoever started the attempt.
    it("reports an app-initiated failure AFTER the link opened (handshake rejected)", () => {
        useDevicesStore().autoConnect = true;

        connectDisconnect({ automatic: true });
        serialHandlers.connect({ detail: true });
        vi.mocked(dialogStore.open).mockClear();

        useFlightControllerStore().config.apiVersion = "0.0.0";
        (vi.mocked(MSP.send_message).mock.calls.at(-1)?.[3] as (() => void) | undefined)?.();

        expect(infoDialogCount()).toBe(1);
    });

    // send_message calls back synchronously when the link dropped again.
    it("reports a handshake rejected synchronously, inside onOpen", () => {
        useDevicesStore().autoConnect = true;

        connectDisconnect({ automatic: true });
        vi.mocked(dialogStore.open).mockClear();

        vi.mocked(MSP.send_message).mockImplementationOnce((_code, _data, _sent, callback) => {
            useFlightControllerStore().config.apiVersion = "0.0.0";
            (callback as (() => void) | undefined)?.();
            return false;
        });

        serialHandlers.connect({ detail: true });

        expect(infoDialogCount()).toBe(1);
    });

    it("makes no automatic attempt at all with Auto-Connect OFF", () => {
        initializeConnectionSession();
        const autoSelect = vi
            .mocked(EventBus.$on)
            .mock.calls.find((c) => c[0] === "device-handler:auto-select-serial-device")?.[1];
        expect(autoSelect).toBeTypeOf("function");

        useDevicesStore().autoConnect = false;
        serial.connect.mockClear();
        autoSelect!();
        expect(serial.connect).not.toHaveBeenCalled();

        useDevicesStore().autoConnect = true;
        vi.mocked(dialogStore.open).mockClear();
        autoSelect!();
        expect(serial.connect).toHaveBeenCalled();

        serialHandlers.connect({ detail: false });
        expect(infoDialogCount()).toBe(0);
    });
});

describe("connection_session BLE Save-and-Reboot reconnect", () => {
    useRebootTimers();

    it("keeps the BLE link open at the flush delay (soft reset) and re-handshakes on it (auto-connect on)", () => {
        dialogStore.open("BoardAlignmentWizardDialog");
        dialogStore.open("InteractiveDialog");
        useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
        useDevicesStore().autoConnect = true;
        establishConnection();

        serial.disconnect.mockClear();
        serial.connect.mockClear();
        switchTab.mockClear();

        reinitializeConnection();

        // At the flush the app state resets, but the GATT session is kept: a new one can be
        // deaf on Linux/BlueZ.
        vi.advanceTimersByTime(1500);
        expect(serial.disconnect).not.toHaveBeenCalled();
        expect(switchTab).toHaveBeenCalledWith("landing", { mode: "disconnected" });

        vi.advanceTimersByTime(1000);
        expect(serial.connect).toHaveBeenCalled();
        // The wizard has the alignment from before the reboot. The CLI panel can be the cause of the reboot.
        expect(openTypes()).not.toContain("BoardAlignmentWizardDialog");
        expect(openTypes()).toContain("InteractiveDialog");
    });

    // A close and a fast open gives a deaf GATT session on Linux/BlueZ.
    it("reuses the kept BLE link when the user connects to the rebooted device in the window", () => {
        useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
        useDevicesStore().autoConnect = true;
        establishConnection();
        serial.connected = true; // the GATT session stays open through the reboot

        reinitializeConnection();
        vi.advanceTimersByTime(1500); // the flush: app-level reset, the link is kept
        serial.connect.mockClear();
        serial.disconnect.mockClear();
        vi.mocked(dialogStore.open).mockClear();

        connectDisconnect();

        expect(getConnectionState().isRebootWindowOpen).toBe(false);
        expect(serial.disconnect).not.toHaveBeenCalled();
        expect(serial.connect).toHaveBeenCalledTimes(1);
        expect(serial.connect).toHaveBeenLastCalledWith(
            { type: "bluetooth", id: "bluetooth_1" },
            expect.anything(),
            undefined,
        );
        serialHandlers.connect({ detail: true });
        vi.advanceTimersByTime(30000);
        expect(serial.disconnect).not.toHaveBeenCalled();
        expect(infoDialogCount()).toBe(0);
    });

    it("closes the kept BLE link when the user connects to another device in the window", () => {
        useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
        useDevicesStore().autoConnect = true;
        establishConnection();
        serial.connected = true; // the GATT session stays open through the reboot

        reinitializeConnection();
        vi.advanceTimersByTime(1500); // the flush: app-level reset, the link is kept
        serial.connect.mockClear();
        serial.disconnect.mockClear();

        useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
        connectDisconnect();

        expect(serial.disconnect).toHaveBeenCalledTimes(1);
        expect(serial.connect).toHaveBeenCalledTimes(1);
        expect(serial.disconnect.mock.invocationCallOrder[0]).toBeLessThan(serial.connect.mock.invocationCallOrder[0]);
        expect(serial.connect).toHaveBeenLastCalledWith(
            { type: "serial", id: "/dev/ttyACM0" },
            expect.anything(),
            undefined,
        );
        expect(getConnectionState().isRebootWindowOpen).toBe(false);
        expect(getConnectionState().intentionalDisconnect).toBe(false); // the close mark is consumed
    });

    it("forces connectionValid false on reboot so the dialog waits for a real reconnect", () => {
        const connectionStore = useConnectionStore();
        useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
        useDevicesStore().autoConnect = true;
        establishConnection();
        // A stale true would make the reboot dialog end the window before the retry loop runs.
        connectionStore.connectionValid = true;

        reinitializeConnection();

        expect(connectionStore.connectionValid).toBe(false);
    });

    it("drops the link, and the tab a save was reopening, when auto-connect is off", () => {
        useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
        useDevicesStore().autoConnect = false;
        establishConnection();
        useNavigationStore().tabAfterReconnect = { tab: "ports", mode: "connected" };
        serial.disconnect.mockClear();
        serial.connect.mockClear();

        reinitializeConnection();
        vi.advanceTimersByTime(1500);

        expect(serial.disconnect).toHaveBeenCalled();
        expect(useNavigationStore().tabAfterReconnect).toBeNull();
        vi.advanceTimersByTime(10000);
        expect(serial.connect).not.toHaveBeenCalled();
    });

    it("drops the tab a save was reopening when the reboot window times out without a reconnect", () => {
        const navigationStore = useNavigationStore();
        useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
        useDevicesStore().autoConnect = true;
        establishConnection();
        navigationStore.tabAfterReconnect = { tab: "ports", mode: "connected" };

        reinitializeConnection();

        vi.advanceTimersByTime(5000);
        expect(navigationStore.tabAfterReconnect).toEqual({ tab: "ports", mode: "connected" });

        vi.advanceTimersByTime(30000);
        expect(navigationStore.tabAfterReconnect).toBeNull();
    });

    it("drops the tab a save was reopening when the user disconnects during the reboot window", () => {
        const navigationStore = useNavigationStore();
        useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
        useDevicesStore().autoConnect = true;
        establishConnection();
        navigationStore.tabAfterReconnect = { tab: "ports", mode: "connected" };

        reinitializeConnection();
        disconnect();
        mspHelperInstance.enableArming.mock.calls.at(-1)?.[0]?.();

        expect(navigationStore.tabAfterReconnect).toBeNull();
    });

    it("drops the tab a save was reopening when the reconnect lands in a CLI-only session", () => {
        const navigationStore = useNavigationStore();
        navigationStore.tabAfterReconnect = { tab: "backups", mode: "loggedin" };

        connectDisconnect();
        serialHandlers.connect({ detail: true });
        useFlightControllerStore().config.apiVersion = "1.0.0"; // too old: CLI only
        (vi.mocked(MSP.send_message).mock.calls.at(-1)?.[3] as (() => void) | undefined)?.();

        expect(getConnectionState().state).toBe("CLI");
        expect(navigationStore.tabAfterReconnect).toBeNull();
    });
});

// beginDisconnect calls mspHelper.enableArming once: that call stands for "a disconnect started".
// The address matching itself is covered in device_address.test.ts.
describe("connection_session removedDevice", () => {
    beforeEach(() => {
        resetMocks();
        initializeConnectionSession();
        establishConnection();
        connectionStore.connectedTo = { type: "serial", id: "serial_1" };
        mspHelperInstance.enableArming.mockClear();
    });

    it("removing a DIFFERENT device does NOT disconnect the active connection", () => {
        serialHandlers.removedDevice({ detail: { path: "serial_0" } });
        serialHandlers.removedDevice({ detail: { path: "" } });

        expect(mspHelperInstance.enableArming).not.toHaveBeenCalled();
        serialHandlers.disconnect({ detail: true });
    });

    it("removing the CONNECTED device DOES disconnect", () => {
        serialHandlers.removedDevice({ detail: { path: "serial_1" } });

        expect(mspHelperInstance.enableArming).toHaveBeenCalledTimes(1);
        mspHelperInstance.enableArming.mock.calls.at(-1)?.[0]?.();
    });

    // A DFU device is never the session's device, also when a manual target equals its path.
    it.each([
        ["a DFU device with the path of the manual target", { path: "usb_1", protocolType: "usb" }],
        ["no detail", undefined],
        ["a detail without a path", {}],
    ])("removing %s does NOT disconnect", (_name, detail) => {
        connectionStore.connectedTo = { type: "manual", target: "usb_1" };

        serialHandlers.removedDevice({ detail });

        expect(mspHelperInstance.enableArming).not.toHaveBeenCalled();
        serialHandlers.disconnect({ detail: true });
    });
});

// The reboot rules read the target recorded when the reboot started, not the live selection: the
// selection can change, and the device can leave the list, before the flush timer fires.
describe("connection_session reboot target — recorded when the reboot starts", () => {
    useRebootTimers();
    afterEach(() => {
        vi.mocked(Discovery.describeDevice).mockImplementation((address) => ({
            path: (address as { id: string }).id,
            vendorId: 1155,
            productId: 22336,
        }));
    });

    it("gives a manual /dev/rfcomm0 link the driven reboot window and drops the link at the flush", () => {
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
    });

    // An mDNS TCP bridge keeps its socket open while the FC reboots, as a manual link does.
    it("drops a listed TCP link at the flush and reconnects it", () => {
        useDevicesStore().selected = { type: "tcp", id: "tcp://betaflight.local:5761" };
        useDevicesStore().autoConnect = true;
        establishConnection();
        serial.disconnect.mockClear();
        serial.connect.mockClear();

        reinitializeConnection();
        expect(getConnectionState().rebootWindowMs).toBe(20000);

        vi.advanceTimersByTime(1500);
        expect(serial.disconnect).toHaveBeenCalledTimes(1);
        expect(getConnectionState().linkOpen).toBe(false);

        vi.advanceTimersByTime(1000);
        expect(serial.connect).toHaveBeenCalledTimes(1);
        expect(useConnectionStore().connectingTo).toEqual({ type: "tcp", id: "tcp://betaflight.local:5761" });
    });

    // A manual target is in no device list, so a device event moves the selection to another
    // device while the manual link stays open. The reboot is about the open link.
    it("records the open manual link when the selection moved to another device before the reboot", () => {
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
            vi.mocked(dialogStore.open).mockClear();
        }

        function failureDialogs() {
            return vi
                .mocked(dialogStore.open)
                .mock.calls.filter(
                    (c) =>
                        c[0] === "InformationDialog" &&
                        (c[1] as { text?: string })?.text === "rebootFlightControllerFailed",
                ).length;
        }

        // Drive the MSP handshake of the open retry to the custom-defaults prompt (API 1.45, a
        // board with custom defaults in the DEFAULTS_BARE state).
        // @returns the callbacks of the prompt
        function openCustomDefaultsPrompt() {
            const fcStore = useFlightControllerStore();
            const reply = (code: keyof typeof MSPCodes) => {
                const call = vi
                    .mocked(MSP.send_message)
                    .mock.calls.filter((c) => c[0] === MSPCodes[code])
                    .at(-1);
                expect(call).toBeDefined();
                (call![3] as () => void)();
            };
            vi.mocked(bit_check).mockReturnValue(true);
            fcStore.config.apiVersion = "1.45.0";
            reply("MSP_API_VERSION");
            fcStore.config.flightControllerIdentifier = "BTFL";
            reply("MSP_FC_VARIANT");
            reply("MSP_FC_VERSION");
            reply("MSP_BUILD_INFO");
            fcStore.config.configurationState = fcStore.CONFIGURATION_STATES.DEFAULTS_BARE;
            reply("MSP_BOARD_INFO");
            const prompt = vi.mocked(dialogStore.open).mock.calls.find((c) => c[0] === "YesNoDialog");
            expect(prompt).toBeDefined();
            return prompt![2] as { yes: () => void; no: () => void };
        }

        afterEach(() => {
            serial.connect.mockReset();
        });

        it("reports the failure when no reboot dialog shows it (Presets tab)", () => {
            rebootWithoutReconnect("presets");
            vi.advanceTimersByTime(30000);

            expect(getConnectionState().isRebootWindowOpen).toBe(false);
            expect(failureDialogs()).toBe(1);
            expect(getConnectionManager().session).toBeNull();
        });

        it("leaves the report to the reboot dialog when it is open", () => {
            rebootWithoutReconnect("configuration");
            dialogStore.open("RebootDialog");
            vi.advanceTimersByTime(30000);

            expect(getConnectionState().isRebootWindowOpen).toBe(false);
            expect(failureDialogs()).toBe(0);
        });

        it("ends the window at its deadline when the FC did not reboot (the serial link stays open)", () => {
            useDevicesStore().autoConnect = true;
            useNavigationStore().activeTab = "presets";
            establishConnection();
            reinitializeConnection(); // the FC ignores the reboot: no disconnect event
            vi.mocked(dialogStore.open).mockClear();

            vi.advanceTimersByTime(9000);
            expect(getConnectionState().isRebootWindowOpen).toBe(true);

            vi.advanceTimersByTime(2000);
            expect(getConnectionState().isRebootWindowOpen).toBe(false);
            expect(getConnectionState().linkOpen).toBe(true);
            vi.advanceTimersByTime(30000);
            expect(failureDialogs()).toBe(1);
        });

        // The cycle owns its retry. At the deadline it ends the retry, then reports the failure once.
        it("ends the retry handshake at the deadline, and reports once", () => {
            rebootWithoutReconnect("presets", true);
            vi.advanceTimersByTime(10500);

            expect(getConnectionState().isRebootWindowOpen).toBe(false);
            expect(getConnectionState().linkOpen).toBe(false);
            expect(serial.disconnect).toHaveBeenCalled();
            expect(timers.removeTimeout).toHaveBeenCalledWith("connecting");
            expect(getConnectionManager().session).toBeNull();
            expect(failureDialogs()).toBe(1);
            expect(dialogStore.open).toHaveBeenCalledTimes(1);
            expect(openTypes()).toEqual(["InformationDialog"]);

            // A late handshake reply cannot connect the session again.
            serial.connect.mockClear();
            vi.advanceTimersByTime(30000);
            expect(serial.connect).not.toHaveBeenCalled();
            expect(useConnectionStore().connectionValid).toBe(false);
            expect(dialogStore.open).toHaveBeenCalledTimes(1);
        });

        // The prompt belongs to the retry. The end of the window ends both and shows the notice.
        it("ends a retry that waits at the custom-defaults prompt when the window ends", () => {
            rebootWithoutReconnect("presets", true);
            vi.advanceTimersByTime(5000);
            openCustomDefaultsPrompt();

            vi.advanceTimersByTime(30000);

            expect(getConnectionState().isRebootWindowOpen).toBe(false);
            expect(getConnectionState().linkOpen).toBe(false);
            expect(openTypes()).toEqual(["InformationDialog"]);
            expect(failureDialogs()).toBe(1);
        });

        // The user takes over the reconnect: the cycle ends, and the attempt reports its own result.
        it("ends the cycle when the user connects to the rebooting device, and keeps the user's handshake", () => {
            useDevicesStore().autoConnect = true;
            useNavigationStore().activeTab = "presets";
            establishConnection();
            reinitializeConnection();
            serialHandlers.disconnect({ detail: true });
            serial.connect.mockImplementation(() => {});
            vi.advanceTimersByTime(9000);
            fireConnectAttemptWatchdog(); // the open of the last retry fails
            vi.mocked(dialogStore.open).mockClear();
            vi.mocked(gui_log).mockClear();

            connectDisconnect(); // the user connects to the rebooting device
            expect(getConnectionState().isRebootWindowOpen).toBe(false);
            serialHandlers.connect({ detail: true });
            serial.disconnect.mockClear();
            serial.connect.mockClear();

            vi.advanceTimersByTime(2000);

            expect(getConnectionState().linkOpen).toBe(true);
            expect(serial.disconnect).not.toHaveBeenCalled();
            expect(serial.connect).not.toHaveBeenCalled();
            expect(failureDialogs()).toBe(0);
            expect(gui_log).not.toHaveBeenCalledWith("rebootFlightControllerFailed");
            expect(getConnectionState().state).toBe(State.HANDSHAKING);
        });

        it("lets a user handshake in the window connect without a failure notice", async () => {
            useDevicesStore().autoConnect = true;
            useNavigationStore().activeTab = "presets";
            establishConnection();
            reinitializeConnection();
            serialHandlers.disconnect({ detail: true });
            serial.connect.mockImplementation(() => {});
            vi.advanceTimersByTime(9000);
            fireConnectAttemptWatchdog();
            connectDisconnect();
            serialHandlers.connect({ detail: true });
            vi.mocked(dialogStore.open).mockClear();
            vi.mocked(gui_log).mockClear();
            vi.advanceTimersByTime(2000);
            expect(getConnectionState().isRebootWindowOpen).toBe(false);

            useFlightControllerStore().config.deviceIdentifier = "0123";
            replyHandshakeToBoardInfo("1.46.0");
            await vi.advanceTimersByTimeAsync(0);
            const setRtc = mspHelperInstance.disableArming.mock.calls.at(-1)?.[0] as () => void;
            expect(setRtc).toBeTypeOf("function");
            expect(loadedEvents()).toBe(0);
            setRtc();
            replyTo("MSP_SET_RTC");

            expect(loadedEvents()).toBe(1);
            expect(useConnectionStore().connectionValid).toBe(true);
            expect(getConnectionState().state).toBe(State.CONNECTED);
            expect(failureDialogs()).toBe(0);
            expect(gui_log).not.toHaveBeenCalledWith("rebootFlightControllerFailed");
        });

        // A link that sends bytes gets one more stall slice. A silent link is dropped for a retry.
        it("gives a stall slice to a handshake that sends bytes, and drops a silent one", () => {
            rebootWithoutReconnect("presets", true);
            vi.advanceTimersByTime(3000);
            const stalls = () => timers.addTimeout.mock.calls.filter((c) => c[0] === "connecting");
            const slices = stalls().length;

            MSP.last_received_timestamp = performance.now();
            (stalls().at(-1)![1] as () => void)();
            expect(stalls()).toHaveLength(slices + 1);
            expect(getConnectionState().linkOpen).toBe(true);

            MSP.last_received_timestamp = null;
            (stalls().at(-1)![1] as () => void)();
            expect(getConnectionState().linkOpen).toBe(false);
            expect(getConnectionState().state).toBe(State.RECONNECTING);
            expect(failureDialogs()).toBe(0);
        });
    });

    // A CLI save closes the port before the reconnect cycle starts. The close clears the connected
    // address, and a device event can move the selection to a fallback in that gap.
    it("keeps the target that a CLI save recorded before the port closed", () => {
        useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
        useDevicesStore().autoConnect = true;
        useNavigationStore().activeTab = "presets";
        establishConnection();

        const reboot = prepareRebootReconnect();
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
        reboot.schedule();

        const state = getConnectionState();
        expect(state.rebootTarget?.address).toEqual({ type: "serial", id: "/dev/ttyACM0" });
        expect(state.rebootTarget?.device).toEqual({ path: "/dev/ttyACM0", vendorId: 1155, productId: 22336 });
        // The clock starts again with the cycle, so a slow save does not shorten the window.
        expect(state.rebootWindowStartedAt).toBeGreaterThan(startedAt);
    });

    // The link drops at once after a CLI save, and the user connects to another device before
    // the flush. The user ends the reboot: the flush must not drop or reset the new link.
    it("ends the reboot when the user connects to another device during the window", () => {
        useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
        useDevicesStore().autoConnect = false;
        establishConnection();
        const reboot = prepareRebootReconnect();
        serialHandlers.disconnect({ detail: true });
        reboot.schedule();

        serial.disconnect.mockClear();
        serial.connect.mockClear();
        useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
        establishConnection();
        expect(getConnectionState().isRebootWindowOpen).toBe(false);

        vi.advanceTimersByTime(1500);
        expect(serial.disconnect).not.toHaveBeenCalled();
        expect(useConnectionStore().connectedTo).toEqual({ type: "serial", id: "/dev/ttyACM0" });
    });

    // A BLE link stays open through a CLI save. The tabs must not see a valid connection then.
    it("marks a BLE link not valid when a CLI save schedules the reconnect", () => {
        useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
        establishConnection();
        useConnectionStore().connectionValid = true;
        const reboot = prepareRebootReconnect();

        reboot.schedule();

        expect(useConnectionStore().connectionValid).toBe(false);
    });

    // The user disconnects during a CLI save. The disconnect closes the window that the save
    // opened, and the command then fails with a closed connection. That must not start a reconnect.
    it("starts no reconnect when a user disconnect closes the window of a CLI save", () => {
        useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
        useDevicesStore().autoConnect = true;
        establishConnection();
        const reboot = prepareRebootReconnect();

        disconnect();
        mspHelperInstance.enableArming.mock.calls.at(-1)?.[0]?.(); // the teardown closes the link
        expect(getConnectionState().isRebootWindowOpen).toBe(false);
        serial.connect.mockClear();

        reboot.schedule();

        expect(getConnectionState().isRebootWindowOpen).toBe(false);
        vi.advanceTimersByTime(30000);
        expect(serial.connect).not.toHaveBeenCalled();
        expect(getConnectionState().state).toBe(State.IDLE);
    });

    // The FC closes the port when it reboots. The window stays open, so the reconnect starts.
    it("reconnects after a CLI save when the FC closes the port", () => {
        useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
        useDevicesStore().autoConnect = true;
        useNavigationStore().activeTab = "presets";
        establishConnection();
        const reboot = prepareRebootReconnect();
        serialHandlers.disconnect({ detail: true });
        serial.connect.mockClear();

        reboot.schedule();

        expect(getConnectionState().isRebootWindowOpen).toBe(true);
        vi.advanceTimersByTime(2500); // the flush, then the first retry
        expect(serial.connect).toHaveBeenCalledTimes(1);
    });

    // The FC refused the save and does not reboot. The window closes at once, and the session
    // stays connected.
    it("closes the reboot window and stays connected when the FC refused the save", () => {
        useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
        establishConnection();
        useConnectionStore().connectionValid = true;
        const reboot = prepareRebootReconnect();
        expect(getConnectionState().isRebootWindowOpen).toBe(true);

        reboot.cancel();

        expect(getConnectionState().isRebootWindowOpen).toBe(false);
        expect(getConnectionState().state).toBe(State.CONNECTED);
        expect(useConnectionStore().connectionValid).toBe(true);
    });

    // A save that did not reboot the FC leaves a native USB link open. It stays valid, and the
    // reboot window ends as connected.
    it("keeps a native USB link valid when a CLI save did not reboot the FC", () => {
        useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
        useDevicesStore().autoConnect = true;
        establishConnection();
        useConnectionStore().connectionValid = true;
        const reboot = prepareRebootReconnect();

        reboot.schedule();
        expect(useConnectionStore().connectionValid).toBe(true);

        vi.advanceTimersByTime(5000);
        expect(getConnectionState().isRebootWindowOpen).toBe(false);
        expect(useConnectionStore().connectionValid).toBe(true);
    });

    // A first save did not reboot the FC, and its cycle runs. A second save opens a new window
    // before the first tick of that cycle. The old cycle must not end the new window.
    it("stops an older reboot cycle when a second CLI save opens a new window", () => {
        useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
        useDevicesStore().autoConnect = true;
        establishConnection();
        useConnectionStore().connectionValid = true;
        const first = prepareRebootReconnect();
        first.schedule();

        const second = prepareRebootReconnect();
        vi.advanceTimersByTime(5000);
        expect(getConnectionState().isRebootWindowOpen).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
        first.schedule(); // a replaced cycle starts nothing
        expect(vi.getTimerCount()).toBe(0);

        // The second save starts its own cycle, and that cycle ends the window.
        second.schedule();
        expect(vi.getTimerCount()).toBe(1);
        vi.advanceTimersByTime(5000);
        expect(getConnectionState().isRebootWindowOpen).toBe(false);
        expect(useConnectionStore().connectionValid).toBe(true);
    });

    // A TCP bridge link is dropped at the flush. A user connect to the rebooting device before
    // the flush ends the cycle, so the flush does not drop the user's link.
    it("ends the reboot when the user connects to the rebooting device itself", () => {
        useDevicesStore().selected = { type: "tcp", id: "tcp://betaflight.local:5761" };
        useDevicesStore().autoConnect = true;
        establishConnection();
        const reboot = prepareRebootReconnect();
        serialHandlers.disconnect({ detail: true });
        reboot.schedule();
        vi.mocked(dialogStore.open).mockClear();
        serial.disconnect.mockClear();

        establishConnection();
        useConnectionStore().connectionValid = true;
        expect(getConnectionState().isRebootWindowOpen).toBe(false);

        vi.advanceTimersByTime(30000);
        expect(serial.disconnect).not.toHaveBeenCalled();
        expect(getConnectionState().linkOpen).toBe(true);
        expect(useConnectionStore().connectionValid).toBe(true);
        expect(infoDialogCount()).toBe(0);
    });

    // A save-then-navigate records a tab. A user connect to the rebooted device keeps it.
    it("keeps the tab a save was reopening when the user connects to the rebooting device", () => {
        const navigationStore = useNavigationStore();
        useDevicesStore().selected = { type: "tcp", id: "tcp://betaflight.local:5761" };
        useDevicesStore().autoConnect = true;
        establishConnection();
        navigationStore.tabAfterReconnect = { tab: "ports", mode: "connected" };
        const reboot = prepareRebootReconnect();
        serialHandlers.disconnect({ detail: true });
        reboot.schedule();

        connectDisconnect();
        expect(getConnectionState().isRebootWindowOpen).toBe(false);
        expect(navigationStore.tabAfterReconnect).toEqual({ tab: "ports", mode: "connected" });
    });

    it("drops the tab a save was reopening when the user connects to another device", () => {
        const navigationStore = useNavigationStore();
        useDevicesStore().selected = { type: "tcp", id: "tcp://betaflight.local:5761" };
        useDevicesStore().autoConnect = true;
        establishConnection();
        navigationStore.tabAfterReconnect = { tab: "ports", mode: "connected" };
        const reboot = prepareRebootReconnect();
        serialHandlers.disconnect({ detail: true });
        reboot.schedule();

        useDevicesStore().selected = { type: "tcp", id: "tcp://other.local:5761" };
        connectDisconnect();
        expect(navigationStore.tabAfterReconnect).toBeNull();
    });

    // The reboot window is closed, so only the failed connect can drop the tab.
    it("drops the tab a save was reopening when the user connect to the rebooting device fails", () => {
        const navigationStore = useNavigationStore();
        useDevicesStore().selected = { type: "tcp", id: "tcp://betaflight.local:5761" };
        useDevicesStore().autoConnect = true;
        establishConnection();
        navigationStore.tabAfterReconnect = { tab: "ports", mode: "connected" };
        const reboot = prepareRebootReconnect();
        serialHandlers.disconnect({ detail: true });
        reboot.schedule();

        connectDisconnect();
        serialHandlers.connect({ detail: false });
        expect(navigationStore.tabAfterReconnect).toBeNull();
    });

    // A device event can select another recognised device during the window.
    it("reconnects to the recorded device, not to another device that the selection moved to", () => {
        useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
        useDevicesStore().autoConnect = true;
        establishConnection();
        reinitializeConnection();
        serialHandlers.disconnect({ detail: true });
        serial.connect.mockClear();

        useDevicesStore().selected = { type: "serial", id: "/dev/ttyUSB1" }; // a CP210x bridge
        vi.advanceTimersByTime(1500 + 1000);

        expect(serial.connect).toHaveBeenCalledTimes(1);
        expect(serial.connect).toHaveBeenLastCalledWith(
            { type: "serial", id: "/dev/ttyACM0" },
            expect.anything(),
            undefined,
        );
        expect(useDevicesStore().selected).toEqual({ type: "serial", id: "/dev/ttyACM0" });
    });

    it("reconnects to the recorded device when it comes back on a new path", () => {
        useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
        useDevicesStore().autoConnect = true;
        establishConnection();
        reinitializeConnection();
        serialHandlers.disconnect({ detail: true });
        serial.connect.mockClear();
        vi.mocked(Discovery.findDescribedDevice).mockReturnValue({ type: "serial", id: "/dev/ttyACM1" });
        useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_2" };

        vi.advanceTimersByTime(1500 + 1000);
        vi.mocked(Discovery.findDescribedDevice).mockReturnValue(undefined);

        expect(serial.connect).toHaveBeenLastCalledWith(
            { type: "serial", id: "/dev/ttyACM1" },
            expect.anything(),
            undefined,
        );
        expect(useDevicesStore().selected).toEqual({ type: "serial", id: "/dev/ttyACM1" });
    });

    it("treats a BLE link as driven when the selection is gone before the flush timer fires", () => {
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
    });

    it("ends the window of a BLE reboot with Auto-Connect off when the selection changed to a serial port", () => {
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
    });

    it("drops a USB-UART bridge link at the flush when the device is no longer listed", () => {
        const connectionStore = useConnectionStore();
        vi.mocked(Discovery.describeDevice).mockImplementation((address) => ({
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
        vi.mocked(Discovery.describeDevice).mockReturnValue(null);
        vi.advanceTimersByTime(1500);

        expect(serial.disconnect).toHaveBeenCalledTimes(1);
    });
});

// A retry of the reboot reconnect loop opens the link, and the FC rejects the handshake (an API
// version that cannot be parsed, from a board that is still booting). The loop owns the retry.
describe("connection_session rejected handshake inside the reboot loop", () => {
    useRebootTimers();

    function rejectApiVersion() {
        useFlightControllerStore().config.apiVersion = "0.0.0";
        const call = vi
            .mocked(MSP.send_message)
            .mock.calls.filter((c) => c[0] === MSPCodes.MSP_API_VERSION)
            .at(-1);
        expect(call).toBeDefined();
        (call![3] as () => void)();
    }

    it("keeps the reconnect phase and the lease, and opens again only on the next tick", () => {
        useDevicesStore().autoConnect = true;
        establishConnection();
        const session = getConnectionManager().session;

        reinitializeConnection();
        serialHandlers.disconnect({ detail: true }); // the FC re-enumerates
        serial.connect.mockClear();
        serial.disconnect.mockClear();
        vi.mocked(dialogStore.open).mockClear();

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
    });

    it("keeps the reconnect phase when the retry's open fails, and retries on the next tick", () => {
        useDevicesStore().autoConnect = true;
        establishConnection();

        reinitializeConnection();
        serialHandlers.disconnect({ detail: true }); // the FC re-enumerates
        serial.connect.mockClear();
        vi.mocked(dialogStore.open).mockClear();

        vi.advanceTimersByTime(1500 + 1000); // the flush, then the first retry tick
        expect(serial.connect).toHaveBeenCalledTimes(1);
        serialHandlers.connect({ detail: false }); // the port is not back yet

        expect(getConnectionState().isReconnecting).toBe(true);
        expect(infoDialogCount()).toBe(0);

        vi.advanceTimersByTime(1000);
        expect(serial.connect).toHaveBeenCalledTimes(2);
    });

    it("reports a failed user connect when the loop does not retry (Auto-Connect off)", () => {
        useDevicesStore().autoConnect = false;
        establishConnection();

        reinitializeConnection();
        serialHandlers.disconnect({ detail: true }); // the FC re-enumerates
        vi.mocked(dialogStore.open).mockClear();

        connectDisconnect(); // the user presses Connect inside the reboot window
        serialHandlers.connect({ detail: false });

        expect(getConnectionState().isReconnecting).toBe(false);
        expect(infoDialogCount()).toBe(1);
    });

    it("reports a stalled user handshake when the loop does not retry (Auto-Connect off)", () => {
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
    });

    it("keeps a BLE link that was kept through the reboot, as for a stalled handshake", () => {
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
    });
});

describe("connection_session reinitializeConnection — serial/USB reboot path", () => {
    useRebootTimers();

    it("sends MSP_REBOOT, forces connectionValid false, and leaves a live serial link alone", () => {
        const connectionStore = useConnectionStore();
        useDevicesStore().autoConnect = true;
        connectionStore.connectionValid = true;
        establishConnection();
        serial.disconnect.mockClear();

        reinitializeConnection();

        expect(MSP.send_message).toHaveBeenCalledWith(MSPCodes.MSP_REBOOT, false, false);
        expect(connectionStore.connectionValid).toBe(false);

        // A serial link still open after the flush: the FC did not reboot, or the OS has not
        // noticed yet. The transport owns that link.
        vi.advanceTimersByTime(1500);
        expect(serial.disconnect).not.toHaveBeenCalled();
    });

    describe("port behind a USB-UART bridge", () => {
        // The bridge's USB side does not restart with the FC, so no disconnect event arrives.
        const describeAs = (vendorId: number, productId: number) =>
            vi.mocked(Discovery.describeDevice).mockImplementation((address) => ({
                path: (address as { id: string }).id,
                vendorId,
                productId,
            }));

        afterEach(() => {
            vi.mocked(Discovery.describeDevice).mockImplementation((address) => ({
                path: (address as { id: string }).id,
                vendorId: 1155,
                productId: 22336,
            }));
            vi.mocked(Discovery.findDescribedDevice).mockReturnValue(undefined);
        });

        it("drops the surviving link at the flush delay and reopens it from the cycle", () => {
            describeAs(0x10c4, 0xea60); // CP210x
            useDevicesStore().autoConnect = true;
            establishConnection();
            serial.disconnect.mockClear();
            serial.connect.mockClear();

            reinitializeConnection();
            vi.advanceTimersByTime(1500);
            expect(serial.disconnect).toHaveBeenCalledTimes(1);
            expect(getConnectionState().isRebootWindowOpen).toBe(true);

            vi.advanceTimersByTime(1000);
            expect(serial.connect).toHaveBeenCalledTimes(1);
            expect(vi.mocked(serial.connect).mock.calls[0][0]).toEqual({ type: "serial", id: "/dev/ttyACM0" });
        });

        it.each([
            ["a vendor-wide bridge by vendor id alone (FTDI)", 0x0403, 0xbeef, 1],
            ["no unlisted product of a product-scoped vendor (Microchip native CDC)", 0x04d8, 0x000a, 0],
        ])("matches %s", (_name, vendorId, productId, drops) => {
            describeAs(vendorId, productId);
            useDevicesStore().autoConnect = true;
            establishConnection();
            serial.disconnect.mockClear();

            reinitializeConnection();
            vi.advanceTimersByTime(1500);
            expect(serial.disconnect).toHaveBeenCalledTimes(drops);
        });

        // The port never left the list, so the window ends right after the drop.
        it("with Auto-Connect off, drops the link and ends the window without reconnecting", () => {
            describeAs(0x0403, 0x6001); // FT232R
            vi.mocked(Discovery.findDescribedDevice).mockReturnValue({ type: "serial", id: "/dev/ttyACM0" });
            useDevicesStore().autoConnect = false;
            establishConnection();
            serial.disconnect.mockClear();
            serial.connect.mockClear();

            reinitializeConnection();
            vi.advanceTimersByTime(1500);
            expect(serial.disconnect).toHaveBeenCalledTimes(1);

            vi.advanceTimersByTime(1000);
            expect(getConnectionState().isRebootWindowOpen).toBe(false);
            expect(serial.connect).not.toHaveBeenCalled();
        });
    });

    it("a user disconnect during the reboot cancels the cycle and closes the window", () => {
        const connectionStore = useConnectionStore();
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
    });

    // Auto-Connect off: nothing reconnects, so the wait ends when the device is back.
    it("with Auto-Connect off, ends the window when OUR device is back — not any port", () => {
        const connectionStore = useConnectionStore();
        try {
            useDevicesStore().selected = { type: "serial", id: "/dev/ttyACM0" };
            useDevicesStore().autoConnect = false;
            useDevicesStore().setDevices("serial", [{ path: "/dev/ttyUSB1", displayName: "other" }]); // other serial ports are present throughout
            vi.mocked(Discovery.isListedDevice).mockReturnValue(true); // and one shares our path shape
            vi.mocked(Discovery.findDescribedDevice).mockReturnValue(undefined); // but ours is away
            connectionStore.connectionValid = true;
            establishConnection();

            reinitializeConnection();
            serialHandlers.disconnect({ detail: true });
            serial.connect.mockClear(); // establishConnection's own open

            vi.advanceTimersByTime(1500 + 3000); // flush plus several ticks
            expect(getConnectionState().isRebootWindowOpen).toBe(true); // ours is gone: keep waiting

            vi.mocked(Discovery.findDescribedDevice).mockReturnValue({ type: "serial", id: "serial_9" }); // back, new id
            vi.advanceTimersByTime(1000);
            expect(getConnectionState().isRebootWindowOpen).toBe(false);
            expect(serial.connect).not.toHaveBeenCalled(); // nothing auto-reconnects
        } finally {
            vi.mocked(Discovery.isListedDevice).mockReturnValue(false);
            vi.mocked(Discovery.findDescribedDevice).mockReturnValue(undefined);
        }
    });
});

// One owner at a time: a reboot reconnect runs under the session lease.
describe("connection_session link ownership", () => {
    useRebootTimers();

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

    it("force-closes the transport at a page unload, also while the flasher holds the link", () => {
        withSeparateLink((link) => {
            initializeConnectionSession();
            getConnectionManager().acquireOperation("firmware_flasher", { flash: true });
            expect(getConnectionState().state).toBe(State.FLASHING);
            serial.forceClose.mockClear();

            window.dispatchEvent(new Event("pagehide"));

            expect(link.forceClose).toHaveBeenCalled();
            expect(serial.forceClose).not.toHaveBeenCalled();
        });
    });

    it("does not connect while the flash lease is held", () => {
        getConnectionManager().acquireOperation("firmware_flasher", { flash: true });
        serial.connect.mockClear();

        connectDisconnect();

        expect(serial.connect).not.toHaveBeenCalled();
        expect(getConnectionManager().session).toBeNull();
    });

    it("keeps the session lease through a reboot, so that no probe and no auto-connect can take the link", () => {
        const connectionStore = useConnectionStore();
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
    });

    it("cancels a retry that opens when the window ends, and ends the session lease", () => {
        const connectionStore = useConnectionStore();
        useDevicesStore().autoConnect = true;
        connectionStore.connectionValid = true;
        establishConnection();

        reinitializeConnection();
        serialHandlers.disconnect({ detail: true });
        serial.cancelPendingOpen.mockClear();
        vi.advanceTimersByTime(60000); // past the window, with a retry that does not open

        expect(connectionStore.connectingTo).toBeNull();
        expect(serial.cancelPendingOpen).toHaveBeenCalled();
        expect(getConnectionState().isRebootWindowOpen).toBe(false);
        expect(getConnectionManager().held.value).toBe(false);
    });

    it("keeps the session lease after a user disconnect until the teardown starts the close", () => {
        establishConnection();
        const session = getConnectionManager().session;
        let heldAtClose: boolean | undefined;
        serial.disconnect.mockImplementationOnce(async () => {
            heldAtClose = getConnectionManager().held.value;
            return true;
        });

        disconnect();
        expect(getConnectionManager().session).toBe(session); // the teardown has not started
        expect(serial.disconnect).not.toHaveBeenCalled();

        mspHelperInstance.enableArming.mock.calls.at(-1)?.[0]?.(); // the teardown starts the close
        expect(serial.disconnect).toHaveBeenCalledTimes(1);
        expect(heldAtClose).toBe(true);
        expect(getConnectionManager().held.value).toBe(false);
    });
});

// `bl` or `msc` reboots the FC into a mode with no MSP. No reconnect can succeed.
describe("connection_session reboot into a mode with no MSP", () => {
    useRebootTimers();

    it("closes the link as an intentional disconnect, with no reboot window and no failure notice", () => {
        useDevicesStore().autoConnect = true;
        establishConnection();
        serial.disconnect.mockClear();
        serial.connect.mockClear();
        mspHelperInstance.enableArming.mockClear();
        vi.mocked(dialogStore.open).mockClear();

        endSessionForModeReboot();

        expect(serial.disconnect).toHaveBeenCalledTimes(1);
        expect(mspHelperInstance.enableArming).not.toHaveBeenCalled();
        expect(getConnectionState().linkOpen).toBe(false);
        expect(getConnectionState().isRebootWindowOpen).toBe(false);
        serialHandlers.disconnect({ detail: true });

        vi.advanceTimersByTime(30000);
        expect(serial.connect).not.toHaveBeenCalled();
        expect(dialogStore.open).not.toHaveBeenCalled();
        expect(getConnectionState().state).toBe(State.IDLE);
    });
});

// A power cycle ends that mode and resets the BLE module. The listed BLE device does not connect again.
describe("connection_session reboot into a mode with no MSP — the BLE device", () => {
    useRebootTimers();

    it("forgets a BLE device after the close of its link starts", () => {
        useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
        establishConnection();
        serial.disconnect.mockClear();

        endSessionForModeReboot();

        expect(serial.forgetDevice).toHaveBeenCalledTimes(1);
        expect(serial.forgetDevice).toHaveBeenCalledWith({ type: "bluetooth", id: "bluetooth_1" });
        expect(serial.disconnect.mock.invocationCallOrder[0]).toBeLessThan(
            serial.forgetDevice.mock.invocationCallOrder[0],
        );
    });

    it("keeps a serial device", () => {
        establishConnection();

        endSessionForModeReboot();

        expect(serial.forgetDevice).not.toHaveBeenCalled();
    });

    it("keeps a BLE device after a save reboot", () => {
        useDevicesStore().selected = { type: "bluetooth", id: "bluetooth_1" };
        useDevicesStore().autoConnect = false;
        establishConnection();

        reinitializeConnection();
        vi.advanceTimersByTime(30000);

        expect(serial.disconnect).toHaveBeenCalled();
        expect(serial.forgetDevice).not.toHaveBeenCalled();
    });
});

describe("connection_session reinitializeConnection — virtualMode reboot path", () => {
    useRebootTimers();

    it.each([
        [true, 1],
        [false, 0],
    ])(
        "toggles the link without MSP_REBOOT, and with auto-connect %s reconnects %i time(s)",
        (autoConnect, connects) => {
            useDevicesStore().autoConnect = autoConnect;
            establishVirtualConnection();
            vi.mocked(MSP.send_message).mockClear();
            mspHelperInstance.enableArming.mockClear();

            reinitializeConnection();

            expect(MSP.send_message).not.toHaveBeenCalledWith(MSPCodes.MSP_REBOOT, false, false);
            expect(mspHelperInstance.enableArming).toHaveBeenCalledTimes(1);
            mspHelperInstance.enableArming.mock.calls.at(-1)?.[0]?.();
            expect(serial.disconnect).toHaveBeenCalledTimes(1);

            // One reconnect 500 ms later, not a retry loop.
            serial.connect.mockClear();
            vi.advanceTimersByTime(20000);
            expect(serial.connect).toHaveBeenCalledTimes(connects);
        },
    );
});

describe("connection_session MSP unresponsive-FC teardown", () => {
    beforeEach(() => {
        resetMocks();
    });

    afterEach(() => {
        MSP.last_received_timestamp = null;
    });

    it("drops the link and shows a dialog when the FC has gone fully silent", () => {
        establishConnection();
        getConnectionState().setLinkOpen(true);
        useConnectionStore().connectionValid = true;
        serial.disconnect.mockClear();
        dialogStore.open("MotorOutputReorderingDialog");
        vi.mocked(dialogStore.open).mockClear();

        // No inbound bytes for longer than DEAD_LINK_TIMEOUT (5 s).
        MSP.last_received_timestamp = performance.now() - 10_000;

        MSP.onTimeout!(MSPCodes.MSP_ANALOG);

        // No MSP round-trip to the dead FC.
        expect(serial.disconnect).toHaveBeenCalledTimes(1);

        // The intentional close does not close the notice.
        serialHandlers.disconnect({ detail: true });
        expect(openTypes()).toEqual(["InformationDialog"]);
        expect(dialogStore.open).toHaveBeenCalledWith(
            "InformationDialog",
            expect.objectContaining({ title: "connectionLostTitle", text: "connectionLostUnresponsive" }),
            expect.anything(),
        );
    });

    it("keeps the link up when the FC is still sending data (slow, not dead)", () => {
        establishConnection();
        getConnectionState().setLinkOpen(true);
        serial.disconnect.mockClear();

        MSP.last_received_timestamp = performance.now();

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

describe("connection_session repeated user disconnect", () => {
    useRebootTimers();

    it("arms one fallback close, which does not close the next link", () => {
        establishConnection();
        mspHelperInstance.enableArming.mockClear();
        serial.disconnect.mockClear();

        disconnect();
        vi.advanceTimersByTime(1000);
        disconnect(); // a second click before the reply
        expect(mspHelperInstance.enableArming).toHaveBeenCalledTimes(2);
        const firstClickDone = mspHelperInstance.enableArming.mock.calls[0][0] as () => void;

        // The timer of the first click is gone.
        vi.advanceTimersByTime(2000);
        expect(serial.disconnect).not.toHaveBeenCalled();

        vi.advanceTimersByTime(1000);
        expect(serial.disconnect).toHaveBeenCalledTimes(1);
        expect(MSP.callbacks_cleanup).toHaveBeenCalledTimes(1);
        serialHandlers.disconnect({ detail: true });

        // The user connects again.
        serial.connect.mockClear();
        establishConnection();
        serial.disconnect.mockClear();
        vi.mocked(MSP.callbacks_cleanup).mockClear();

        firstClickDone(); // a stale callback of the old link
        vi.advanceTimersByTime(10000);

        expect(serial.disconnect).not.toHaveBeenCalled();
        expect(MSP.callbacks_cleanup).not.toHaveBeenCalled();
        expect(getConnectionState().linkOpen).toBe(true);
    });

    it("closes once when the reply runs the callbacks of both clicks", () => {
        establishConnection();
        mspHelperInstance.enableArming.mockClear();
        serial.disconnect.mockClear();

        disconnect();
        disconnect();
        // One reply settles both requests, the newest first.
        const [first, second] = mspHelperInstance.enableArming.mock.calls.map((c) => c[0] as () => void);
        second();
        first();

        expect(serial.disconnect).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(10000);
        expect(serial.disconnect).toHaveBeenCalledTimes(1);
    });
});

describe("connection_session aborted handshake", () => {
    useRebootTimers();

    // Requests wait until the test answers them. The queue cleanup cancels them, as in MSP.
    let pending: Array<(error: Error) => void>;

    beforeEach(() => {
        pending = [];
        vi.mocked(MSP.promise).mockImplementation(() => {
            if (!serial.connected) {
                return Promise.reject(new MspCancelledError("closed", undefined, "disconnected"));
            }
            return new Promise((_resolve, reject) => pending.push(reject));
        });
        vi.mocked(MSP.disconnect_cleanup).mockImplementation(() => {
            for (const reject of pending.splice(0)) {
                reject(new MspCancelledError("closed", undefined, "disconnected"));
            }
        });
    });

    afterEach(() => {
        vi.mocked(MSP.promise).mockImplementation(() => Promise.resolve({ unsupported: 0 } as MspResponse));
        vi.mocked(MSP.disconnect_cleanup).mockImplementation(() => {});
        vi.mocked(BuildApi).mockReset();
        vi.mocked(ispConnected).mockReturnValue(false);
        serial.connect.mockReset();
    });

    it("stops the handshake chain when the reboot window ends the retry that waits for a reply", async () => {
        useDevicesStore().autoConnect = true;
        useNavigationStore().activeTab = "presets";
        establishConnection();
        reinitializeConnection();
        serialHandlers.disconnect({ detail: true });
        serial.connect.mockImplementation(() => {
            setTimeout(() => {
                serial.connected = true;
                serialHandlers.connect?.({ detail: true });
            }, 0);
        });
        vi.advanceTimersByTime(5000);
        expect(getConnectionState().state).toBe(State.HANDSHAKING);

        replyHandshakeToBoardInfo("1.46.0");
        expect(MSP.promise).toHaveBeenLastCalledWith(MSPCodes.MSP_STATUS);
        expect(pending).toHaveLength(1);
        vi.mocked(MSP.disconnect_cleanup).mockClear();

        await vi.advanceTimersByTimeAsync(6000);

        // The abort cancelled the request at once, and the chain sent no next request.
        expect(getConnectionState().isRebootWindowOpen).toBe(false);
        expect(MSP.disconnect_cleanup).toHaveBeenCalled();
        expect(pending).toHaveLength(0);
        expect(MSP.promise).not.toHaveBeenCalledWith(MSPCodes.MSP_UID);
        expect(mspHelperInstance.disableArming).not.toHaveBeenCalled();
        expect(useConnectionStore().connectionValid).toBe(false);
        expect(getConnectionState().state).not.toBe(State.CONNECTED);
        expect(selectDefaultTabWhenConnected).not.toHaveBeenCalled();
    });

    it("does not finish the open when the build options arrive after the teardown", async () => {
        let resolveOptions: (value: unknown) => void = () => {};
        vi.mocked(BuildApi).mockImplementation(function () {
            return { requestBuildOptions: () => new Promise((resolve) => (resolveOptions = resolve)) };
        } as unknown as () => BuildApi);
        vi.mocked(ispConnected).mockReturnValue(true);
        // Each request gets its reply at once.
        vi.mocked(MSP.promise).mockImplementation(() =>
            serial.connected
                ? Promise.resolve(undefined)
                : Promise.reject(new MspCancelledError("closed", undefined, "disconnected")),
        );

        serial.connected = true;
        establishConnection();
        getConnectionState().setPhase(State.HANDSHAKING);
        const fcStore = useFlightControllerStore();
        fcStore.config.deviceIdentifier = "0123";
        fcStore.config.buildKey = "0123456789abcdef0123456789abcdef";
        replyHandshakeToBoardInfo("1.45.0");
        await vi.advanceTimersByTimeAsync(0);
        expect(MSP.promise).toHaveBeenLastCalledWith(MSPCodes.MSP2_GET_TEXT, expect.anything());

        // The user disconnects during the fetch. The FC does not answer the arming release.
        disconnect();
        vi.advanceTimersByTime(MSP.TIMEOUT * MSP.MAX_RETRIES);
        expect(getConnectionState().linkOpen).toBe(false);
        serial.connected = false;
        mspHelperInstance.disableArming.mockClear();

        resolveOptions({ request: { options: ["USE_GPS"] } });
        await vi.advanceTimersByTimeAsync(0);

        expect(loadedEvents()).toBe(0);
        expect(mspHelperInstance.disableArming).not.toHaveBeenCalled();
        expect(useConnectionStore().connectionValid).toBe(false);
        expect(selectDefaultTabWhenConnected).not.toHaveBeenCalled();
    });

    // The stall drop closes the link during the fetch, and the next retry opens a new link.
    it("stops the stale handshake when a new link opens during the build options fetch", async () => {
        let resolveOptions: (value: unknown) => void = () => {};
        vi.mocked(BuildApi).mockImplementation(function () {
            return { requestBuildOptions: () => new Promise((resolve) => (resolveOptions = resolve)) };
        } as unknown as () => BuildApi);
        vi.mocked(ispConnected).mockReturnValue(true);
        vi.mocked(MSP.promise).mockImplementation(() =>
            serial.connected
                ? Promise.resolve(undefined)
                : Promise.reject(new MspCancelledError("closed", undefined, "disconnected")),
        );

        serial.connected = true;
        establishConnection();
        getConnectionState().setPhase(State.HANDSHAKING);
        const fcStore = useFlightControllerStore();
        fcStore.config.deviceIdentifier = "0123";
        fcStore.config.buildKey = "0123456789abcdef0123456789abcdef";
        replyHandshakeToBoardInfo("1.45.0");
        await vi.advanceTimersByTimeAsync(0);

        serialHandlers.disconnect({ detail: true });
        expect(getConnectionState().linkOpen).toBe(false);
        serial.connect.mockClear();
        establishConnection();
        expect(getConnectionState().linkOpen).toBe(true);
        const requests = vi.mocked(MSP.promise).mock.calls.length;
        mspHelperInstance.disableArming.mockClear();

        resolveOptions({ request: { options: ["USE_GPS"] } });
        await vi.advanceTimersByTimeAsync(0);

        // The old chain writes nothing and sends nothing on the new link.
        expect(fcStore.config.buildOptions).not.toContain("USE_GPS");
        expect(MSP.promise).toHaveBeenCalledTimes(requests);
        expect(mspHelperInstance.disableArming).not.toHaveBeenCalled();
    });
});
