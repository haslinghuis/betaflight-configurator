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
import { computed, nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";

const { serial, dfuProtocol, isExpertModeEnabled, isAndroid } = vi.hoisted(() => {
    return {
        serial: {
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            getDevices: vi.fn(async (): Promise<Array<{ path: string; displayName: string }>> => []),
            requestPermissionDevice: vi.fn(),
        },
        dfuProtocol: {
            getDevices: vi.fn(async () => []),
            requestPermission: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        },
        isExpertModeEnabled: vi.fn(() => true),
        isAndroid: vi.fn(() => false),
    };
});

vi.mock("../../src/js/serial", () => ({
    __esModule: true,
    serial,
}));

// The platform registry has its own tests (platform.test.ts). Here it offers every device type.
vi.mock("../../src/js/platform", () => ({
    __esModule: true,
    getDfuProtocol: () => dfuProtocol,
    getPlatformOptions: () => ({ serial: true, bluetooth: true, usb: true, tcp: true }),
}));

vi.mock("../../src/js/utils/isExpertModeEnabled", () => ({
    __esModule: true,
    isExpertModeEnabled,
}));

vi.mock("../../src/components/eventBus", () => ({
    __esModule: true,
    EventBus: { $on: vi.fn(), $emit: vi.fn() },
}));

vi.mock("../../src/js/ConfigStorage", () => ({
    __esModule: true,
    get: (key: string, fallback: unknown) => ({ [key]: fallback }),
    set: vi.fn(),
}));

vi.mock("../../src/js/utils/checkCompatibility", () => ({
    __esModule: true,
    checkCompatibility: vi.fn(),
    isAndroid,
    isNetworkOnlyBrowser: () => false,
}));

import Discovery from "../../src/js/discovery";
import { EventBus } from "../../src/components/eventBus";
import { useConnectionStore } from "../../src/stores/connection";
import { useDevicesStore } from "../../src/stores/devices";
import type { DeviceAddress, ListedAddress, ListedType } from "../../src/js/device_address";

const devices = () => useDevicesStore();
/** A listed-device address. */
const at = (type: ListedType, id: string): ListedAddress => ({ type, id }) as ListedAddress;
/** The address of a device entry in a list. */
const listed = (type: ListedType, device: { path: string }): ListedAddress => at(type, device.path);
import { getConnectionManager, getConnectionState } from "../../src/stores/connectionInstances";
import { registerLeaseLink, type LeaseLink } from "../../src/js/connection_manager";

// Selects the device, then starts the reconnect window.
function pinReconnectTarget(address: DeviceAddress) {
    devices().selected = address;
    getConnectionState().requestReboot();
}

function resetPortHandler() {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    isExpertModeEnabled.mockReturnValue(true);
    isAndroid.mockReturnValue(false);
    devices().lists.serial = [];
    devices().lists.usb = [];
    devices().lists.bluetooth = [];
    devices().lists.tcp = [];
    devices().showVirtualMode = false;
    devices().showManualMode = false;
    devices().selected = null;
}

interface FallbackCase {
    reboot?: ListedAddress;
    virtual?: boolean;
    manual?: boolean;
    expert?: boolean;
    android?: boolean;
    serial?: { path: string; displayName: string }[];
}

describe("Discovery.selectActivePort — virtual and manual fallbacks", () => {
    beforeEach(() => {
        resetPortHandler();
    });

    const ANDROID_PORT = { path: "capacitor-1155:22336:2002", displayName: "Betaflight STM32" };

    it.each([
        // The rebooting device is away for a short time only. Keep the selection.
        ["does NOT select 'virtual' during a reboot", { reboot: at("serial", "/dev/ttyACM0"), virtual: true }],
        ["does NOT select 'manual' during a reboot", { reboot: at("bluetooth", "bluetooth-0011"), manual: true }],
        ["falls back to 'virtual' when no reboot runs", { virtual: true }, { type: "virtual" }],
        ["does NOT select 'virtual' when expert mode is off", { virtual: true, expert: false }, null],
        // On Android, Connect asks for USB permission only while nothing is selected.
        ["leaves 'noselection' on Android", { virtual: true, manual: true, android: true }, null],
        [
            "selects a permitted serial port on Android",
            { virtual: true, android: true, serial: [ANDROID_PORT] },
            at("serial", ANDROID_PORT.path),
        ],
    ] as [string, FallbackCase, DeviceAddress?][])("%s", (_name, setup, expected = setup.reboot) => {
        isExpertModeEnabled.mockReturnValue(setup.expert ?? true);
        isAndroid.mockReturnValue(setup.android ?? false);
        devices().showVirtualMode = setup.virtual ?? false;
        devices().showManualMode = setup.manual ?? false;
        devices().lists.serial = setup.serial ?? [];
        if (setup.reboot) {
            pinReconnectTarget(setup.reboot);
        }

        expect(Discovery.selectActivePort()).toEqual(expected);
        expect(devices().selected).toEqual(expected);
    });
});

// The device filter does not recognise these port names, so only the connected-device lookup returns them.
describe("Discovery.selectActivePort — connected device", () => {
    const OTHER = { path: "/dev/ttyACM0", displayName: "other" };
    const DFU = { path: "usb_316B387E3331", displayName: "other" };

    beforeEach(() => {
        resetPortHandler();
        devices().lists.serial = [OTHER];
    });

    it.each([
        ["serial", "/dev/ttyACM0"],
        ["bluetooth", "bluetooth_ab12"],
        ["tcp", "tcp://10.1.1.208:5761"],
    ] as const)("returns the %s device of the session", (type, path) => {
        devices().lists[type] = [{ path, displayName: "other" }];
        useConnectionStore().connectedTo = at(type, path);

        expect(Discovery.selectActivePort()).toEqual(at(type, path));
    });

    it("returns the device of the link that an operation lease opened, with no session", () => {
        const lease = getConnectionManager().acquireOperation("auto_backup")!;
        lease.linkAddress = at("serial", OTHER.path);

        expect(Discovery.selectActivePort()).toEqual(at("serial", OTHER.path));
        lease.release();
    });

    it("returns the DFU device that the flash lease opened", () => {
        devices().lists.usb = [DFU];
        const lease = getConnectionManager().acquireOperation("firmware_flasher", { flash: true })!;
        lease.linkAddress = at("usb", DFU.path);

        expect(Discovery.selectActivePort()).toEqual(at("usb", DFU.path));
        lease.release();
    });

    it("returns no device for an open DFU device that is not listed", () => {
        const fallback = Discovery.selectActivePort();
        const lease = getConnectionManager().acquireOperation("firmware_flasher", { flash: true })!;
        lease.linkAddress = at("usb", DFU.path);

        expect(Discovery.selectActivePort()).toEqual(fallback);
        lease.release();
    });

    it("does not keep the device after the lease is released", () => {
        const fallback = Discovery.selectActivePort();
        const lease = getConnectionManager().acquireOperation("auto_backup")!;
        lease.linkAddress = at("serial", OTHER.path);
        lease.release();

        expect(Discovery.selectActivePort()).toEqual(fallback);
    });

    // After a reboot to DFU, the flash continues only when the selection follows the new DFU device.
    it("follows a new DFU device under the flash lease once its serial link is closed", async () => {
        devices().lists.usb = [DFU];
        const lease = getConnectionManager().acquireOperation("firmware_flasher", { flash: true })!;
        lease.linkAddress = at("serial", OTHER.path);
        registerLeaseLink({ disconnect: vi.fn(async () => true) } as unknown as LeaseLink);
        await lease.disconnect();
        registerLeaseLink(null);

        expect(Discovery.selectActivePort(at("usb", DFU.path))).toEqual(at("usb", DFU.path));
        lease.release();
    });
});

// The flasher connects to the address that this returns, so it must be the granted device.
describe("Discovery.requestDevicePermission", () => {
    const DFU = { path: "usb_316B387E3331", displayName: "STM32 BOOTLOADER" };
    const CONNECTED = { path: "/dev/ttyACM0", displayName: "other" };

    beforeEach(() => {
        resetPortHandler();
    });

    it("returns the granted DFU device, lists it and selects it", async () => {
        dfuProtocol.requestPermission.mockResolvedValueOnce(DFU);
        dfuProtocol.getDevices.mockResolvedValueOnce([DFU] as never);

        await expect(Discovery.requestDevicePermission("usb")).resolves.toEqual(at("usb", DFU.path));
        expect(devices().lists.usb.map((device) => device.path)).toEqual([DFU.path]);
        expect(devices().selected).toEqual(at("usb", DFU.path));
    });

    it("returns the granted serial device", async () => {
        serial.requestPermissionDevice.mockResolvedValueOnce(CONNECTED);
        serial.getDevices.mockResolvedValueOnce([CONNECTED]);

        await expect(Discovery.requestDevicePermission("serial")).resolves.toEqual(at("serial", CONNECTED.path));
    });

    it("returns the granted device when the selection stays on the connected device", async () => {
        devices().lists.serial = [CONNECTED];
        useConnectionStore().connectedTo = at("serial", CONNECTED.path);
        dfuProtocol.requestPermission.mockResolvedValueOnce(DFU);
        dfuProtocol.getDevices.mockResolvedValueOnce([DFU] as never);

        await expect(Discovery.requestDevicePermission("usb")).resolves.toEqual(at("usb", DFU.path));
    });

    it("returns the granted device when a manual target keeps the selection", async () => {
        useConnectionStore().connectedTo = { type: "manual", target: "tcp://10.0.0.1:5761" };
        devices().selected = { type: "manual" };
        dfuProtocol.requestPermission.mockResolvedValueOnce(DFU);
        dfuProtocol.getDevices.mockResolvedValueOnce([DFU] as never);

        await expect(Discovery.requestDevicePermission("usb")).resolves.toEqual(at("usb", DFU.path));
        expect(devices().selected).toEqual({ type: "manual" });
    });

    it("returns null when the user cancels", async () => {
        dfuProtocol.requestPermission.mockResolvedValueOnce(null as never);

        await expect(Discovery.requestDevicePermission("usb")).resolves.toBeNull();
    });

    it("returns null when the request fails", async () => {
        dfuProtocol.requestPermission.mockRejectedValueOnce(new Error("blocked"));

        await expect(Discovery.requestDevicePermission("usb")).resolves.toBeNull();
    });
});

describe("Discovery device events", () => {
    const FC = { path: "serial_1", displayName: "Betaflight STM Electronics" };
    const DFU = { path: "usb_316B387E3331", displayName: "STM32 BOOTLOADER" };
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    /** The listener that initialize() added to the serial facade for an event. */
    function facadeListener(type: string): (event: Event) => void {
        const call = serial.addEventListener.mock.calls.find(([name]) => name === type);
        return call![1] as (event: Event) => void;
    }
    const send = (type: string, detail: unknown) => facadeListener(type)(new CustomEvent(type, { detail }));
    const emits = (name: string) => vi.mocked(EventBus.$emit).mock.calls.filter(([event]) => event === name);

    beforeEach(async () => {
        resetPortHandler();
        Discovery.initialize();
        await flush();
        vi.mocked(EventBus.$emit).mockClear();
        serial.getDevices.mockClear();
        dfuProtocol.getDevices.mockClear();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("listens to the serial facade only, not to the DFU protocol", () => {
        expect(dfuProtocol.addEventListener).not.toHaveBeenCalled();
    });

    it("sends one auto-select-usb-device for a DFU device, and no serial auto-select", async () => {
        dfuProtocol.getDevices.mockResolvedValueOnce([DFU] as never);
        send("addedDevice", { ...DFU, protocolType: "usb" });
        await flush();

        expect(emits("device-handler:auto-select-usb-device")).toEqual([
            ["device-handler:auto-select-usb-device", DFU.path],
        ]);
        expect(emits("device-handler:auto-select-serial-device")).toEqual([]);
    });

    it("sends one auto-select-serial-device for a serial device", async () => {
        serial.getDevices.mockResolvedValueOnce([FC]);
        send("addedDevice", { ...FC, protocolType: "serial" });
        await flush();

        expect(emits("device-handler:auto-select-serial-device")).toEqual([
            ["device-handler:auto-select-serial-device", FC.path],
        ]);
        expect(emits("device-handler:auto-select-usb-device")).toEqual([]);
    });

    it.each([
        ["usb", DFU],
        ["serial", FC],
    ] as const)("sends device-removed for a removed %s device that was selected", async (type, device) => {
        devices().lists[type] = [device];
        devices().selected = at(type, device.path);
        send("removedDevice", { ...device, protocolType: type });
        await flush();

        expect(emits("device-handler:device-removed")).toEqual([["device-handler:device-removed", device.path]]);
    });

    it("selects again after a DFU removal, also when another device was selected", async () => {
        devices().lists.serial = [FC];
        devices().lists.usb = [DFU];
        devices().selected = at("serial", FC.path);
        const select = vi.spyOn(Discovery, "selectActivePort");
        send("removedDevice", { ...DFU, protocolType: "usb" });
        await flush();

        expect(select).toHaveBeenCalled();
        expect(emits("device-handler:device-removed")).toEqual([]);
    });

    it("does not select again after a serial removal when another device was selected", async () => {
        const OTHER = { path: "serial_2", displayName: "other" };
        devices().lists.serial = [FC, OTHER];
        devices().selected = at("serial", FC.path);
        const select = vi.spyOn(Discovery, "selectActivePort");
        send("removedDevice", { ...OTHER, protocolType: "serial" });
        await flush();

        expect(select).not.toHaveBeenCalled();
        expect(emits("device-handler:device-removed")).toEqual([]);
    });
});

describe("Discovery.selectActivePort — open manual link", () => {
    const FC = { path: "/dev/ttyACM0", displayName: "Betaflight STM Electronics" };
    const MANUAL_TARGET = "tcp://192.168.4.1:5761";
    const MANUAL = { type: "manual" } as const;

    /** A device event for the FC: the result of selectActivePort() when the FC is added. */
    const addFc = () => Discovery.selectActivePort(listed("serial", FC));

    /** Save and Reboot closed the manual link, and the window waits for the manual target. */
    const waitForManualReboot = () => {
        getConnectionState().requestReboot(20000, { address: { ...MANUAL, target: MANUAL_TARGET }, device: null });
        useConnectionStore().connectedTo = null;
    };

    beforeEach(() => {
        resetPortHandler();
        devices().selected = MANUAL;
        devices().lists.serial = [FC];
    });

    it("keeps the manual selection when a device is added while the manual link is open", () => {
        useConnectionStore().connectedTo = { ...MANUAL, target: MANUAL_TARGET };

        expect(addFc()).toEqual(MANUAL);
        expect(devices().selected).toEqual(MANUAL);
    });

    it("keeps the manual selection while a reboot waits for the manual target", () => {
        waitForManualReboot();

        expect(addFc()).toEqual(MANUAL);
        expect(devices().selected).toEqual(MANUAL);
    });

    // A refused retry inside the window sets the phase to FAILED until the next tick.
    it("keeps the manual selection between two failed retries of a reboot", () => {
        waitForManualReboot();
        getConnectionState().setPhase("FAILED");

        expect(addFc()).toEqual(MANUAL);
    });

    it("selects the added device once the manual link is closed", () => {
        useConnectionStore().connectedTo = null;

        expect(addFc()).toEqual(at("serial", "/dev/ttyACM0"));
    });
});

// On Linux, ModemManager removes a CDC-ACM node and adds it again, so a suggestion can be gone.
describe("Discovery.selectActivePort — stale addedDevice suggestion", () => {
    const ghost = { path: "serial_5", displayName: "Betaflight STM Electronics" };
    const real = { path: "serial_6", displayName: "Betaflight STM Electronics" };
    // The device filter does not recognise this name. Only the suggestion can select it.
    const odd = { path: "serial_7", displayName: "Betaflight VID:1234 PID:5678" };

    beforeEach(() => {
        resetPortHandler();
        isExpertModeEnabled.mockReturnValue(false);
    });

    it.each([
        ["ignores a suggestion that the refreshed list does not hold", [real], ghost, at("serial", real.path)],
        ["selects a suggestion that the refreshed list holds", [real], real, at("serial", real.path)],
        ["selects a listed suggestion that the device filter does not match", [odd], odd, at("serial", odd.path)],
        ["selects nothing when the only suggestion is gone", [], ghost, null],
    ])("%s", (_name, list, suggestion, expected) => {
        devices().lists.serial = list;

        expect(Discovery.selectActivePort(listed("serial", suggestion))).toEqual(expected);
        expect(devices().selected).toEqual(expected);
    });
});

// With no suggestion, only a recognised flight controller is selected, by its USB ids.
describe("Discovery.selectActivePort — recognising a flight controller", () => {
    beforeEach(() => {
        resetPortHandler();
        isExpertModeEnabled.mockReturnValue(false);
    });

    it.each([
        ["UM32", "Betaflight UnicMicro", 0x396a, 0x1000],
        ["APM32", "Betaflight Geehy Semiconductor", 0x314b, 0x5740],
        ["GD32", "Betaflight GDMicroelectronics", 0x28e9, 0x018a],
        ["X32", "Betaflight X-CORE LABS", 0x3997, 0x5740],
        ["RP2350", "Betaflight Raspberry Pi Pico", 0x2e8a, 0x0009],
    ])("selects the %s board found at start-up", (_mcu, displayName, vendorId, productId) => {
        devices().lists.serial = [{ path: "/dev/ttyACM0", displayName, vendorId, productId }];

        expect(Discovery.selectActivePort()).toEqual(at("serial", "/dev/ttyACM0"));
        expect(devices().selected).toEqual(at("serial", "/dev/ttyACM0"));
    });

    it("prefers the flight controller over a generic USB-UART bridge listed before it", () => {
        devices().lists.serial = [
            { path: "/dev/ttyUSB0", displayName: "Betaflight FTDI", vendorId: 0x0403, productId: 0x6001 },
            { path: "/dev/ttyACM0", displayName: "Betaflight UnicMicro", vendorId: 0x396a, productId: 0x1000 },
        ];

        expect(Discovery.selectActivePort()).toEqual(at("serial", "/dev/ttyACM0"));
    });

    it("leaves a generic USB-UART bridge for the user to pick", () => {
        devices().lists.serial = [
            { path: "/dev/ttyUSB0", displayName: "Betaflight FTDI", vendorId: 0x0403, productId: 0x6001 },
        ];

        expect(Discovery.selectActivePort()).toBeNull();
        expect(devices().selected).toBeNull();
    });

    it("still recognises a port by name where it carries no USB ids", () => {
        devices().lists.bluetooth = [
            { path: "bluetooth_1", displayName: "SPRacing BLE", vendorId: "unknown", productId: "1" },
        ];

        expect(Discovery.selectActivePort()).toEqual(at("bluetooth", "bluetooth_1"));
    });

    it("selects a DFU device by its USB ids, before a serial port", () => {
        devices().lists.serial = [
            { path: "/dev/ttyACM0", displayName: "Betaflight STM32", vendorId: 0x0483, productId: 0x5740 },
        ];
        devices().lists.usb = [
            { path: "usb_1", displayName: "GD32 DFU Bootloader", vendorId: 0x28e9, productId: 0x0189 },
        ];

        expect(Discovery.selectActivePort()).toEqual(at("usb", "usb_1"));
    });

    it("does not recognise a port by name when its USB ids are not a flight controller's", () => {
        // Android names a port by its USB product string, which may contain a filter name.
        devices().lists.serial = [
            {
                path: "capacitor-1027:24577:1",
                displayName: "Betaflight STM32 UART",
                vendorId: 0x0403,
                productId: 0x6001,
            },
        ];

        expect(Discovery.selectActivePort()).toBeNull();
    });
});

// The list can belong to a transport.
describe("Discovery.sortPorts", () => {
    it("sorts by path and does not change the given list", () => {
        const ports = [
            { path: "COM10", displayName: "B" },
            { path: "COM9", displayName: "A" },
        ];

        expect(Discovery.sortPorts(ports).map((port) => port.path)).toEqual(["COM9", "COM10"]);
        expect(ports.map((port) => port.path)).toEqual(["COM10", "COM9"]);
    });
});

describe("Discovery.isListedDevice", () => {
    beforeEach(() => {
        resetPortHandler();
    });

    it("accepts every listed serial port, whatever the transport calls it", () => {
        devices().lists.serial = [
            { path: "serial_1", displayName: "Betaflight STM Electronics" },
            { path: "/dev/ttyACM0", displayName: "Betaflight STM Electronics" },
            { path: "COM8", displayName: "Betaflight STM Electronics" },
            { path: "capacitor-1155:22336:2002", displayName: "Betaflight STM32" },
        ];

        for (const path of ["serial_1", "/dev/ttyACM0", "COM8", "capacitor-1155:22336:2002"]) {
            expect(Discovery.isListedDevice(at("serial", path))).toBe(true);
        }
    });

    it("rejects an address not in its own list, manual, virtual and no selection", () => {
        devices().lists.serial = [{ path: "/dev/ttyACM0", displayName: "Betaflight STM Electronics" }];
        devices().lists.usb = [{ path: "usb_316B387E3331", displayName: "Betaflight DFU" }];

        expect(Discovery.isListedDevice(at("serial", "usb_316B387E3331"))).toBe(false);
        expect(Discovery.isListedDevice(at("serial", "/dev/ttyACM1"))).toBe(false);
        expect(Discovery.isListedDevice({ type: "manual" })).toBe(false);
        expect(Discovery.isListedDevice({ type: "virtual" })).toBe(false);
        expect(Discovery.isListedDevice(null)).toBe(false);
    });
});

// A rebooting device usually comes back under a new path, so it is found by its USB ids.
describe("Discovery reboot-target identity", () => {
    beforeEach(() => {
        resetPortHandler();
    });

    const fc = { path: "serial_6", displayName: "Betaflight STM Electronics", vendorId: 1155, productId: 22336 };
    const fcBack = { ...fc, path: "serial_13" };
    const other = { path: "serial_2", displayName: "Betaflight CP210", vendorId: 4292, productId: 60000 };
    const target = { path: "serial_6", vendorId: 1155, productId: 22336 };

    it("describes a listed device, and nothing for one that is not listed", () => {
        devices().lists.serial = [fc];

        expect(Discovery.describeDevice(at("serial", "serial_6"))).toEqual(target);
        expect(Discovery.describeDevice(at("serial", "serial_99"))).toBeNull();
        expect(Discovery.describeDevice({ type: "manual" })).toBeNull();
        expect(Discovery.describeDevice(null)).toBeNull();
    });

    it.each([
        ["finds the device again under a new path, by make", target, [other, fcBack], at("serial", "serial_13")],
        // Two ports with no USB ids are not the same make.
        [
            "does not match on absent USB ids",
            { path: "serial_6", vendorId: undefined, productId: undefined },
            [{ path: "serial_1", displayName: "COM3" }],
            undefined,
        ],
        ["does not mistake another device for it", target, [other], undefined],
        ["finds nothing for no descriptor", null, [other], undefined],
    ])("%s", (_name, descriptor, list, expected) => {
        devices().lists.serial = list;

        expect(Discovery.findDescribedDevice(descriptor)).toEqual(expected);
    });

    it.each([
        ["prefers the rebooted device over another that just appeared", [other, fcBack], "serial_13"],
        // A preference, not a lock: a board that comes back as something else is still selected.
        ["selects another device when the rebooted device is not back", [other], "serial_2"],
    ])("selectActivePort %s", (_name, list, expected) => {
        devices().lists.serial = list;
        getConnectionState().requestReboot(10000, { address: { type: "serial", id: "serial_6" }, device: target });

        expect(Discovery.selectActivePort(listed("serial", other))).toEqual(at("serial", expected));
    });
});

describe("Discovery show* options", () => {
    beforeEach(() => {
        resetPortHandler();
    });

    it.each(["showVirtualMode", "showManualMode", "showAllSerialDevices"] as const)(
        "re-evaluates the selection when %s changes",
        async (option) => {
            Discovery.initialize();
            await new Promise((resolve) => setTimeout(resolve, 0));
            const spy = vi.spyOn(Discovery, "selectActivePort");

            devices()[option] = true;
            await nextTick();

            expect(spy).toHaveBeenCalledTimes(1);
            spy.mockRestore();
        },
    );
});

// The connect menu reads the bridge list through a computed.
describe("device store reactivity", () => {
    beforeEach(() => {
        resetPortHandler();
    });

    it("invalidates a computed over the tcp list when a refresh finds a bridge", async () => {
        const tcpPorts = computed(() => devices().lists.tcp);
        expect(tcpPorts.value).toHaveLength(0);

        serial.getDevices.mockResolvedValue([
            { path: "tcp://10.1.1.208:5761", displayName: "betaflight-bridge-f8a260" },
        ]);
        await Discovery.updateDeviceList("tcp");

        expect(tcpPorts.value).toHaveLength(1);
        expect(devices().available("tcp")).toBe(true);
    });
});
