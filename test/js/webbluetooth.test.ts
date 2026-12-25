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

import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { BleDevice } from "../../src/js/protocols/WebBluetooth";
import type WebBluetoothClass from "../../src/js/protocols/WebBluetooth";
import type { BluetoothDeviceProfile } from "../../src/js/protocols/devices";

// The path of a device comes from the Web Bluetooth `device.id`, so it stays the same after a reboot.

vi.mock(import("../../src/js/protocols/devices"), async (importOriginal) => ({
    ...(await importOriginal()),
    bluetoothDevices: [
        {
            name: "CC2541",
            serviceUuid: "0000ffe0-0000-1000-8000-00805f9b34fb",
            writeCharacteristic: "0000ffe1-0000-1000-8000-00805f9b34fb",
            readCharacteristic: "0000ffe2-0000-1000-8000-00805f9b34fb",
        },
    ],
}));

vi.mock("../../src/js/localization", () => ({
    i18n: { getMessage: (k: string) => k },
}));

vi.mock("../../src/js/gui_log", () => ({
    gui_log: vi.fn(),
}));

// A fake Web Bluetooth device. `id` is the stable id of the browser.
function makeFakeDevice(id = "abc123", name = "Speedybee", services: unknown[] = []) {
    const listeners: Record<string, unknown> = {};
    const fake = {
        id,
        name,
        gatt: {
            connected: true,
            connect: vi.fn(async function () {
                return {
                    getPrimaryServices: vi.fn(async () => services),
                };
            }),
            disconnect: vi.fn(),
        },
        addEventListener: vi.fn((t: string, h: unknown) => {
            listeners[t] = h;
        }),
        removeEventListener: vi.fn(),
    };
    return fake as typeof fake & BleDevice;
}

/** A CustomEvent's detail, read off the plain Event a listener is typed with. */
const detail = <T>(event: Event): T => (event as CustomEvent<T>).detail;

beforeEach(() => {
    Object.defineProperty(globalThis.navigator, "bluetooth", {
        configurable: true,
        value: {
            getAvailability: vi.fn(async () => true),
            requestDevice: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        },
    });
});

afterEach(() => {
    vi.resetModules();
});

let bt: WebBluetoothClass;

beforeEach(async () => {
    const { default: WebBluetooth } = await import("../../src/js/protocols/WebBluetooth");
    bt = new WebBluetooth();
});

describe("WebBluetooth stable device identity", () => {
    it("gives the path from device.id, also for a new device object with the same id", async () => {
        const a = bt.createPort(makeFakeDevice("dev-1"));

        expect(a.path).toBe("bluetooth_dev-1");
        expect(bt.createPort(makeFakeDevice("dev-1")).path).toBe(a.path);
        expect(bt.createPort(makeFakeDevice("dev-2")).path).toBe("bluetooth_dev-2");
    });

    it("keeps the same path across getDevices() calls", async () => {
        bt.handleNewDevice(makeFakeDevice("dev-stable"));

        expect((await bt.getDevices()).map((device) => device.path)).toEqual(["bluetooth_dev-stable"]);
        expect((await bt.getDevices()).map((device) => device.path)).toEqual(["bluetooth_dev-stable"]);
    });

    it("removedDevice event carries the stable path of the removed device only", async () => {
        const deviceA = makeFakeDevice("dev-a");
        const deviceB = makeFakeDevice("dev-b");
        const pathA = bt.handleNewDevice(deviceA).path;
        const pathB = bt.handleNewDevice(deviceB).path;

        const removed: (string | undefined)[] = [];
        bt.addEventListener("removedDevice", (e) => removed.push(detail<{ path: string } | undefined>(e)?.path));

        bt.handleRemovedDevice(deviceA);

        expect(removed).toEqual([pathA]);
        expect(removed).not.toContain(pathB);
        expect((await bt.getDevices()).map((p) => p.path)).toEqual([pathB]);
    });

    it("connect() resolves the right device by the stable path and sets connectionId to it", async () => {
        const deviceA = makeFakeDevice("dev-a");
        const deviceB = makeFakeDevice("dev-b");
        bt.handleNewDevice(deviceA);
        const pathB = bt.handleNewDevice(deviceB).path;

        bt.gattConnect = vi.fn(async () => undefined);
        bt.getServices = vi.fn(async () => undefined);
        bt.getCharacteristics = vi.fn(async () => undefined);
        bt.startNotifications = vi.fn(async () => undefined);
        expect(bt.connectionId).toBeNull();

        await bt.connect(pathB, { baudRate: 115200 });

        expect(bt.device).toBe(deviceB);
        expect(bt.connectionId).toBe(pathB);
        expect(bt.connected).toBe(true);
    });
});

