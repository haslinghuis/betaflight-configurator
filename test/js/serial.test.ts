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

// Force the Tauri shell so the protocol list registers both the Rust-backed raw-TCP
// slot and the WebSocket slot — the case the ws/wss vs tcp routing fix is about.
// Mutable so later blocks can pin other platforms' slot tables.
const platform = vi.hoisted(() => ({
    isTauri: true,
    isTauriMacOS: false,
    webBluetooth: true,
    webSerial: true,
}));

// The platform registry (src/js/platform.ts) reads these to choose the slots.
vi.mock("../../src/js/utils/checkCompatibility", () => ({
    isAndroid: () => false,
    isTauri: () => platform.isTauri,
    isTauriMacOS: () => platform.isTauriMacOS,
    hasWebSerial: () => platform.webSerial,
    hasWebBluetooth: () => platform.webBluetooth,
    hasWebUsb: () => true,
}));

// Replace each protocol with a tiny EventTarget stub so construction is side-effect free
// and instances are identifiable by class name.
const stub = (tag: string, capabilities: Record<string, boolean> = {}) =>
    ({
        [tag]: class extends EventTarget {
            readonly capabilities = {
                rawTcp: false,
                permissionPrompt: false,
                serialOptions: false,
                backupSupported: false,
                nativePort: false,
                ...capabilities,
            };
        },
    })[tag];

vi.mock("../../src/js/protocols/WebSerial", () => ({ default: stub("WebSerial") }));
vi.mock("../../src/js/protocols/WebBluetooth", () => ({ default: stub("WebBluetooth") }));
vi.mock("../../src/js/protocols/WebSocket", () => ({ default: stub("Websocket") }));
vi.mock("../../src/js/protocols/VirtualSerial", () => ({ default: stub("VirtualSerial") }));
vi.mock("../../src/js/protocols/CapacitorSerial", () => ({ default: stub("CapacitorSerial") }));
vi.mock("../../src/js/protocols/CapacitorBle", () => ({ default: stub("CapacitorBle") }));
vi.mock("../../src/js/protocols/CapacitorTcp", () => ({ default: stub("CapacitorTcp", { rawTcp: true }) }));
vi.mock("../../src/js/protocols/TauriSerial", () => ({ default: stub("TauriSerial") }));
vi.mock("../../src/js/protocols/TauriTcp", () => ({ default: stub("TauriTcp", { rawTcp: true }) }));
vi.mock("../../src/js/protocols/TauriBle", () => ({ default: stub("TauriBle") }));

let serial: typeof import("../../src/js/serial").serial;
type SerialProtocol = import("../../src/js/serial").SerialProtocol;

type ConnectableAddress = import("../../src/js/device_address").ConnectableAddress;

/** A manual target, as the device store resolves it. */
const manual = (target: string): ConnectableAddress => ({ type: "manual", target });
const listedSerial = (id: string): ConnectableAddress => ({ type: "serial", id });
const listedBle = (id: string): ConnectableAddress => ({ type: "bluetooth", id });
const VIRTUAL: ConnectableAddress = { type: "virtual", apiVersion: "1.46.0" };

/** The class name of the transport an address routes to, or undefined for a missing slot. */
const slot = (address: ConnectableAddress): string | undefined => serial.selectProtocol(address)?.constructor.name;

/**
 * Rebuilds the serial singleton on the given platform. It builds its slot table at module load,
 * so the modules have to be reset for a changed platform to take effect.
 * @param {{macos?: boolean, tauri?: boolean, webBluetooth?: boolean, webSerial?: boolean}} on -
 *   the platform to report. `tauri`, `webBluetooth` and `webSerial` default to true (Tauri on
 *   Windows, or a Chromium browser); `macos` defaults to false.
 * @returns {void}
 */
function usePlatform(on: { macos?: boolean; tauri?: boolean; webBluetooth?: boolean; webSerial?: boolean } = {}): void {
    beforeEach(async () => {
        platform.isTauri = on.tauri ?? true;
        platform.isTauriMacOS = on.macos ?? false;
        platform.webBluetooth = on.webBluetooth ?? true;
        platform.webSerial = on.webSerial ?? true;
        vi.resetModules();
        ({ serial } = await import("../../src/js/serial"));
    });
}

