import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { effectScope, type Ref } from "vue";

// ---------------------------------------------------------------------------
// The connect dropdown is where a saved address turns into an actual connection:
// the menu item has to route through the "manual" pseudo-device with portOverride
// set, or the attempt goes to whatever was selected before. That portOverride is
// then what the connection session opens — see connection_session.test.ts.
// ---------------------------------------------------------------------------

const { DeviceHandler, connectDisconnect, expertMode, networkOnly } = vi.hoisted(() => ({
    DeviceHandler: {
        selectActivePort: vi.fn(),
        requestDevicePermission: vi.fn(),
    },
    connectDisconnect: vi.fn(),
    expertMode: { enabled: true },
    networkOnly: { enabled: false },
}));

vi.mock("../../src/js/device_handler", () => ({ __esModule: true, default: DeviceHandler }));
vi.mock("../../src/js/platform", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/js/platform")>()),
    getPlatformOptions: () => ({ serial: false, bluetooth: false, usb: false, tcp: false }),
}));
vi.mock("../../src/js/connection_session", () => ({ __esModule: true, connectDisconnect, disconnect: vi.fn() }));
vi.mock("../../src/js/localization", () => ({ __esModule: true, i18n: { getMessage: (key: string) => key } }));
vi.mock("../../src/js/utils/isExpertModeEnabled", () => ({
    __esModule: true,
    isExpertModeEnabled: () => expertMode.enabled,
}));
vi.mock("../../src/js/utils/checkCompatibility", () => ({
    __esModule: true,
    isNetworkOnlyBrowser: () => networkOnly.enabled,
}));
// The web shell's TCP slot is a WebSocket, so raw tcp:// targets cannot be opened.
vi.mock("../../src/js/serial", () => ({
    __esModule: true,
    serial: {
        canOpen: (target: string) => !target.toLowerCase().startsWith("tcp://"),
        capabilitiesOf: () => ({ rawTcp: false }),
    },
}));
vi.mock("../../src/stores/connection", () => ({
    __esModule: true,
    useConnectionStore: () => ({ connectionValid: false, connectingTo: false, virtualMode: false, connectedTo: false }),
}));

import ConnectButton from "../../src/components/device-picker/ConnectButton.vue";
import { useConnectionBookmarksStore } from "../../src/stores/connectionBookmarks";
import { get as getConfig } from "../../src/js/ConfigStorage";
import { useDevicesStore } from "../../src/stores/devices";

/** What ConnectButton's setup() returns, as these tests use it. */
interface ConnectButtonApi {
    mainLabel: Ref<string>;
    dialogOpen: Ref<boolean>;
    dialogMode: Ref<string>;
    menuItems: Ref<Array<{ label?: string; onSelect?: () => void }>>;
    onConnectClick: () => Promise<void>;
}

// setup() is typed for the component runtime; the tests call it directly with an emit only.
const setup = ConnectButton.setup as unknown as (props: object, ctx: { emit: () => void }) => ConnectButtonApi;
const mountLogic = (): ConnectButtonApi => effectScope().run(() => setup({}, { emit: vi.fn() }))!;
const item = (api: ConnectButtonApi, label: string) => api.menuItems.value.find((entry) => entry.label === label);

beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    connectDisconnect.mockClear();
    expertMode.enabled = true;
    networkOnly.enabled = false;
    DeviceHandler.selectActivePort.mockReset();
    DeviceHandler.requestDevicePermission.mockReset();
    // The device store's real manual-mode gate: the network-only browser, or the development
    // option behind expert mode.
    useDevicesStore().$patch({ showManualMode: true, selected: null, portOverride: "" });
});

describe("connecting to a bookmark from the dropdown", () => {
    it("points the manual target at the saved address, remembers it, and connects", () => {
        useConnectionBookmarksStore().save("ws://192.168.4.1:6761", "Wi-Fi quad");

        const api = mountLogic();
        item(api, "Wi-Fi quad")?.onSelect?.();

        expect(useDevicesStore().selected).toEqual({ type: "manual" });
        expect(useDevicesStore().portOverride).toBe("ws://192.168.4.1:6761");
        // Persisted, so a restart still has the address to connect to.
        expect(getConfig("portOverride").portOverride).toBe("ws://192.168.4.1:6761");
        expect(connectDisconnect).toHaveBeenCalledTimes(1);
        expect(api.mainLabel.value).toBe("Wi-Fi quad");
    });

    it("offers the seeded SITL target too", () => {
        const api = mountLogic();

        item(api, "Betaflight SITL")?.onSelect?.();

        expect(useDevicesStore().portOverride).toBe("ws://127.0.0.1:6761");
        expect(connectDisconnect).toHaveBeenCalledTimes(1);
    });

    it("keeps bookmarks out of the menu when manual mode is not available", () => {
        useConnectionBookmarksStore().save("tcp://192.168.4.1:5761", "Wi-Fi quad");

        expertMode.enabled = false;
        expect(item(mountLogic(), "Wi-Fi quad")).toBeUndefined();

        expertMode.enabled = true;
        useDevicesStore().showManualMode = false;
        expect(item(mountLogic(), "Wi-Fi quad")).toBeUndefined();
    });

    // Safari and Firefox have no serial, Bluetooth or USB, so the network target is all
    // they have — expert mode must not be what stands between them and connecting.
    it("offers bookmarks without expert mode on a network-only browser", () => {
        useConnectionBookmarksStore().save("ws://192.168.4.1:6761", "Wi-Fi quad");

        expertMode.enabled = false;
        networkOnly.enabled = true;

        expect(item(mountLogic(), "Wi-Fi quad")).toBeDefined();
    });

    // A development-option reset calls setShowManualMode(false). On a network-only browser
    // that would otherwise leave no way to connect at all.
    it("keeps the network entry when the manual development option is off", () => {
        useConnectionBookmarksStore().save("ws://192.168.4.1:6761", "Wi-Fi quad");

        expertMode.enabled = false;
        networkOnly.enabled = true;
        useDevicesStore().showManualMode = false;

        expect(item(mountLogic(), "Wi-Fi quad")).toBeDefined();
    });

    // The web shell routes tcp:// to a WebSocket, which rejects the scheme, so a saved raw
    // TCP target could only ever fail from a browser.
    it("hides targets this platform cannot open", () => {
        useConnectionBookmarksStore().save("tcp://192.168.4.1:5761", "Raw TCP quad");
        useConnectionBookmarksStore().save("ws://192.168.4.1:6761", "Wi-Fi quad");

        networkOnly.enabled = true;
        const api = mountLogic();

        expect(item(api, "Raw TCP quad")).toBeUndefined();
        expect(item(api, "Wi-Fi quad")).toBeDefined();
    });

    // Asking for serial permission is pointless where there is no Web Serial; the connect
    // button has to land the user on the network target dialog instead.
    it("opens the manual dialog instead of asking for serial permission", async () => {
        networkOnly.enabled = true;
        expertMode.enabled = false;
        useDevicesStore().select(null);

        const api = mountLogic();
        await api.onConnectClick();

        expect(api.dialogOpen.value).toBe(true);
        expect(api.dialogMode.value).toBe("manual");
        expect(DeviceHandler.requestDevicePermission).not.toHaveBeenCalled();
        expect(connectDisconnect).not.toHaveBeenCalled();
    });
});
