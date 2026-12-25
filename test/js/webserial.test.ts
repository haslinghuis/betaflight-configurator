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
import type { WebSerialPort } from "../../src/js/protocols/WebSerial";
import type WebSerialClass from "../../src/js/protocols/WebSerial";

// A path is the id of one SerialPort object. Chrome makes a new object when a device comes back.

vi.mock("../../src/js/protocols/devices", () => ({
    webSerialDevices: [],
    vendorIdNames: { 0x10c4: "CP210", 0x2e3c: "AT32" },
}));

vi.mock("../../src/stores/appInfo", () => ({
    useAppInfoStore: () => ({ operatingSystem: "Linux" }),
}));

// A fake W3C SerialPort. Each object is one physical port.
function makeFakePort(usbVendorId = 0x10c4, usbProductId = 0xea60): WebSerialPort {
    const listeners: Record<string, unknown> = {};
    const port = {
        getInfo: () => ({ usbVendorId, usbProductId }),
        open: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
        addEventListener: vi.fn((t: string, h: unknown) => {
            listeners[t] = h;
        }),
        removeEventListener: vi.fn(),
        get readable() {
            return {
                getReader: () => ({ read: vi.fn(() => new Promise(() => {})), cancel: vi.fn(), releaseLock: vi.fn() }),
            };
        },
        get writable() {
            return { getWriter: () => ({ write: vi.fn(), releaseLock: vi.fn() }) };
        },
    };
    return port as unknown as WebSerialPort;
}

/** The fake navigator.serial installed in beforeEach. */
const serialApi = () =>
    (globalThis.navigator as Navigator & { serial: { getPorts: (...args: unknown[]) => Promise<WebSerialPort[]> } })
        .serial;

let getPortsResult: WebSerialPort[] = [];

beforeEach(() => {
    getPortsResult = [];
    Object.defineProperty(globalThis.navigator, "serial", {
        configurable: true,
        value: {
            getPorts: vi.fn(async () => getPortsResult),
            requestPort: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        },
    });
});

afterEach(() => {
    vi.resetModules();
});

let ws: WebSerialClass;

beforeEach(async () => {
    const { default: WebSerial } = await import("../../src/js/protocols/WebSerial");
    ws = new WebSerial();
});

/** Lists the ports through getPorts(), as the browser gives them, and returns their paths in that order. */
async function listPorts(ws: { getDevices(): Promise<{ path: string }[]> }, ...ports: WebSerialPort[]) {
    getPortsResult = ports;
    return (await ws.getDevices()).map((device) => device.path);
}

