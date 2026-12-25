import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TauriSerialConnectionInfo } from "../../src/js/protocols/TauriSerial";

// tauri-plugin-serialplugin 3.x reads the port on a thread that holds the port lock. A write can
// fail with "serial port lock timeout" before it sends a byte, so the transport sends it again once.

/** The plugin's `invoke`: a command name and its arguments. */
type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

/** The stand-in for a plugin Channel; the transport assigns `onmessage`, the tests call it. */
interface FakeChannel {
    onmessage: (message: unknown) => void;
}

const invoke = vi.hoisted(() => vi.fn<Invoke>());

/** Every Channel the transport constructed, newest last. */
const channels = vi.hoisted((): FakeChannel[] => []);

vi.mock("@tauri-apps/api/core", () => ({
    invoke,
    Channel: class implements FakeChannel {
        onmessage: (message: unknown) => void;

        constructor() {
            this.onmessage = () => {};
            channels.push(this);
        }
    },
}));

vi.mock("../../src/js/protocols/devices", () => ({
    serialDevices: [{ vendorId: 0x0483, productId: 0x5740 }],
    vendorIdNames: { 0x2e3c: "AT32", 0x0483: "STM32" },
}));

vi.mock("../../src/stores/appInfo", () => ({
    useAppInfoStore: () => ({ operatingSystem: "Linux" }),
}));

const { default: TauriSerial } = await import("../../src/js/protocols/TauriSerial");

type TauriSerialInstance = InstanceType<typeof TauriSerial>;

/** A plugin `available_ports` map: port records by path. */
type PortsMap = Record<string, Record<string, unknown>>;

/** The paths of the ports the transport lists. */
const listedPaths = (serial: TauriSerialInstance) => serial.ports.map((port) => port.path);

const LOCK_TIMEOUT = "serial port lock timeout after 250 ms";
const PORT = "/dev/ttyACM0";

/**
 * Queue outcomes for write_binary only. The constructor starts device
 * monitoring, which issues its own invokes, so call-order mocking would hand
 * the port-poll a write's result. The last outcome repeats.
 */
function mockWrites(...outcomes: (string | number)[]) {
    mockWritesWithPorts({ [PORT]: { type: "Usb", vid: "1155", pid: "22336" } }, ...outcomes);
}

/** mockWrites with an explicit `available_ports` map, e.g. {} for a port that left the bus. */
function mockWritesWithPorts(ports: PortsMap, ...outcomes: (string | number)[]) {
    let call = 0;
    invoke.mockImplementation((cmd: string) => {
        if (cmd !== "plugin:serialplugin|write_binary") {
            return Promise.resolve(cmd === "plugin:serialplugin|available_ports" ? ports : undefined);
        }
        const outcome = outcomes[Math.min(call++, outcomes.length - 1)];
        return typeof outcome === "string" ? Promise.reject(outcome) : Promise.resolve(outcome);
    });
}

/** A TauriSerial already past connect(), with no read or monitor loop running. */
function connectedSerial() {
    const serial = new TauriSerial();
    serial.connected = true;
    serial.connectionId = PORT;
    serial.connectionInfo = { connectionId: PORT, bitrate: 115200 } as TauriSerialConnectionInfo;
    return serial;
}

const writeCalls = () => invoke.mock.calls.filter(([cmd]) => cmd === "plugin:serialplugin|write_binary");

const commands = () => invoke.mock.calls.map(([cmd]) => cmd);
const argsFor = (cmd: string) => invoke.mock.calls.find(([name]) => name === cmd)?.[1];

/** The most recently constructed Channel — the one the call under test just handed the plugin. */
const lastChannel = (): FakeChannel => {
    const channel = channels.at(-1);
    if (!channel) {
        throw new Error("no Channel was constructed");
    }
    return channel;
};

/**
 * Resolve every command as if PORT were present and openable. `watch` and
 * `watch_ports` resolve to channel ids, which the transport stores to unwatch.
 */
function mockPresentPort() {
    invoke.mockImplementation((cmd: string) => {
        if (cmd === "plugin:serialplugin|available_ports") {
            return Promise.resolve({ [PORT]: { type: "Usb", vid: "1155", pid: "22336" } });
        }
        if (cmd === "plugin:serialplugin|watch" || cmd === "plugin:serialplugin|watch_ports") {
            return Promise.resolve(1);
        }
        return Promise.resolve(undefined);
    });
}

