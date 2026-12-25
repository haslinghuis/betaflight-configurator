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

// ---------------------------------------------------------------------------
// Regression tests for the DFU open-failure path.
//
// On Linux the kernel exposes a USB device node the user can only read unless a
// udev rule grants write access for that vendor ID. WebUSB `open()` then fails
// with a SecurityError ("Access denied"), which reads as a configurator bug
// unless the udev cause is spelled out — see a fresh X32 bootloader (0x3997).
// On Windows the same error means a non-WinUSB driver is bound to the device.
//
// Every failure has to land in the flash status and hand the flasher back to
// idle, otherwise the tab sits on "Please wait" with the Flash button loading.
//
// The teardown that follows a failed open must also stay quiet: no interface was
// ever claimed, so releasing one is a no-op rather than a TypeError on a null
// device.
// ---------------------------------------------------------------------------

vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));
vi.mock("../../src/js/gui_log", () => ({ gui_log: vi.fn() }));
vi.mock("../../src/js/utils/notifications", () => ({ default: { showNotification: vi.fn() } }));
vi.mock("../../src/js/ConfigStorage", () => ({ get: () => ({}) }));
vi.mock("../../src/js/utils/checkCompatibility", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/js/utils/checkCompatibility")>()),
    getOS: vi.fn(),
}));
// Prevent the module-bottom `new WebUsbDfuTransport()` from touching navigator.usb.
vi.mock("../../src/js/protocols/WebUsbDfuTransport", () => ({ default: class extends EventTarget {} }));

import { UsbDfuProtocol, type DfuConnectOptions, type DfuTransport } from "../../src/js/protocols/usbdfu";
import { gui_log } from "../../src/js/gui_log";
import { getOS, type OperatingSystem } from "../../src/js/utils/checkCompatibility";
import type { WebUsbDevice } from "../../src/js/protocols/WebUsbDfuTransport";
import { getConnectionManager } from "../../src/stores/connectionInstances";

const { default: RealWebUsbDfuTransport } = await vi.importActual<
    typeof import("../../src/js/protocols/WebUsbDfuTransport")
>("../../src/js/protocols/WebUsbDfuTransport");

const mockedGetOS = vi.mocked(getOS);
const mockedGuiLog = vi.mocked(gui_log);

/** Transport whose open() (or claimInterface(), when `failClaim` is set) rejects, recording the teardown that follows. */
class FailingOpenTransport extends EventTarget {
    released: number[] = [];
    closeCount = 0;

    constructor(
        private readonly error: Error,
        private readonly failClaim = false,
    ) {
        super();
    }

    open(): Promise<void> {
        return this.failClaim ? Promise.resolve() : Promise.reject(this.error);
    }

    claimInterface(): Promise<void> {
        return Promise.reject(this.error);
    }

    releaseInterface(interfaceNumber: number): Promise<void> {
        this.released.push(interfaceNumber);
        return Promise.resolve();
    }

    close(): Promise<void> {
        this.closeCount++;
        return Promise.resolve();
    }
}

const namedError = (name: string, message: string): Error => Object.assign(new Error(message), { name });
const accessDenied = () => namedError("SecurityError", "Failed to execute 'open' on 'USBDevice': Access denied.");
const disconnected = () => namedError("NetworkError", "The device was disconnected.");

const flashMessageTypes = { INVALID: "INVALID" };

type FlasherHooks = Pick<DfuConnectOptions, "flashingMessage" | "resetFlashingState" | "lease">;

function createDfu(transport: FailingOpenTransport, hooks: FlasherHooks = {}): UsbDfuProtocol {
    const dfu = new UsbDfuProtocol(transport as unknown as DfuTransport);
    dfu.connectedPath = "usb_test";
    dfu.options = { erase_chip: false, exitDfu: false, flashMessageTypes, ...hooks };
    return dfu;
}

async function settle(): Promise<void> {
    for (let i = 0; i < 10; i++) {
        await Promise.resolve();
    }
}

/** Drive openDevice() and let its promise chain (including cleanup) settle. */
async function runOpen(transport: FailingOpenTransport, hooks: FlasherHooks = {}): Promise<UsbDfuProtocol> {
    const dfu = createDfu(transport, hooks);
    dfu.openDevice();
    await settle();
    return dfu;
}