describe("WebBluetooth device list", () => {
    it("sends addedDevice and removedDevice once each, with the path", async () => {
        const device = makeFakeDevice("dev-ev");
        const events: string[] = [];
        bt.addEventListener("addedDevice", (e) => events.push(`added ${detail<{ path: string }>(e).path}`));
        bt.addEventListener("removedDevice", (e) => events.push(`removed ${detail<{ path: string }>(e).path}`));

        bt.handleNewDevice(device);
        // Both `disconnect` and `gattserverdisconnected` report the same device.
        bt.handleRemovedDevice(device);
        bt.handleRemovedDevice(device);

        expect(events).toEqual(["added bluetooth_dev-ev", "removed bluetooth_dev-ev"]);
    });

    it("a permission grant for a listed device returns its entry and sends no addedDevice", async () => {
        const device = makeFakeDevice("dev-grant", "Speedybee");
        bt.handleNewDevice(device);
        const bluetooth = (
            globalThis.navigator as unknown as { bluetooth: { requestDevice: ReturnType<typeof vi.fn> } }
        ).bluetooth;
        bluetooth.requestDevice.mockResolvedValue(device);
        const added = vi.fn();
        bt.addEventListener("addedDevice", added);

        const granted = await bt.requestPermissionDevice();

        expect(granted).toMatchObject({
            path: "bluetooth_dev-grant",
            displayName: "Speedybee",
            vendorId: "unknown",
            productId: "dev-grant",
        });
        expect(added).not.toHaveBeenCalled();
        expect(await bt.getDevices()).toHaveLength(1);
    });
});

describe("WebBluetooth.forgetDevice", () => {
    it("revokes the permission, then removes the device with a removedDevice event", async () => {
        const device = Object.assign(makeFakeDevice("dev-forget"), { forget: vi.fn(async () => undefined) });
        const path = bt.handleNewDevice(device).path;
        const removed: string[] = [];
        bt.addEventListener("removedDevice", (e) => removed.push(detail<{ path: string }>(e).path));

        await bt.forgetDevice(path);

        expect(device.forget).toHaveBeenCalledTimes(1);
        expect(removed).toEqual([path]);
        expect(await bt.getDevices()).toEqual([]);
    });

    it("removes the device also when the browser cannot revoke the permission", async () => {
        const path = bt.handleNewDevice(makeFakeDevice("dev-no-forget")).path;
        const removed: string[] = [];
        bt.addEventListener("removedDevice", (e) => removed.push(detail<{ path: string }>(e).path));

        await bt.forgetDevice(path);

        expect(removed).toEqual([path]);
        expect(await bt.getDevices()).toEqual([]);
    });

    it("keeps the device of an open link", async () => {
        const device = Object.assign(makeFakeDevice("dev-open"), { forget: vi.fn(async () => undefined) });
        const path = bt.handleNewDevice(device).path;
        bt.device = device;

        await bt.forgetDevice(path);

        expect(device.forget).not.toHaveBeenCalled();
        expect((await bt.getDevices()).map((port) => port.path)).toEqual([path]);
    });
});