describe("TauriSerial write lock timeout", () => {
    // A fatal error starts disconnect() without await. afterEach waits for it, so that its logs
    // come before vitest closes the worker.
    let pendingDisconnects: Set<Promise<unknown>>;

    beforeEach(() => {
        pendingDisconnects = new Set();
        invoke.mockReset();
        channels.length = 0;
        vi.spyOn(TauriSerial.prototype, "startDeviceMonitoring").mockResolvedValue();
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
        const original = TauriSerial.prototype.disconnect;
        vi.spyOn(TauriSerial.prototype, "disconnect").mockImplementation(function (
            this: TauriSerialInstance,
            ...args: []
        ) {
            const result = original.apply(this, args);
            pendingDisconnects.add(result);
            result.finally(() => pendingDisconnects.delete(result));
            return result;
        });
    });

    afterEach(async () => {
        await Promise.allSettled(pendingDisconnects);
        vi.restoreAllMocks();
    });

    it("resends the chunk once and reports the full length", async () => {
        mockWrites(LOCK_TIMEOUT, 4);
        const serial = connectedSerial();
        const callback = vi.fn();

        const result = await serial.send(new Uint8Array([1, 2, 3, 4]), callback);

        expect(result).toEqual({ bytesSent: 4 });
        expect(callback).toHaveBeenCalledWith({ bytesSent: 4 });
        expect(writeCalls()).toHaveLength(2);
        expect(writeCalls()[1][1]).toEqual({ path: PORT, value: [1, 2, 3, 4] });
        expect(serial.transmitting).toBe(false);
    });

    it("gives up after one retry rather than looping", async () => {
        mockWrites(LOCK_TIMEOUT);
        const serial = connectedSerial();

        const result = await serial.send(new Uint8Array([1, 2, 3]));

        expect(result).toEqual({ bytesSent: 0 });
        expect(writeCalls()).toHaveLength(2);
        expect(serial.connected).toBe(true);
    });

    it("does not retry an unrelated write error", async () => {
        mockWrites("Failed to write binary data: Input/output error");
        const serial = connectedSerial();

        const result = await serial.send(new Uint8Array([1, 2, 3]));

        expect(result).toEqual({ bytesSent: 0 });
        expect(writeCalls()).toHaveLength(1);
        expect(serial.connected).toBe(true);
    });

    it("tears the connection down once the plugin has dropped the port", async () => {
        mockWrites("Port '/dev/ttyACM0' not found");
        const serial = connectedSerial();

        const result = await serial.send(new Uint8Array([1, 2, 3]));

        expect(result).toEqual({ bytesSent: 0 });
        expect(serial.connected).toBe(false);
    });

    it("tears the connection down on an unrecognised write error once the port is no longer listed", async () => {
        // Windows reports a removed USB CDC device with errors that no message match covers.
        mockWritesWithPorts({}, "Failed to write binary data: Access is denied. (os error 5)");
        const serial = connectedSerial();

        const result = await serial.send(new Uint8Array([1, 2, 3]));

        expect(result).toEqual({ bytesSent: 0 });
        expect(commands()).toContain("plugin:serialplugin|available_ports");
        expect(serial.connected).toBe(false);
    });

    it("still tears the connection down on a broken pipe", async () => {
        mockWrites("Serial port disconnected: Broken pipe");
        const serial = connectedSerial();

        const result = await serial.send(new Uint8Array([1, 2, 3]));

        expect(result).toEqual({ bytesSent: 0 });
        expect(writeCalls()).toHaveLength(1);
        expect(serial.connected).toBe(false);
    });

    it("retries only the failing chunk in batch write mode", async () => {
        // AT32 on macOS writes in 63-byte chunks.
        mockWrites(63, LOCK_TIMEOUT, 63);
        const serial = connectedSerial();
        serial.isNeedBatchWrite = true;

        const result = await serial.send(new Uint8Array(126).fill(7));

        expect(result).toEqual({ bytesSent: 126 });
        expect(writeCalls()).toHaveLength(3);
        expect(writeCalls()[1][1]?.value).toBeDefined();
        expect(writeCalls()[1][1]?.value).toEqual(writeCalls()[2][1]?.value);
    });

    it("does not resend into a new session after a disconnect and reconnect", async () => {
        const serial = connectedSerial();
        invoke.mockImplementation((cmd: string) => {
            if (cmd !== "plugin:serialplugin|write_binary") {
                return Promise.resolve(cmd === "plugin:serialplugin|available_ports" ? {} : undefined);
            }
            // While the plugin held the write, the user disconnected and
            // reconnected to the same path: a fresh session, same connectionId.
            serial.connectionInfo = { connectionId: PORT, bitrate: 115200 } as TauriSerialConnectionInfo;
            return Promise.reject(LOCK_TIMEOUT);
        });

        const result = await serial.send(new Uint8Array([1, 2, 3]));

        expect(result).toEqual({ bytesSent: 0 });
        expect(writeCalls()).toHaveLength(1);
    });
});