describe("serial.selectProtocol — Tauri transport routing", () => {
    usePlatform();

    it("routes wss:// to the WebSocket protocol, not raw TCP", () => {
        expect(slot(manual("wss://example.com:5761"))).toBe("Websocket");
    });

    it("routes ws:// to the WebSocket protocol", () => {
        expect(slot(manual("ws://10.1.1.208:5761"))).toBe("Websocket");
    });

    it("routes an mDNS host name that contains an underscore to the WebSocket protocol", () => {
        expect(slot(manual("ws://elrs_rx.local"))).toBe("Websocket");
        expect(slot(manual("ws://elrs_rx.local:81/serial"))).toBe("Websocket");
    });

    it("routes a bracketed IPv6 host to the WebSocket protocol", () => {
        expect(slot(manual("ws://[fe80::1]"))).toBe("Websocket");
        expect(slot(manual("ws://[fe80::1]:81/serial"))).toBe("Websocket");
    });

    it("routes raw tcp:// to the Rust-backed TauriTcp protocol", () => {
        expect(slot(manual("tcp://192.168.0.10:5761"))).toBe("TauriTcp");
        expect(slot(manual("tcp://elrs_rx.local:5761"))).toBe("TauriTcp");
        expect(slot(manual("tcp://[fe80::1]:5761"))).toBe("TauriTcp");
    });

    it("routes a manual serial path to the native serial transport", () => {
        expect(slot(manual("/dev/rfcomm0"))).toBe("TauriSerial");
    });

    it("routes a listed serial device to the native serial transport", () => {
        expect(slot(listedSerial("/dev/ttyACM0"))).toBe("TauriSerial");
    });

    it("routes a listed network bridge by its URL, and never to serial", () => {
        expect(slot({ type: "tcp", id: "ws://10.0.0.1:81" })).toBe("Websocket");
        expect(slot({ type: "tcp", id: "tcp://10.0.0.1:5761" })).toBe("TauriTcp");
        expect(slot({ type: "tcp", id: "bridge-1" })).toBe("TauriTcp");
    });

    // A manual target is a string from the user, a bookmark or a link. Whatever it says, it may
    // only reach the serial or a network transport.
    it.each(["virtual", "bluetooth-x", "bluetooth_AA:BB:CC:DD:EE:FF", "usb_1"])(
        "routes a manual target of %s to serial, never virtual or Bluetooth",
        (target) => {
            expect(slot(manual(target))).toBe("TauriSerial");
        },
    );

    it("routes the virtual address to the virtual transport", () => {
        expect(slot(VIRTUAL)).toBe("VirtualSerial");
    });
});

describe("serial protocol slots — Tauri macOS", () => {
    usePlatform({ macos: true, webBluetooth: false });

    it("uses the native BLE transport, since WKWebView has no Web Bluetooth", () => {
        expect(slot(listedBle("bluetooth_1B2C3D4E"))).toBe("TauriBle");
    });

    it("keeps the native serial transport", () => {
        expect(slot(listedSerial("/dev/cu.usbmodem1"))).toBe("TauriSerial");
    });
});

describe("serial protocol slots — Tauri Windows", () => {
    usePlatform();

    it("keeps WebView2's Web Bluetooth", () => {
        expect(slot(listedBle("bluetooth_AA:BB:CC:DD:EE:FF"))).toBe("WebBluetooth");
    });
});

// WebKitGTK has no Web Bluetooth, and the native BLE plugin is built for macOS only.
describe("serial protocol slots — Tauri Linux", () => {
    usePlatform({ webBluetooth: false });

    it("has no Bluetooth transport", () => {
        expect(slot(listedBle("bluetooth_AA:BB:CC:DD:EE:FF"))).toBeUndefined();
        expect(serial.capabilitiesOf("bluetooth").permissionPrompt).toBe(false);
    });

    it("keeps the native serial transport", () => {
        expect(slot(listedSerial("/dev/ttyACM0"))).toBe("TauriSerial");
    });
});