describe("WebBluetooth openCanceled abort contract", () => {
    it("disconnect() during an in-flight open signals openCanceled without tearing down", async () => {
        bt.openRequested = true;
        bt.connected = false;

        const events: unknown[] = [];
        bt.addEventListener("disconnect", () => events.push("disconnect"));

        await bt.disconnect();

        expect(bt.openCanceled).toBe(true);
        // connect() handles the abort.
        expect(events).toEqual([]);
    });

    it("a connect whose openCanceled was set resolves to connect:false, not connected", async () => {
        const { path } = bt.handleNewDevice(makeFakeDevice("dev-abort"));

        // The open is canceled and the GATT link does not come up.
        bt.gattConnect = vi.fn(async () => {
            bt.openCanceled = true;
            (bt.device!.gatt as { connected: boolean }).connected = false;
        });
        bt.getServices = vi.fn(async () => undefined);
        bt.getCharacteristics = vi.fn(async () => undefined);
        bt.startNotifications = vi.fn(async () => undefined);

        const results: unknown[] = [];
        bt.addEventListener("connect", (e) => results.push(detail(e)));

        await bt.connect(path, { baudRate: 115200 });

        expect(bt.connected).toBe(false);
        expect(results).toContain(false);
    });

    it("disconnect() on a clean close resolves true (not coerced to false like the other transports)", async () => {
        const events: unknown[] = [];
        bt.addEventListener("disconnect", (e) => events.push(detail(e)));

        const result = await bt.disconnect();

        expect(result).toBe(true);
        expect(events).toEqual([true]);
    });
});

describe("WebBluetooth open of a path that is not listed", () => {
    it("fails with connect:false and sets no open state", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const results: unknown[] = [];
        bt.addEventListener("connect", (e) => results.push(detail(e)));

        await expect(bt.connect("bluetooth_missing", { baudRate: 115200 })).resolves.toBe(false);

        expect(results).toEqual([false]);
        expect(bt.openRequested).toBe(false);
        expect(bt.device).toBeNull();
    });

    it("a later close after it closes the link and does not cancel an open", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        await bt.connect("bluetooth_missing", { baudRate: 115200 });

        await bt.disconnect();

        expect(bt.openCanceled).toBe(false);
    });
});

describe("WebBluetooth notification teardown (deaf-session prevention)", () => {
    // On Linux/BlueZ, a notify session that is not stopped before gatt.disconnect() can make
    // the next startNotifications() do nothing. The next link then receives no data.
    function makeReadCharacteristic() {
        return {
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            stopNotifications: vi.fn(async () => undefined),
            properties: { notify: true },
        };
    }

    it("stops notifications before dropping a still-connected GATT link", async () => {
        const device = makeFakeDevice("dev-notify");
        bt.handleNewDevice(device);
        bt.device = device;
        const characteristic = makeReadCharacteristic();
        bt.readCharacteristic = characteristic as unknown as NonNullable<typeof bt.readCharacteristic>;

        await bt.disconnect();

        expect(characteristic.stopNotifications).toHaveBeenCalledTimes(1);
        expect(bt.readCharacteristic).toBeNull();
        expect(device.gatt.disconnect).toHaveBeenCalled();
        expect(characteristic.stopNotifications.mock.invocationCallOrder[0]).toBeLessThan(
            device.gatt.disconnect.mock.invocationCallOrder[0],
        );
    });
});

describe("WebBluetooth listener hygiene (no leak across reconnects)", () => {
    it("removes the gattserverdisconnected/disconnect listeners with the same bound reference they were added with", async () => {
        const device = makeFakeDevice("dev-leak");
        bt.handleNewDevice(device);

        bt.gattConnect = vi.fn(async () => undefined);
        bt.getServices = vi.fn(async () => undefined);
        bt.getCharacteristics = vi.fn(async () => undefined);
        bt.startNotifications = vi.fn(async () => undefined);

        await bt.connect("bluetooth_dev-leak", { baudRate: 115200 });
        await bt.disconnect();

        const deviceEvents = ["gattserverdisconnected", "disconnect"];
        const added = device.addEventListener.mock.calls.filter(([t]) => deviceEvents.includes(t));
        const removed = device.removeEventListener.mock.calls.filter(([t]) => deviceEvents.includes(t));

        // A new `.bind(this)` for each call would leak a listener on each reconnect.
        expect(added.length).toBeGreaterThan(0);
        expect(removed).toHaveLength(added.length);
        for (const [, handler] of [...added, ...removed]) {
            expect(handler).toBe(bt.handleDisconnect);
        }
    });
});