describe("TauriSerial port enumeration", () => {
    // The plugin gives the USB IDs as decimal strings.
    const STM32_VCP = { type: "Usb", manufacturer: "Betaflight", product: "SPEEDYBEEF405MINI" };

    beforeEach(() => {
        invoke.mockReset();
        channels.length = 0;
        vi.spyOn(TauriSerial.prototype, "startDeviceMonitoring").mockResolvedValue();
        vi.spyOn(console, "log").mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    /** Resolve available_ports with `portsMap` and return the filtered port list. */
    async function listPorts(portsMap: PortsMap) {
        invoke.mockImplementation((cmd: string) =>
            Promise.resolve(cmd === "plugin:serialplugin|available_ports" ? portsMap : undefined),
        );
        return new TauriSerial().getDevices();
    }

    it("parses the decimal IDs the plugin reports", async () => {
        const ports = await listPorts({ "/dev/ttyACM0": { ...STM32_VCP, vid: "1155", pid: "22336" } });

        expect(ports).toHaveLength(1);
        expect(ports[0]).toMatchObject({ path: "/dev/ttyACM0", vendorId: 0x0483, productId: 0x5740 });
    });

    it.each([
        ["unknown", { type: "Unknown", vid: "Unknown", pid: "Unknown" }],
        ["only partly numeric", { ...STM32_VCP, vid: "1155unknown", pid: "22336" }],
    ])("drops a port whose IDs are %s", async (_name, info) => {
        expect(await listPorts({ "/dev/ttyS0": info })).toEqual([]);
    });
});

describe("TauriSerial connect", () => {
    beforeEach(() => {
        invoke.mockReset();
        channels.length = 0;
        vi.spyOn(TauriSerial.prototype, "startDeviceMonitoring").mockResolvedValue();
        vi.spyOn(console, "log").mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("refuses to open a path the transport no longer lists", async () => {
        invoke.mockImplementation((cmd: string) =>
            Promise.resolve(cmd === "plugin:serialplugin|available_ports" ? {} : undefined),
        );
        const serial = new TauriSerial();

        const connected = await serial.connect(PORT, { baudRate: 115200 });

        expect(connected).toBe(false);
        expect(invoke.mock.calls.map(([cmd]) => cmd)).not.toContain("plugin:serialplugin|open");
        expect(serial.openRequested).toBe(false);
    });

    it("records the IDs and the serial number of the listed port in the connection info", async () => {
        mockPresentPort();
        const record = { type: "Usb", vid: "1155", pid: "22336", serial_number: "ABC" };
        const present = invoke.getMockImplementation()!;
        invoke.mockImplementation((cmd: string, args?: Record<string, unknown>) =>
            cmd === "plugin:serialplugin|available_ports" ? Promise.resolve({ [PORT]: record }) : present(cmd, args),
        );
        const serial = new TauriSerial();
        await serial.getDevices();

        await serial.connect(PORT, { baudRate: 115200 });

        expect(serial.connectionInfo).toMatchObject({ vendorId: 0x0483, productId: 0x5740, serialNumber: "ABC" });
    });

    // The plugin reads the Rust variant names ("Even", "One").
    it("opens with the parity and stop bits in the form that the plugin reads", async () => {
        mockPresentPort();
        const serial = new TauriSerial();

        const connected = await serial.connect(PORT, { baudRate: 115200, parityBit: "even", stopBits: "one" });

        expect(connected).toBe(true);
        expect(argsFor("plugin:serialplugin|open")).toEqual({
            path: PORT,
            baudRate: 115200,
            parity: "Even",
            stopBits: "One",
        });
    });

    it("opens without line options when the caller gives none", async () => {
        mockPresentPort();
        const serial = new TauriSerial();

        await serial.connect(PORT, { baudRate: 57600 });

        expect(argsFor("plugin:serialplugin|open")).toEqual({ path: PORT, baudRate: 57600 });
    });

    it("fails without an open when a line option has a value the plugin cannot use", async () => {
        mockPresentPort();
        vi.spyOn(console, "error").mockImplementation(() => {});
        const serial = new TauriSerial();

        const connected = await serial.connect(PORT, { baudRate: 115200, stopBits: "1.5" });

        expect(connected).toBe(false);
        expect(commands()).not.toContain("plugin:serialplugin|open");
        expect(serial.openRequested).toBe(false);
    });

    it("subscribes to the byte stream rather than polling for it", async () => {
        mockPresentPort();
        const serial = new TauriSerial();

        await serial.connect(PORT, { baudRate: 115200 });

        expect(commands()).not.toContain("plugin:serialplugin|read_binary");
        expect(argsFor("plugin:serialplugin|watch")).toMatchObject({
            path: PORT,
            // raw: the AT line router would decode the bytes as UTF-8. 0 ms: no batching delay.
            options: { raw: true, serialDataFlushIntervalMs: 0 },
        });
    });

    it("fails the connection when the byte stream will not start", async () => {
        invoke.mockImplementation((cmd: string) => {
            if (cmd === "plugin:serialplugin|available_ports") {
                return Promise.resolve({ [PORT]: { type: "Usb", vid: "1155", pid: "22336" } });
            }
            if (cmd === "plugin:serialplugin|watch") {
                return Promise.reject("watch already active");
            }
            return Promise.resolve(1);
        });
        const serial = new TauriSerial();
        const outcomes: boolean[] = [];
        serial.addEventListener("connect", (event) => outcomes.push((event as CustomEvent<boolean>).detail));

        const connected = await serial.connect(PORT, { baudRate: 115200 });

        expect(connected).toBe(false);
        expect(outcomes).toEqual([false]);
        expect(serial.connected).toBe(false);
        expect(serial.connectionId).toBeNull();
        expect(commands()).toContain("plugin:serialplugin|close");
    });

    it("suspends port enumeration for the life of the connection", async () => {
        mockPresentPort();
        const serial = new TauriSerial();
        const stop = vi.spyOn(serial, "stopDeviceMonitoring");

        await serial.connect(PORT, { baudRate: 115200 });

        expect(stop).toHaveBeenCalled();
    });

    it("resumes port enumeration after disconnecting", async () => {
        // The snapshot on subscribe reports a device that was removed while the port was open.
        mockPresentPort();
        const serial = new TauriSerial();
        await serial.connect(PORT, { baudRate: 115200 });
        vi.mocked(TauriSerial.prototype.startDeviceMonitoring).mockRestore();
        invoke.mockClear();

        await serial.disconnect();

        expect(commands()).toContain("plugin:serialplugin|watch_ports");
        expect(serial.portListChannelId).toBe(1);
    });
});

describe("TauriSerial receive", () => {
    beforeEach(() => {
        invoke.mockReset();
        channels.length = 0;
        vi.spyOn(TauriSerial.prototype, "startDeviceMonitoring").mockResolvedValue();
        vi.spyOn(console, "log").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    /** A connected TauriSerial plus the channel the plugin would push events on. */
    async function watched() {
        mockPresentPort();
        const serial = new TauriSerial();
        await serial.connect(PORT, { baudRate: 115200 });
        return { serial, channel: lastChannel() };
    }

    it("dispatches the bytes verbatim", async () => {
        // A NUL, whitespace, and bytes that are not valid UTF-8.
        const payload = [0x24, 0x4d, 0x3e, 0x00, 0x09, 0x0d, 0x0a, 0x20, 0xff, 0xfe];
        const { serial, channel } = await watched();
        const received: Uint8Array[] = [];
        serial.addEventListener("receive", (event) => received.push((event as CustomEvent<Uint8Array>).detail));

        channel.onmessage({ kind: "data", path: PORT, data: payload, size: payload.length });

        expect(received).toHaveLength(1);
        expect([...received[0]]).toEqual(payload);
    });

    it("counts the bytes it received", async () => {
        const { serial, channel } = await watched();

        channel.onmessage({ kind: "data", path: PORT, data: [1, 2, 3], size: 3 });

        expect(serial.bytesReceived).toBe(3);
    });

    it("drops an event that arrives after the port closed", async () => {
        const { serial, channel } = await watched();
        const received: Uint8Array[] = [];
        serial.addEventListener("receive", (event) => received.push((event as CustomEvent<Uint8Array>).detail));
        await serial.disconnect();

        channel.onmessage({ kind: "data", path: PORT, data: [1, 2, 3], size: 3 });

        expect(received).toEqual([]);
    });

    it("tears the connection down on a disconnect event", async () => {
        const { serial, channel } = await watched();

        channel.onmessage({ kind: "disconnect", path: PORT, reason: "Serial port disconnected" });

        await vi.waitFor(() => expect(commands()).toContain("plugin:serialplugin|close"));
        expect(serial.connected).toBe(false);
    });

    it("keeps the connection on a transient read error", async () => {
        const { serial, channel } = await watched();
        invoke.mockClear();

        channel.onmessage({ kind: "error", path: PORT, message: "Serial read error: temporary" });

        await vi.waitFor(() => expect(commands()).toContain("plugin:serialplugin|available_ports"));
        expect(commands()).not.toContain("plugin:serialplugin|close");
        expect(serial.connected).toBe(true);
    });

    it("tears the connection down on a read error once the port is no longer listed", async () => {
        // On Windows a removed device can fail with a read error that is not a disconnect event.
        const { serial, channel } = await watched();
        invoke.mockImplementation((cmd: string) =>
            Promise.resolve(cmd === "plugin:serialplugin|available_ports" ? {} : undefined),
        );

        channel.onmessage({ kind: "error", path: PORT, message: "Serial read error: Access is denied. (os error 5)" });

        await vi.waitFor(() => expect(commands()).toContain("plugin:serialplugin|close"));
        expect(serial.connected).toBe(false);
    });

    it("checks for the port once while a check is outstanding", async () => {
        const { channel } = await watched();
        let resolvePorts!: (ports: PortsMap) => void;
        invoke.mockClear();
        invoke.mockImplementation((cmd: string) =>
            cmd === "plugin:serialplugin|available_ports"
                ? new Promise((resolve) => {
                      resolvePorts = resolve;
                  })
                : Promise.resolve(undefined),
        );

        channel.onmessage({ kind: "error", path: PORT, message: "Serial read error: one" });
        channel.onmessage({ kind: "error", path: PORT, message: "Serial read error: two" });

        expect(commands().filter((cmd) => cmd === "plugin:serialplugin|available_ports")).toHaveLength(1);
        resolvePorts({ [PORT]: {} });
    });

    it("ignores a port check that finishes after the session ended", async () => {
        const { serial, channel } = await watched();
        let resolvePorts!: (ports: PortsMap) => void;
        invoke.mockImplementation((cmd: string) => {
            if (cmd === "plugin:serialplugin|available_ports") {
                return new Promise((resolve) => {
                    resolvePorts = resolve;
                });
            }
            return Promise.resolve(cmd === "plugin:serialplugin|watch" ? 1 : undefined);
        });
        channel.onmessage({ kind: "error", path: PORT, message: "Serial read error: stale" });
        const staleCheck = resolvePorts;

        await serial.disconnect();
        serial.connected = true;
        serial.connectionId = PORT;
        serial.connectionInfo = { connectionId: PORT, bitrate: 115200 } as TauriSerialConnectionInfo;
        invoke.mockClear();
        staleCheck({});
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(commands()).not.toContain("plugin:serialplugin|close");
        expect(serial.connected).toBe(true);
    });

    it("unwatches the stream when disconnecting", async () => {
        const { serial } = await watched();
        const channelId = serial.dataChannelId;

        await serial.disconnect();

        expect(argsFor("plugin:serialplugin|unwatch")).toEqual({ channelId });
        expect(serial.dataChannelId).toBeNull();
    });
});

describe("TauriSerial hotplug", () => {
    const STM32 = { type: "Usb", vid: "1155", pid: "22336" };

    beforeEach(() => {
        invoke.mockReset();
        channels.length = 0;
        vi.spyOn(console, "log").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    /** A TauriSerial subscribed to the port monitor, with the events it emitted. */
    async function monitored(initialPorts: PortsMap = {}) {
        invoke.mockImplementation((cmd: string) =>
            Promise.resolve(cmd === "plugin:serialplugin|available_ports" ? initialPorts : 7),
        );
        const serial = new TauriSerial();
        await vi.waitFor(() => expect(serial.portListChannelId).toBe(7));

        const events: [string, string][] = [];
        for (const name of ["addedDevice", "removedDevice"]) {
            serial.addEventListener(name, (event) =>
                events.push([name, (event as CustomEvent<{ path: string }>).detail.path]),
            );
        }
        return { serial, channel: lastChannel(), events };
    }

    it("reports a device that appeared", async () => {
        const { channel, events } = await monitored();

        channel.onmessage({ kind: "added", path: PORT, info: STM32 });

        expect(events).toEqual([["addedDevice", PORT]]);
    });

    it("reports a device that went away", async () => {
        const { channel, events } = await monitored({ [PORT]: STM32 });

        channel.onmessage({ kind: "removed", path: PORT });

        expect(events).toEqual([["removedDevice", PORT]]);
    });

    it("reconciles a snapshot against the ports it knew about", async () => {
        const { channel, events } = await monitored({ [PORT]: STM32 });

        channel.onmessage({ kind: "snapshot", ports: {} });

        expect(events).toEqual([["removedDevice", PORT]]);
    });

    it("stays silent for a device it does not recognise", async () => {
        const { channel, events } = await monitored();

        channel.onmessage({ kind: "added", path: "/dev/ttyS0", info: { vid: "Unknown", pid: "Unknown" } });

        expect(events).toEqual([]);
    });

    it("stays silent when a snapshot changes nothing", async () => {
        const { channel, events } = await monitored({ [PORT]: STM32 });

        channel.onmessage({ kind: "snapshot", ports: { [PORT]: STM32 } });

        expect(events).toEqual([]);
    });

    it("does not list a port twice when told it was added twice", async () => {
        const { serial, channel } = await monitored();

        channel.onmessage({ kind: "added", path: PORT, info: STM32 });
        channel.onmessage({ kind: "added", path: PORT, info: STM32 });

        expect(listedPaths(serial)).toEqual([PORT]);
    });

    it("drops a port-list event that arrives after the monitor was torn down", async () => {
        const { serial, channel, events } = await monitored({ [PORT]: STM32 });

        await serial.stopDeviceMonitoring();
        channel.onmessage({ kind: "removed", path: PORT });

        expect(events).toEqual([]);
        expect(listedPaths(serial)).toEqual([PORT]);
    });

    it("ignores the previous subscription once the monitor has restarted", async () => {
        const { serial, channel, events } = await monitored({ [PORT]: STM32 });

        await serial.stopDeviceMonitoring();
        await serial.startDeviceMonitoring();
        channel.onmessage({ kind: "snapshot", ports: {} });

        expect(events).toEqual([]);
        expect(lastChannel()).not.toBe(channel);
    });

    it("waits for an in-flight subscribe before tearing the monitor down", async () => {
        let resolveWatch: ((channelId: number) => void) | undefined;
        invoke.mockImplementation((cmd: string) => {
            if (cmd === "plugin:serialplugin|watch_ports") {
                return new Promise((resolve) => {
                    resolveWatch = resolve;
                });
            }
            return Promise.resolve(undefined);
        });
        const serial = new TauriSerial();
        await vi.waitFor(() => expect(resolveWatch).toBeDefined());

        const stopped = serial.stopDeviceMonitoring();
        resolveWatch?.(7);
        await stopped;

        expect(argsFor("plugin:serialplugin|unwatch_ports")).toEqual({ channelId: 7 });
        expect(serial.portListChannelId).toBeNull();
    });
});