describe("serial.protocol — the connection type, not the transport class", () => {
    /** Makes the transport an address routes to the active one, as connect() does. */
    const activate = (address: ConnectableAddress): void => {
        serial._protocol = serial.selectProtocol(address);
    };

    describe("in a Tauri shell", () => {
        usePlatform();

        it("is null before any connection", () => {
            expect(serial.protocol).toBeNull();
        });

        it.each([
            [listedSerial("/dev/ttyACM0"), "serial"],
            [listedBle("bluetooth_AA:BB:CC:DD:EE:FF"), "bluetooth"],
            [manual("tcp://10.1.1.208:5761"), "tcp"],
            [VIRTUAL, "virtual"],
        ])("reports %o as %s", (address, expected) => {
            activate(address);
            expect(serial.protocol).toBe(expected);
        });

        // Tauri registers WebSocket in its own slot; it is still a network link.
        it("reports a ws:// connection as tcp", () => {
            activate(manual("ws://localhost:5761"));
            expect(serial._protocol?.constructor.name).toBe("Websocket");
            expect(serial.protocol).toBe("tcp");
        });
    });

    describe("in a browser", () => {
        usePlatform({ tauri: false });

        it("reports the WebSocket transport in the tcp slot as tcp", () => {
            activate(manual("ws://localhost:5761"));
            expect(serial.protocol).toBe("tcp");
        });

        it("reports Web Bluetooth as bluetooth", () => {
            activate(listedBle("bluetooth_1"));
            expect(serial.protocol).toBe("bluetooth");
        });
    });
});

describe("serial.canOpen — which manual targets a platform understands", () => {
    describe("in a browser", () => {
        usePlatform({ tauri: false });

        // The web shell's "tcp" slot is a WebSocket, which rejects the scheme outright, so
        // offering a saved tcp:// target would only ever produce a failed connection.
        it("rejects a raw tcp:// target, whatever case it is written in", () => {
            expect(serial.canOpen("tcp://192.168.4.1:5761")).toBe(false);
            expect(serial.canOpen("TCP://192.168.4.1:5761")).toBe(false);
        });

        it("accepts ws://, wss:// and the addresses that route to serial", () => {
            expect(serial.canOpen("ws://127.0.0.1:6761")).toBe(true);
            expect(serial.canOpen("wss://quad.local")).toBe(true);
            expect(serial.canOpen("/dev/ttyUSB0")).toBe(true);
        });

        it("treats a missing or non-string target as nothing to reject", () => {
            expect(serial.canOpen("")).toBe(true);
            // A caller in JavaScript can still pass undefined.
            expect(serial.canOpen(undefined as unknown as string)).toBe(true);
        });
    });

    // Firefox and Safari: no Web Serial, so no serial slot.
    describe("in a browser without Web Serial", () => {
        usePlatform({ tauri: false, webSerial: false });

        it("rejects a target that routes to the missing serial slot", () => {
            expect(serial.canOpen("COM3")).toBe(false);
            expect(serial.canOpen("/dev/ttyUSB0")).toBe(false);
            expect(serial.canOpen("192.168.4.1")).toBe(false);
        });

        it("accepts a WebSocket target", () => {
            expect(serial.canOpen("ws://192.168.4.1")).toBe(true);
        });
    });

    describe("in a Tauri shell", () => {
        usePlatform();

        it("accepts a raw tcp:// target, which has a real transport here", () => {
            expect(serial.canOpen("tcp://192.168.4.1:5761")).toBe(true);
        });
    });
});

describe("serial.capabilitiesOf — what the transport for a target can do", () => {
    describe("in a browser", () => {
        usePlatform({ tauri: false });

        it("reads the capabilities of the transport an address routes to", () => {
            expect(serial.capabilitiesOf(manual("tcp://192.168.4.1:5761")).rawTcp).toBe(false);
        });

        it("reads the capabilities of a slot by name", () => {
            expect(serial.capabilitiesOf("tcp").rawTcp).toBe(false);
        });

        it("reports no capabilities for a slot that does not exist", () => {
            expect(serial.capabilitiesOf("nothing" as never)).toEqual({
                rawTcp: false,
                permissionPrompt: false,
                serialOptions: false,
                backupSupported: false,
                nativePort: false,
            });
        });
    });

    describe("in a Tauri shell", () => {
        usePlatform();

        it("reads the capabilities of the transport an address routes to", () => {
            expect(serial.capabilitiesOf(manual("tcp://192.168.4.1:5761")).rawTcp).toBe(true);
        });

        it("reads the capabilities of a slot by name", () => {
            expect(serial.capabilitiesOf("tcp").rawTcp).toBe(true);
        });
    });
});