describe("WebBluetooth characteristic selection on the FFE0 service", () => {
    const FFE0 = "0000ffe0-0000-1000-8000-00805f9b34fb";
    const FFE1 = "0000ffe1-0000-1000-8000-00805f9b34fb";
    const FFE2 = "0000ffe2-0000-1000-8000-00805f9b34fb";
    const GAP = "00001800-0000-1000-8000-00805f9b34fb";

    type ValueChangedHandler = (event: { target: { value: DataView } }) => void;

    function makeCharacteristic(
        uuid: string,
        properties: { write?: boolean; writeWithoutResponse?: boolean; notify?: boolean },
    ) {
        let onValueChanged: ValueChangedHandler | undefined;
        return {
            uuid,
            properties,
            addEventListener: vi.fn((type: string, handler: ValueChangedHandler) => {
                if (type === "characteristicvaluechanged") {
                    onValueChanged = handler;
                }
            }),
            removeEventListener: vi.fn(),
            startNotifications: vi.fn(async () => undefined),
            stopNotifications: vi.fn(async () => undefined),
            writeValue: vi.fn(async () => undefined),
            emit(bytes: number[]) {
                const value = new DataView(new Uint8Array(bytes).buffer);
                onValueChanged?.({ target: { value } });
            },
        };
    }

    type FakeCharacteristic = ReturnType<typeof makeCharacteristic>;

    async function connectTo(characteristics: FakeCharacteristic[]) {
        const device = makeFakeDevice("dev-ffe0", "TMOTORFC_009U9", [
            { uuid: GAP, getCharacteristics: vi.fn(async () => []) },
            { uuid: FFE0, getCharacteristics: vi.fn(async () => characteristics) },
        ]);
        bt.handleNewDevice(device);
        const results: unknown[] = [];
        bt.addEventListener("connect", (e) => results.push(detail(e)));
        await bt.connect("bluetooth_dev-ffe0", { baudRate: 115200 });
        return { bt, results };
    }

    // Measured on a T-Motor Velox F7 SE: FFE0 holds FFE1 (write, notify), FF02 (write) and
    // FF03 (write, notify, the module's AT channel). The FC answers MSP on FFE1.
    function tmotorModule() {
        const ffe1 = makeCharacteristic(FFE1, { write: true, writeWithoutResponse: true, notify: true });
        const characteristics = [
            makeCharacteristic("0000ff03-0000-1000-8000-00805f9b34fb", {
                write: true,
                writeWithoutResponse: true,
                notify: true,
            }),
            makeCharacteristic("0000ff02-0000-1000-8000-00805f9b34fb", { write: true, writeWithoutResponse: true }),
            ffe1,
        ];
        return { ffe1, characteristics };
    }

    // gatt.disconnect() returns before the OS drops the link. A connect soon after a disconnect
    // can use the old link, and its setup then fails with "GATT Error Unknown" (seen on a
    // SpeedyBee F7 V3 with Chrome on Linux).
    describe("an open soon after a close", () => {
        const GATT_ERROR = new Error("NotSupportedError: GATT Error Unknown.");

        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        async function connectedThenClosed() {
            const { ffe1, characteristics } = tmotorModule();
            const { bt, results } = await connectTo(characteristics);
            const device = bt.device as ReturnType<typeof makeFakeDevice>;
            await bt.disconnect();
            return { bt, results, ffe1, device };
        }

        async function connectAgain(bt: Awaited<ReturnType<typeof connectedThenClosed>>["bt"]) {
            const open = bt.connect("bluetooth_dev-ffe0", { baudRate: 115200 });
            await vi.advanceTimersByTimeAsync(1000);
            await open;
        }

        it("tries again when the setup fails, and connects", async () => {
            const { bt, results, ffe1, device } = await connectedThenClosed();
            ffe1.startNotifications.mockRejectedValueOnce(GATT_ERROR);

            await connectAgain(bt);

            expect(results).toEqual([true, true]);
            expect(bt.connected).toBe(true);
            expect(ffe1.startNotifications).toHaveBeenCalledTimes(3);
            // The failed try lets go of the old link and of its drop event.
            expect(device.removeEventListener).toHaveBeenCalledWith("gattserverdisconnected", bt.handleDisconnect);
        });

        it("does not try again when the close ended longer ago", async () => {
            const { bt, results, ffe1 } = await connectedThenClosed();
            await vi.advanceTimersByTimeAsync(6000);
            ffe1.startNotifications.mockRejectedValueOnce(GATT_ERROR);

            await connectAgain(bt);

            expect(results).toEqual([true, false]);
            expect(ffe1.startNotifications).toHaveBeenCalledTimes(2);
        });

        it("does not try again after a disconnect during the delay", async () => {
            const { bt, results, ffe1 } = await connectedThenClosed();
            ffe1.startNotifications.mockRejectedValueOnce(GATT_ERROR);

            const open = bt.connect("bluetooth_dev-ffe0", { baudRate: 115200 });
            await vi.advanceTimersByTimeAsync(100);
            await bt.disconnect();
            await vi.advanceTimersByTimeAsync(1000);
            await open;

            expect(results).toEqual([true, false]);
            expect(bt.connected).toBe(false);
            expect(ffe1.startNotifications).toHaveBeenCalledTimes(2);
        });

        it("stops after three setups and logs only the last failure in the log panel", async () => {
            const { bt, results, ffe1 } = await connectedThenClosed();
            const { gui_log } = await import("../../src/js/gui_log");
            vi.mocked(gui_log).mockClear();
            ffe1.startNotifications.mockRejectedValue(GATT_ERROR);

            const open = bt.connect("bluetooth_dev-ffe0", { baudRate: 115200 });
            await vi.advanceTimersByTimeAsync(3000);
            await open;

            expect(results).toEqual([true, false]);
            expect(ffe1.startNotifications).toHaveBeenCalledTimes(4);
            const errors = vi.mocked(gui_log).mock.calls.filter(([text]) => text === "bluetoothConnectionError");
            expect(errors).toHaveLength(1);
        });
    });

    it("logs the byte counts of the link when it closes, and then sets them to zero", async () => {
        const { characteristics } = tmotorModule();
        const { bt } = await connectTo(characteristics);
        bt.bytesSent = 5;
        bt.bytesReceived = 7;
        const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

        try {
            await bt.disconnect();

            expect(log).toHaveBeenCalledWith(expect.stringContaining("closed, Sent: 5 bytes, Received: 7 bytes"));
            expect(bt.bytesSent).toBe(0);
            expect(bt.bytesReceived).toBe(0);
        } finally {
            log.mockRestore();
        }
    });

    it("connects to a module that carries both directions on FFE1 and has no FFE2", async () => {
        const { ffe1, characteristics } = tmotorModule();
        const { bt, results } = await connectTo(characteristics);

        expect(results).toEqual([true]);
        expect(bt.connected).toBe(true);
        expect(bt.writeCharacteristic).toBe(ffe1);
        expect(bt.readCharacteristic).toBe(ffe1);
        expect(ffe1.startNotifications).toHaveBeenCalledTimes(1);
    });

    it("delivers bytes notified on FFE1 as a receive event", async () => {
        const { ffe1, characteristics } = tmotorModule();
        const { bt } = await connectTo(characteristics);
        const received: number[][] = [];
        bt.addEventListener("receive", (e) => received.push(Array.from(detail<Uint8Array>(e))));

        // MSP_API_VERSION reply: protocol 0, API 1.48.
        ffe1.emit([0x24, 0x4d, 0x3e, 0x03, 0x01, 0x00, 0x01, 0x30, 0x33]);

        expect(received).toEqual([[0x24, 0x4d, 0x3e, 0x03, 0x01, 0x00, 0x01, 0x30, 0x33]]);
    });

    it("does not use a write characteristic that cannot notify as the read characteristic", async () => {
        const { bt, results } = await connectTo([makeCharacteristic(FFE1, { write: true })]);

        expect(results).toEqual([false]);
        expect(bt.connected).toBe(false);
    });

    it("still reads from FFE2 when the module has it", async () => {
        const ffe1 = makeCharacteristic(FFE1, { write: true, notify: true });
        const ffe2 = makeCharacteristic(FFE2, { notify: true });

        const { bt, results } = await connectTo([ffe1, ffe2]);

        expect(results).toEqual([true]);
        expect(bt.writeCharacteristic).toBe(ffe1);
        expect(bt.readCharacteristic).toBe(ffe2);
        expect(ffe1.startNotifications).not.toHaveBeenCalled();
    });

    it("writes and reads by property when a module swaps the profile's characteristics", async () => {
        const ffe1 = makeCharacteristic(FFE1, { notify: true });
        const ffe2 = makeCharacteristic(FFE2, { writeWithoutResponse: true });

        const { bt, results } = await connectTo([ffe1, ffe2]);

        expect(results).toEqual([true]);
        expect(bt.writeCharacteristic).toBe(ffe2);
        expect(bt.readCharacteristic).toBe(ffe1);
    });

    it("stops notifications once on disconnect when one characteristic serves both directions", async () => {
        const { ffe1, characteristics } = tmotorModule();
        const { bt } = await connectTo(characteristics);

        await bt.disconnect();

        expect(ffe1.stopNotifications).toHaveBeenCalledTimes(1);
        expect(bt.readCharacteristic).toBeNull();
        expect(bt.writeCharacteristic).toBeNull();
    });
});