describe("WebSerial stable device identity", () => {
    it("gives the same path for the same SerialPort object, and another path for another object", async () => {
        const port = makeFakePort();
        const first = ws.createPort(port);

        expect(first.path).toMatch(/^serial_\d+$/);
        expect(ws.createPort(port).path).toBe(first.path);
        expect(ws.createPort(makeFakePort()).path).not.toBe(first.path);

        getPortsResult = [port];
        expect((await ws.getDevices()).map((device) => device.path)).toEqual([first.path]);
    });

    it("removedDevice event carries the stable path of the removed object only", async () => {
        const portA = makeFakePort();
        const portB = makeFakePort();
        const [pathA, pathB] = await listPorts(ws, portA, portB);

        const removed: string[] = [];
        ws.addEventListener("removedDevice", (e) => removed.push((e as CustomEvent<{ path: string }>).detail.path));

        ws.handleRemovedDevice(portA);

        expect(removed).toEqual([pathA]);
        expect(removed).not.toContain(pathB);
        // B stays in the list with its own id.
        expect(ws.getNativePort(pathA)).toBeUndefined();
        expect(ws.getNativePort(pathB)).toBe(portB);
    });

    // A plug-in gives a burst of events. A disconnect of a port that the list does not hold sends nothing.
    it("sends no removedDevice event for a port that is not in the list", async () => {
        const listed = makeFakePort();
        const [path] = await listPorts(ws, listed);

        const removed: unknown[] = [];
        ws.addEventListener("removedDevice", (e) => removed.push((e as CustomEvent).detail));

        ws.handleRemovedDevice(makeFakePort());

        expect(removed).toEqual([]);
        expect(ws.getNativePort(path)).toBe(listed);
    });

    // getPorts() calls can end in any order. An older call must not put back an old list.
    it("does not let a slow refresh replace a newer device list", async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));

        const older = makeFakePort();
        const newer = makeFakePort();
        let resolveSlow: ((ports: WebSerialPort[]) => void) | undefined;
        vi.mocked(serialApi().getPorts)
            .mockImplementationOnce(() => new Promise((resolve) => (resolveSlow = resolve)))
            .mockImplementationOnce(async () => [newer]);

        const slow = ws.loadDevices();
        await ws.loadDevices();
        const newerPath = ws.createPort(newer).path;
        const olderPath = ws.createPort(older).path;

        expect(ws.getNativePort(newerPath)).toBe(newer);

        resolveSlow?.([older]);
        await slow;

        expect(ws.getNativePort(newerPath)).toBe(newer);
        expect(ws.getNativePort(olderPath)).toBeUndefined();
    });

    it("connect() resolves the live SerialPort via the stable id and sets connectionId to it", async () => {
        const portA = makeFakePort();
        const portB = makeFakePort();
        const [, pathB] = await listPorts(ws, portA, portB);
        expect(ws.connectionId).toBeNull();

        const ok = await ws.connect(pathB, { baudRate: 115200 });

        expect(ok).toBe(true);
        expect(ws.port).toBe(portB);
        expect(ws.connectionId).toBe(pathB);
        expect(portB.open).toHaveBeenCalledTimes(1);
        expect(portA.open).not.toHaveBeenCalled();

        await ws.disconnect();
        expect(ws.connectionId).toBeNull();
    });

    it("releases the reader lock when the read loop ends", async () => {
        const port = makeFakePort();
        const reader = { read: vi.fn().mockResolvedValue({ done: true }), cancel: vi.fn(), releaseLock: vi.fn() };
        Object.defineProperty(port, "readable", { get: () => ({ getReader: () => reader }) });
        const [path] = await listPorts(ws, port);

        await ws.connect(path, { baudRate: 115200 });
        await vi.waitFor(() => expect(reader.releaseLock).toHaveBeenCalled());

        await ws.disconnect();
        // A cancel of a released reader throws a TypeError, so the close does not cancel it.
        expect(reader.cancel).not.toHaveBeenCalled();
    });

    it("cancels the reader on close while the read loop waits for data", async () => {
        const port = makeFakePort();
        // As a real reader: cancel() ends the pending read with { done: true }.
        let endRead: (result: ReadableStreamReadResult<Uint8Array>) => void = () => {};
        const reader = {
            read: vi.fn(
                () =>
                    new Promise<ReadableStreamReadResult<Uint8Array>>((resolve) => {
                        endRead = resolve;
                    }),
            ),
            cancel: vi.fn(async () => {
                endRead({ done: true, value: undefined });
            }),
            releaseLock: vi.fn(),
        };
        Object.defineProperty(port, "readable", { get: () => ({ getReader: () => reader }) });
        const [path] = await listPorts(ws, port);

        await ws.connect(path, { baudRate: 115200 });
        await vi.waitFor(() => expect(reader.read).toHaveBeenCalled());
        await ws.disconnect();

        expect(reader.cancel).toHaveBeenCalledTimes(1);
        expect(reader.releaseLock).toHaveBeenCalledTimes(1);
        // The port can close only when its readable stream has no lock.
        expect(reader.releaseLock.mock.invocationCallOrder[0]).toBeLessThan(
            vi.mocked(port.close).mock.invocationCallOrder[0],
        );
    });

    it("waits for the read loop to release the reader before it closes the port", async () => {
        const port = makeFakePort();
        // The pending read ends some time after cancel() resolves.
        let endRead: (result: ReadableStreamReadResult<Uint8Array>) => void = () => {};
        const reader = {
            read: vi.fn(
                () =>
                    new Promise<ReadableStreamReadResult<Uint8Array>>((resolve) => {
                        endRead = resolve;
                    }),
            ),
            cancel: vi.fn(async () => {
                setTimeout(() => endRead({ done: true, value: undefined }), 20);
            }),
            releaseLock: vi.fn(),
        };
        Object.defineProperty(port, "readable", { get: () => ({ getReader: () => reader }) });
        const [path] = await listPorts(ws, port);

        await ws.connect(path, { baudRate: 115200 });
        await vi.waitFor(() => expect(reader.read).toHaveBeenCalled());
        await ws.disconnect();

        expect(reader.releaseLock).toHaveBeenCalledTimes(1);
        expect(port.close).toHaveBeenCalledTimes(1);
        expect(reader.releaseLock.mock.invocationCallOrder[0]).toBeLessThan(
            vi.mocked(port.close).mock.invocationCallOrder[0],
        );
    });
});