describe("serial.requestPermissionDevice — only transports with a prompt are asked", () => {
    usePlatform();

    it("returns null and does not ask a transport without a permission prompt", async () => {
        const transport = serial._instance("virtual") as SerialProtocol;
        const prompt = vi.fn(async () => null);
        transport.requestPermissionDevice = prompt;
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        await expect(serial.requestPermissionDevice(false, "virtual")).resolves.toBeNull();

        expect(prompt).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledTimes(1);
        vi.restoreAllMocks();
    });

    it("asks a transport that has a permission prompt", async () => {
        const transport = serial._instance("serial") as SerialProtocol;
        Object.assign(transport, { capabilities: { ...transport.capabilities, permissionPrompt: true } });
        const device = { path: "/dev/ttyACM0", displayName: "FC" };
        transport.requestPermissionDevice = vi.fn(async () => device);

        await expect(serial.requestPermissionDevice(true, "serial")).resolves.toBe(device);
        expect(transport.requestPermissionDevice).toHaveBeenCalledWith(true);
    });
});

describe("serial.shouldBypassCrc — the checksum rule comes from the connected transport", () => {
    usePlatform();

    /** Makes a fake transport the active one, as connect() does. */
    const activate = (transport: Partial<SerialProtocol>): void => {
        serial._protocol = transport as SerialProtocol;
    };

    it("never bypasses before any connection", () => {
        serial._protocol = undefined;
        expect(serial.shouldBypassCrc(0xff, 0x12)).toBe(false);
    });

    it("asks the connected transport, with the received and the computed checksum", () => {
        const rule = vi.fn(() => true);
        activate({ connected: true, shouldBypassCrc: rule });

        expect(serial.shouldBypassCrc(0xff, 0x12)).toBe(true);
        expect(rule).toHaveBeenCalledWith(0xff, 0x12);
    });

    it("passes on the transport's refusal", () => {
        activate({ connected: true, shouldBypassCrc: () => false });
        expect(serial.shouldBypassCrc(0xff, 0x12)).toBe(false);
    });

    it("never bypasses for a transport that keeps the default rule", async () => {
        const { SerialTransport } = await import("../../src/js/protocols/SerialTransport");
        const transport = new (class extends SerialTransport {})();
        transport.connected = true;
        activate(transport as unknown as SerialProtocol);

        expect(serial.shouldBypassCrc(0xff, 0x12)).toBe(false);
    });

    // CapacitorBle checks the device but not the link; the facade covers every transport.
    it("never bypasses once the transport is disconnected", () => {
        const rule = vi.fn(() => true);
        activate({ connected: false, shouldBypassCrc: rule });

        expect(serial.shouldBypassCrc(0xff, 0x12)).toBe(false);
        expect(rule).not.toHaveBeenCalled();
    });
});

describe("serial traffic counters — read from the current transport", () => {
    usePlatform();

    afterEach(() => {
        serial._protocol = undefined;
    });

    it("reports 0 before any connection", () => {
        serial._protocol = undefined;
        expect([serial.bitrate, serial.bytesReceived, serial.bytesSent]).toEqual([0, 0, 0]);
    });

    it("reports the counters of the current transport", () => {
        serial._protocol = { bitrate: 115200, bytesReceived: 12, bytesSent: 34 } as SerialProtocol;
        expect([serial.bitrate, serial.bytesReceived, serial.bytesSent]).toEqual([115200, 12, 34]);
    });
});