describe("WebBluetooth.shouldBypassCrc", () => {
    it.each([
        [0xff, 0x12, true],
        [0xff, 0xff, false],
        [0x12, 0x34, false],
    ])("received %i, computed %i: bypass %s", (received, computed, bypass) => {
        bt.connected = true;
        bt.deviceDescription = { name: "CC2541", susceptibleToCrcCorruption: true } as BluetoothDeviceProfile;

        expect(bt.shouldBypassCrc(received, computed)).toBe(bypass);
    });
});

describe("WebBluetooth edge cases", () => {
    it("a cancelled open whose GATT link came up reports connect:false after closing it", async () => {
        vi.useFakeTimers();
        try {
            const device = makeFakeDevice("dev-late");
            bt.handleNewDevice(device);
            // The link comes up (gatt.connected stays true) but the open was cancelled meanwhile.
            bt.gattConnect = vi.fn(async () => {
                bt.openCanceled = true;
            });
            bt.getServices = vi.fn(async () => undefined);
            bt.getCharacteristics = vi.fn(async () => undefined);
            bt.startNotifications = vi.fn(async () => undefined);
            const results: unknown[] = [];
            bt.addEventListener("connect", (e) => results.push(detail(e)));

            await bt.connect("bluetooth_dev-late", { baudRate: 115200 });
            expect(results).toEqual([]);

            await vi.advanceTimersByTimeAsync(150);

            expect(results).toEqual([false]);
            expect(bt.connected).toBe(false);
            expect(device.gatt.disconnect).toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it("names a device that advertises no name after its id", async () => {
        const device = makeFakeDevice("dev-nameless", "");

        expect(bt.createPort(device).displayName).toBe("dev-nameless");
    });

    it("names the expected characteristics when the service lacks them", async () => {
        bt.deviceDescription = {
            name: "CC2541",
            serviceUuid: "ffe0",
            writeCharacteristic: "ffe1",
            readCharacteristic: "ffe2",
        };
        bt.service = { uuid: "ffe0", getCharacteristics: vi.fn(async () => []) };

        await expect(bt.getCharacteristics()).rejects.toThrow("expected to write ffe1 and read ffe2");
    });
});