/** Records the flasher hook calls in order, so tests can check the message lands before the reset. */
function recordFlasherHooks() {
    const calls: unknown[][] = [];
    const hooks: FlasherHooks = {
        flashingMessage: vi.fn((message: string | null, type?: string) => calls.push(["message", message, type])),
        resetFlashingState: vi.fn(() => {
            calls.push(["reset"]);
        }),
    };
    return { calls, hooks };
}

/** A WebUSB device double whose open() succeeds. */
function fakeWebUsbDevice(fields: { serialNumber?: string; vendorId: number; productId: number }) {
    return {
        ...fields,
        productName: "STM32 BOOTLOADER",
        configuration: {},
        open: vi.fn(() => Promise.resolve()),
    } as unknown as WebUsbDevice & { open: ReturnType<typeof vi.fn> };
}

/** Puts a `navigator.usb` in place that lists these granted devices. */
function stubWebUsb(devices: WebUsbDevice[]): void {
    const usb = Object.assign(new EventTarget(), { getDevices: () => Promise.resolve(devices) });
    vi.stubGlobal("navigator", { usb });
}

const loggedMessages = () => mockedGuiLog.mock.calls.map(([message]) => message);

describe("DFU open failure diagnostics", () => {
    beforeEach(() => {
        // usbdfu releases the connect lock through the connection store.
        setActivePinia(createPinia());
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("points at udev rules when Linux denies access to the device node", async () => {
        mockedGetOS.mockReturnValue("Linux");

        await runOpen(new FailingOpenTransport(accessDenied()));

        expect(loggedMessages()).toContain("usbDeviceOpenFail");
        expect(loggedMessages()).toContain("usbDeviceUdevNotice");
    });

    it("omits the udev hint on platforms that have no udev", async () => {
        mockedGetOS.mockReturnValue("Windows");

        await runOpen(new FailingOpenTransport(accessDenied()));

        expect(loggedMessages()).toContain("usbDeviceOpenFail");
        expect(loggedMessages()).not.toContain("usbDeviceUdevNotice");
    });

    it("omits the udev hint for open failures that are not access denials", async () => {
        mockedGetOS.mockReturnValue("Linux");

        await runOpen(new FailingOpenTransport(disconnected()));

        expect(loggedMessages()).toContain("usbDeviceOpenFail");
        expect(loggedMessages()).not.toContain("usbDeviceUdevNotice");
    });

    // Discovery keeps the selection on the DFU device through the flash lease. A device that
    // did not open is not recorded.
    it.each([
        [true, { type: "usb", id: "usb_test" }],
        [false, null],
    ])("records the DFU device on the flash lease when it opens (opened=%s)", async (opened, expected) => {
        mockedGetOS.mockReturnValue("Linux");
        const lease = getConnectionManager().acquireOperation("firmware_flasher", { flash: true })!;

        await runOpen(new FailingOpenTransport(accessDenied(), opened), { lease });

        expect(lease.linkAddress).toEqual(expected);
    });

    it("closes the device during cleanup after a failed open", async () => {
        mockedGetOS.mockReturnValue("Linux");
        const transport = new FailingOpenTransport(accessDenied());

        await runOpen(transport);

        expect(transport.released).toEqual([0]);
        expect(transport.closeCount).toBe(1);
    });

    it.each<[OperatingSystem, () => Error, string]>([
        ["Linux", accessDenied, "dfuDeviceAccessDeniedLinux"],
        ["Windows", accessDenied, "dfuDeviceAccessDeniedWindows"],
        ["MacOS", accessDenied, "dfuDeviceOpenFailed"],
        ["Windows", disconnected, "dfuDeviceOpenFailed"],
    ])("reports the failure in the flash status on %s and releases the flasher", async (os, makeError, key) => {
        mockedGetOS.mockReturnValue(os);
        const { calls, hooks } = recordFlasherHooks();

        await runOpen(new FailingOpenTransport(makeError()), hooks);

        expect(calls).toEqual([["message", key, "INVALID"], ["reset"]]);
    });

    it("gives the access-denied hint when claiming the interface is refused", async () => {
        mockedGetOS.mockReturnValue("Windows");
        const { calls, hooks } = recordFlasherHooks();

        await runOpen(new FailingOpenTransport(accessDenied(), true), hooks);

        expect(calls).toEqual([["message", "dfuDeviceAccessDeniedWindows", "INVALID"], ["reset"]]);
    });

    it("reports a device that has gone before it could be opened", async () => {
        const { calls, hooks } = recordFlasherHooks();
        const dfu = new UsbDfuProtocol(new FailingOpenTransport(accessDenied()) as unknown as DfuTransport);
        vi.spyOn(dfu, "getDevices").mockResolvedValue([]);

        await dfu.connect("usb_gone", null, { ...hooks, flashMessageTypes });

        expect(calls.at(-2)).toEqual(["message", "dfuDeviceOpenFailed", "INVALID"]);
        expect(calls.at(-1)).toEqual(["reset"]);
        expect(dfu._connecting).toBe(false);
    });

    it.each([
        [false, 1],
        [true, 0],
    ])("leaving DFU with succeeded=%s resets the flasher %i time(s)", (succeeded, resets) => {
        const { hooks } = recordFlasherHooks();
        const dfu = createDfu(new FailingOpenTransport(accessDenied()), hooks);
        vi.spyOn(dfu, "clearStatus").mockImplementation((callback) => callback([]));
        vi.spyOn(dfu, "loadAddress").mockImplementation((_address, callback) => callback([]));
        vi.spyOn(dfu, "controlTransfer").mockImplementation((...args) => args[6]({ status: "ok" }));

        dfu.leave(succeeded);

        expect(hooks.resetFlashingState).toHaveBeenCalledTimes(resets);
    });

    it.each([
        ["firmware_flasher", false, false],
        ["firmware_flasher", false, true],
        ["dfu_exit", true, true],
    ])("ends the %s lease when it leaves DFU (exitDfu=%s, succeeded=%s)", (owner, exitDfu, succeeded) => {
        const lease = getConnectionManager().acquireOperation(owner);
        const dfu = createDfu(new FailingOpenTransport(accessDenied()), { ...recordFlasherHooks().hooks, lease });
        dfu.options = { ...dfu.options!, exitDfu };
        vi.spyOn(dfu, "clearStatus").mockImplementation((callback) => callback([]));
        vi.spyOn(dfu, "loadAddress").mockImplementation((_address, callback) => callback([]));
        vi.spyOn(dfu, "controlTransfer").mockImplementation((...args) => args[6]({ status: "ok" }));

        dfu.leave(succeeded);

        expect(lease?.released).toBe(true);
        expect(getConnectionManager().busy.value).toBe(false);
    });

    it("ends the flash lease and keeps the unplug message after a successful unprotect", () => {
        const lease = getConnectionManager().acquireOperation("firmware_flasher");
        const { calls, hooks } = recordFlasherHooks();
        const dfu = createDfu(new FailingOpenTransport(accessDenied()), { ...hooks, lease });
        dfu.options = { ...dfu.options!, flashMessageTypes: { ...flashMessageTypes, ACTION: "ACTION" } };
        dfu._connecting = true;

        // The unprotect command stalls the device. A GETSTATUS error is the expected result.
        (dfu as unknown as { reportUnprotectResult(data: number[], error: number): void }).reportUnprotectResult([], 1);

        expect(lease?.released).toBe(true);
        expect(getConnectionManager().busy.value).toBe(false);
        expect(dfu._connecting).toBe(false);
        expect(calls).toEqual([["message", "stm32UnprotectUnplug", "ACTION"]]);
    });

    it("ends the flash lease when the device has gone before it could be opened", async () => {
        const lease = getConnectionManager().acquireOperation("firmware_flasher");
        const { hooks } = recordFlasherHooks();
        const dfu = new UsbDfuProtocol(new FailingOpenTransport(accessDenied()) as unknown as DfuTransport);
        vi.spyOn(dfu, "getDevices").mockResolvedValue([]);

        await dfu.connect("usb_gone", null, { ...hooks, flashMessageTypes, lease });

        expect(lease?.released).toBe(true);
    });

    it("keeps the flash lease of the session in progress when a duplicate connect is ignored", async () => {
        const lease = getConnectionManager().acquireOperation("firmware_flasher");
        const inProgress = recordFlasherHooks();
        const dfu = createDfu(new FailingOpenTransport(accessDenied()), { ...inProgress.hooks, lease });
        dfu._connecting = true;

        // The same flash asks again (for example, the DFU device was reported twice).
        await dfu.connect("usb_test", null, { ...recordFlasherHooks().hooks, flashMessageTypes, lease });

        expect(lease?.released).toBe(false);
        expect(getConnectionManager().operation).toBe(lease);
        lease?.release();
    });

    it("ends the lease of a duplicate connect that is not the lease of the session in progress", async () => {
        // A DFU exit is in progress with its own lease; a flash asks to connect.
        const exitLease = getConnectionManager().acquireOperation("dfu_exit");
        const dfu = createDfu(new FailingOpenTransport(accessDenied()), { lease: exitLease });
        dfu._connecting = true;
        exitLease?.release();
        const flashLease = getConnectionManager().acquireOperation("firmware_flasher");

        await dfu.connect("usb_test", null, { ...recordFlasherHooks().hooks, flashMessageTypes, lease: flashLease });

        expect(flashLease?.released).toBe(true);
        expect(getConnectionManager().busy.value).toBe(false);
    });

    it("releases the caller's flasher when a connect is ignored because another is in progress", async () => {
        const inProgress = recordFlasherHooks();
        const ignored = recordFlasherHooks();
        const dfu = createDfu(new FailingOpenTransport(accessDenied()), inProgress.hooks);
        const getDevices = vi.spyOn(dfu, "getDevices");
        dfu._connecting = true;

        await dfu.connect("usb_test", null, { ...ignored.hooks, flashMessageTypes });

        expect(getDevices).not.toHaveBeenCalled();
        expect(ignored.hooks.resetFlashingState).toHaveBeenCalledTimes(1);
        // The session in progress keeps its own hooks and state.
        expect(inProgress.hooks.resetFlashingState).not.toHaveBeenCalled();
        expect(dfu.options?.resetFlashingState).toBe(inProgress.hooks.resetFlashingState);
        expect(dfu._connecting).toBe(true);
    });

    it.each([
        [
            "with a serial number",
            { serialNumber: "316B387E3331", vendorId: 0x0483, productId: 0xdf11 },
            "usb_316B387E3331",
        ],
        ["without a serial number", { vendorId: 0x0483, productId: 0xdf11 }, "usb_1155_57105"],
    ])("opens the granted WebUSB device with the listed path (%s)", async (_name, fields, path) => {
        const other = fakeWebUsbDevice({ serialNumber: "OTHER", vendorId: 0x0483, productId: 0xdf11 });
        const device = fakeWebUsbDevice(fields);
        stubWebUsb([other, device]);
        const transport = new RealWebUsbDfuTransport();

        await transport.open(path);

        expect(transport.createPort(device).path).toBe(path);
        expect(device.open).toHaveBeenCalledTimes(1);
        expect(other.open).not.toHaveBeenCalled();
        expect(transport.usbDevice).toBe(device);
    });

    it("opens the first of two WebUSB devices that share a path", async () => {
        const first = fakeWebUsbDevice({ vendorId: 0x0483, productId: 0xdf11 });
        const second = fakeWebUsbDevice({ vendorId: 0x0483, productId: 0xdf11 });
        stubWebUsb([first, second]);
        const transport = new RealWebUsbDfuTransport();

        await transport.open("usb_1155_57105");

        expect(first.open).toHaveBeenCalledTimes(1);
        expect(second.open).not.toHaveBeenCalled();
    });

    it("rejects a path that no granted WebUSB device has, and opens nothing", async () => {
        const device = fakeWebUsbDevice({ serialNumber: "316B387E3331", vendorId: 0x0483, productId: 0xdf11 });
        stubWebUsb([device]);
        const transport = new RealWebUsbDfuTransport();

        await expect(transport.open("usb_unknown")).rejects.toThrow("DFU device not found: usb_unknown");
        expect(device.open).not.toHaveBeenCalled();
        expect(transport.usbDevice).toBeNull();
    });

    it("reports an open failure when the device is gone at open time", async () => {
        mockedGetOS.mockReturnValue("Windows");
        const { calls, hooks } = recordFlasherHooks();
        const transport = new RealWebUsbDfuTransport();
        stubWebUsb([]);
        const dfu = new UsbDfuProtocol(transport as unknown as DfuTransport);
        // The pre-open check still lists the device; open() enumerates again and finds nothing.
        vi.spyOn(dfu, "getDevices").mockResolvedValue([{ path: "usb_gone", displayName: "DFU" }]);

        await dfu.connect("usb_gone", null, { ...hooks, flashMessageTypes });
        await settle();

        expect(calls).toEqual([["message", null, undefined], ["message", "dfuDeviceOpenFailed", "INVALID"], ["reset"]]);
    });

    it("treats releaseInterface as a no-op when no device was ever opened", async () => {
        const transport = new RealWebUsbDfuTransport();
        transport.usbDevice = null;

        await expect(transport.releaseInterface(0)).resolves.toBeUndefined();
    });
});