describe("serial.connect and takeNativePort — opened with the address's path", () => {
    usePlatform();

    /** The registered transport in a slot, given a connect/handover surface for the test. */
    const transportIn = (name: string) => {
        const instance = serial._protocols.find((p) => p.name === name)!.instance as SerialProtocol & {
            connect: ReturnType<typeof vi.fn>;
        };
        instance.connect = vi.fn(async () => true);
        return instance;
    };

    it("opens a manual target with the target, and a listed device with its id", async () => {
        const serialSlot = transportIn("serial");
        const tcpSlot = transportIn("tcp");

        await serial.connect({ type: "manual", target: "/dev/rfcomm0" }, { baudRate: 115200 });
        await serial.connect({ type: "manual", target: "tcp://10.0.0.1:5761" });
        await serial.connect({ type: "serial", id: "/dev/ttyACM0" });

        expect(serialSlot.connect).toHaveBeenNthCalledWith(1, "/dev/rfcomm0", { baudRate: 115200 });
        expect(tcpSlot.connect).toHaveBeenCalledWith("tcp://10.0.0.1:5761", undefined);
        expect(serialSlot.connect).toHaveBeenNthCalledWith(2, "/dev/ttyACM0", undefined);
    });

    it("hands over the native port, closing the transport's own connection first", async () => {
        const serialSlot = transportIn("serial");
        const nativePort = { readable: null };
        const steps: string[] = [];
        const disconnect = vi.fn(async () => {
            steps.push("disconnect");
            return true;
        });
        const waitForClose = vi.fn(async () => {
            steps.push("waitForClose");
        });
        Object.assign(serialSlot, {
            connected: true,
            disconnect,
            waitForClose,
            getNativePort: vi.fn(() => nativePort),
        });

        await expect(serial.takeNativePort({ type: "serial", id: "serial_0" })).resolves.toBe(nativePort);
        expect(serialSlot.getNativePort).toHaveBeenCalledWith("serial_0");
        // The tool opens the port itself, so the close must have ended.
        expect(steps).toEqual(["disconnect", "waitForClose"]);
    });

    it("is the link that the leases of the connection manager open", async () => {
        const serialSlot = transportIn("serial");
        // The same module instances as the facade (usePlatform resets the modules).
        const { getConnectionManager } = await import("../../src/stores/connectionInstances");
        const lease = getConnectionManager().acquireOperation("flash")!;

        await lease.connect({ type: "serial", id: "/dev/ttyACM0" }, { baudRate: 115200 });

        expect(serialSlot.connect).toHaveBeenCalledWith("/dev/ttyACM0", { baudRate: 115200 });
        lease.release();
    });

    it("reports a connect that a lease refuses as a failed open", async () => {
        const serialSlot = transportIn("serial");
        const { getConnectionManager } = await import("../../src/stores/connectionInstances");
        const lease = getConnectionManager().acquireOperation("flash")!;
        lease.release();
        const onConnect = vi.fn();
        serial.addEventListener("connect", onConnect);

        await expect(lease.connect({ type: "serial", id: "/dev/ttyACM0" })).resolves.toBe(false);

        expect(serialSlot.connect).not.toHaveBeenCalled();
        expect(onConnect).toHaveBeenCalledWith(expect.objectContaining({ detail: false }));
        serial.removeEventListener("connect", onConnect);
    });

    it("hands over nothing, and closes nothing, for an address without a native port", async () => {
        const serialSlot = transportIn("serial");
        const disconnect = vi.fn(async () => true);
        Object.assign(serialSlot, { connected: true, disconnect, getNativePort: vi.fn(() => undefined) });

        await expect(serial.takeNativePort({ type: "serial", id: "serial_9" })).resolves.toBeUndefined();
        expect(disconnect).not.toHaveBeenCalled();
    });
});

describe("serial.connect — an address this platform has no transport for", () => {
    usePlatform({ tauri: false, webSerial: false });

    // The connection session waits for the "connect" event, so the failure must come as one, at once.
    it("fails at once with a connect event, and does not throw", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const events: unknown[] = [];
        const listener = (event: Event) => events.push((event as CustomEvent).detail);
        serial.addEventListener("connect", listener);
        const callback = vi.fn();

        try {
            await expect(serial.connect(manual("COM3"), undefined, callback)).resolves.toBe(false);
        } finally {
            serial.removeEventListener("connect", listener);
            vi.restoreAllMocks();
        }

        expect(events).toEqual([false]);
        expect(callback).toHaveBeenCalledWith(false);
    });
});