describe("WebSerial device list", () => {
    it("sends addedDevice and removedDevice once each, with the path", async () => {
        const port = makeFakePort();
        const events: string[] = [];
        ws.addEventListener("addedDevice", (e) =>
            events.push(`added ${(e as CustomEvent<{ path: string }>).detail.path}`),
        );
        ws.addEventListener("removedDevice", (e) =>
            events.push(`removed ${(e as CustomEvent<{ path: string }>).detail.path}`),
        );

        const { path } = ws.handleNewDevice(port);
        ws.handleRemovedDevice(port);
        ws.handleRemovedDevice(port);

        expect(events).toEqual([`added ${path}`, `removed ${path}`]);
    });

    it("a permission grant for a listed port returns its entry and sends no addedDevice", async () => {
        const port = makeFakePort();
        const [path] = await listPorts(ws, port);
        vi.mocked(
            (serialApi() as unknown as { requestPort: () => Promise<WebSerialPort> }).requestPort,
        ).mockResolvedValue(port);
        const added = vi.fn();
        ws.addEventListener("addedDevice", added);

        const granted = await ws.requestPermissionDevice();

        expect(granted).toMatchObject({ path, displayName: "Betaflight CP210", vendorId: 0x10c4, productId: 0xea60 });
        expect(added).not.toHaveBeenCalled();
    });
});

// The STM32 serial bootloader needs even parity.
describe("WebSerial line options", () => {
    it("maps the configurator options to the Web Serial names and values", async () => {
        const { webSerialOpenOptions } = await import("../../src/js/protocols/WebSerial");

        expect(webSerialOpenOptions({ baudRate: 115200, parityBit: "even", stopBits: "one" })).toEqual({
            baudRate: 115200,
            parity: "even",
            stopBits: 1,
        });
        expect(webSerialOpenOptions({ baudRate: 57600, stopBits: "two" })).toEqual({ baudRate: 57600, stopBits: 2 });
        expect(webSerialOpenOptions({ baudRate: 115200 })).toEqual({ baudRate: 115200 });
    });

    it("refuses a parity or a stop-bits value that Web Serial cannot use", async () => {
        const { webSerialOpenOptions } = await import("../../src/js/protocols/WebSerial");

        expect(() => webSerialOpenOptions({ baudRate: 115200, stopBits: "1.5" })).toThrow(/1\.5 stop bits/);
        expect(() => webSerialOpenOptions({ baudRate: 115200, parityBit: "mark" })).toThrow(/parity: mark/);
    });

    it("connect() opens the port with the mapped options", async () => {
        const port = makeFakePort();
        const [path] = await listPorts(ws, port);

        const ok = await ws.connect(path, { baudRate: 115200, parityBit: "even", stopBits: "one" });

        expect(ok).toBe(true);
        expect(port.open).toHaveBeenCalledWith({ baudRate: 115200, parity: "even", stopBits: 1 });
        await ws.disconnect();
    });

    it("connect() fails without an open when a stop-bits value is not valid", async () => {
        const port = makeFakePort();
        const [path] = await listPorts(ws, port);
        vi.spyOn(console, "error").mockImplementation(() => {});

        const ok = await ws.connect(path, { baudRate: 115200, stopBits: "1.5" });

        expect(ok).toBe(false);
        expect(port.open).not.toHaveBeenCalled();
        vi.restoreAllMocks();
    });
});
