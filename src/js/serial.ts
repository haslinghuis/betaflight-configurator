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

import WebSerial, { type WebSerialPort } from "./protocols/WebSerial";
import WebBluetooth from "./protocols/WebBluetooth";
import Websocket from "./protocols/WebSocket";
import VirtualSerial, { type VirtualDevice } from "./protocols/VirtualSerial";
import { isAndroid, isTauri, isTauriMacOS } from "./utils/checkCompatibility";
import CapacitorSerial from "./protocols/CapacitorSerial";
import CapacitorBle from "./protocols/CapacitorBle";
import CapacitorTcp from "./protocols/CapacitorTcp";
import TauriSerial from "./protocols/TauriSerial";
import TauriTcp from "./protocols/TauriTcp";
import TauriBle from "./protocols/TauriBle";
import {
    connectionPath,
    describeAddress,
    isRawTcpTarget,
    resolveManual,
    type ConnectableAddress,
    type ManualTransport,
} from "./device_address";

/**
 * The slots a manual target may open, in order of preference. WebSocket endpoints (ws://,
 * wss://) use the HTTP upgrade handshake, so they need the WebSocket transport and not raw TCP.
 * Tauri has two network slots, "websocket" and the Rust "tcp" slot; a platform with one
 * registers it as "tcp" (the web shell uses WebSocket for that slot).
 */
const MANUAL_SLOTS: Record<ManualTransport, SerialProtocolName[]> = {
    websocket: ["websocket", "tcp"],
    tcp: ["tcp"],
    serial: ["serial"],
};

/** The slot names a platform registers its transports under. */
export type SerialProtocolName = "serial" | "bluetooth" | "tcp" | "websocket" | "virtual";

/**
 * The kind of link a connection uses, whatever transport implements it on this platform.
 * The "websocket" slot is a network link like "tcp", so it reports as "tcp".
 */
export type SerialConnectionType = "serial" | "bluetooth" | "tcp" | "virtual";

/**
 * Options handed through to the transport's `connect`. Only the serial transports read
 * them; the flasher asks for even parity and one stop bit for the STM32 bootloader.
 */
export interface SerialConnectOptions {
    baudRate?: number;
    parityBit?: string;
    stopBits?: number | string;
}

/** The payloads callers send. Every transport accepts both. */
export type SerialPayload = ArrayBuffer | Uint8Array<ArrayBuffer>;

/** What `send` reports, as its result and to the callback. 0 bytes means nothing was sent. */
export interface SerialSendResult {
    bytesSent: number;
}

/** A device as a transport lists it. Bluetooth ids are strings ("unknown" for the vendor). */
export interface SerialDevice {
    path: string;
    displayName: string;
    vendorId?: number | string;
    productId?: number | string;
}

/** The virtual transport lists a bare path, with no display name. */
type ListedDevice = SerialDevice | VirtualDevice;

/**
 * The part of a transport this facade calls. The transports differ in the rest: some have
 * no `send` (virtual) or no permission prompt (TCP, WebSocket), and those members are
 * optional here.
 */
export interface SerialProtocol extends EventTarget {
    /** Unset on Android when the native plugin is missing: the constructor returns early. */
    connected?: boolean;
    /** The path the transport is connected to; false or null when it is not connected. */
    connectionId?: string | false | null;
    /** Traffic counters, read by port_usage. */
    bitrate?: number;
    bytesSent?: number;
    bytesReceived?: number;
    connect(path: string, options?: SerialConnectOptions): Promise<boolean | void> | boolean;
    disconnect(): Promise<boolean | void> | boolean;
    send?(data: SerialPayload): Promise<SerialSendResult>;
    /** The facade reads a missing list as empty. */
    getDevices?(): Promise<ListedDevice[] | undefined>;
    requestPermissionDevice?(showAllDevices?: boolean): Promise<SerialDevice | null | undefined>;
    forceClose?(): void;
    /**
     * Releases what the instance holds for its lifetime, such as native listeners. Owners that make an
     * instance per connection call it once they are done with one; the instance is unusable after.
     */
    dispose?(): Promise<void>;
    getConnectedDevice(): unknown;
    /** Web Serial only: the raw W3C port behind a path, for esptool-js to own while flashing. */
    getNativePort?(path: string): WebSerialPort | undefined;
    /**
     * Bluetooth only: whether an MSP frame is accepted despite a checksum mismatch (see msp.ts).
     * `expectedChecksum` is the byte received on the wire, `computedChecksum` the one MSP calculated.
     */
    shouldBypassCrc?(expectedChecksum: number, computedChecksum: number): boolean;
}

/** The longest time a connect waits for the close before it. */
const CLOSE_WAIT_LIMIT_MS = 2000;

/** A close that is still running. */
interface PendingClose {
    protocol: SerialProtocol;
    done: Promise<boolean | void>;
    /** A connect was started after this close. The events of the close are then stale. */
    superseded: boolean;
}

interface ProtocolSlot {
    name: SerialProtocolName;
    instance: SerialProtocol;
}

/**
 * Base Serial class that manages all protocol implementations
 * and handles event forwarding.
 */
class Serial extends EventTarget {
    /**
     * The transport of the current connection. Read directly by msp.ts and port_usage.
     * Null until the first connect, undefined after a connect to a slot this platform lacks.
     */
    _protocol: SerialProtocol | null | undefined;
    _eventHandlers: Record<string, unknown>;
    logHead: string;
    _hasRawTcp: boolean;
    _protocols: ProtocolSlot[];
    /** The close that disconnect() started, while it runs. */
    _closing: PendingClose | null;

    constructor() {
        super();
        this._protocol = null;
        this._eventHandlers = {};
        this._closing = null;

        this.logHead = "[SERIAL]";

        // Initialize protocols with metadata for easier lookup

        // Whether the "tcp" slot speaks raw TCP. In a browser it is a WebSocket, which
        // understands ws:// and wss:// only.
        this._hasRawTcp = isAndroid() || isTauri();

        if (isAndroid()) {
            this._protocols = [
                { name: "serial", instance: new CapacitorSerial() },
                { name: "bluetooth", instance: new CapacitorBle() },
                { name: "tcp", instance: new CapacitorTcp() },
            ];
        } else if (isTauri()) {
            // Tauri shell: raw TCP via the Rust tcp_* commands (so the Betaflight bridge
            // on 5761 works), and WebSocket (ws://, wss://) via the WebSocket API the webview
            // exposes — these are distinct transports, so they get distinct slots. Native
            // serial via tauri-plugin-serialplugin.
            this._protocols = [
                { name: "serial", instance: new TauriSerial() },
                // WKWebView (macOS) doesn't expose Web Bluetooth, so macOS uses the native
                // transport; Linux and Windows keep the webview's own Web Bluetooth.
                {
                    name: "bluetooth",
                    instance: isTauriMacOS() ? new TauriBle() : new WebBluetooth(),
                },
                { name: "tcp", instance: new TauriTcp() },
                { name: "websocket", instance: new Websocket() },
            ];
        } else {
            this._protocols = [
                { name: "serial", instance: new WebSerial() },
                { name: "bluetooth", instance: new WebBluetooth() },
                { name: "tcp", instance: new Websocket() },
            ];
        }

        // Always add virtual protocol
        this._protocols.push({ name: "virtual", instance: new VirtualSerial() });

        // Forward events from all protocols to the Serial class
        this._setupEventForwarding();
    }

    /**
     * Set up event forwarding from all protocols to the Serial class
     */
    _setupEventForwarding(): void {
        // Device-enumeration events come from EVERY transport — device_handler builds
        // the combined device list from all of them.
        const deviceEvents = ["addedDevice", "removedDevice"];
        // Connection-lifecycle events must come ONLY from the active transport. A
        // transport we are no longer connected through can still emit a late event
        // (e.g. a BLE link's gattserverdisconnected firing after the user switched
        // to a serial FC); forwarding it would run onClosed/read_serial against the
        // wrong connection and corrupt the live one.
        const lifecycleEvents = new Set(["connect", "disconnect", "receive"]);

        for (const { name, instance } of this._protocols) {
            if (typeof instance?.addEventListener !== "function") {
                continue;
            }

            for (const eventType of [...deviceEvents, ...lifecycleEvents]) {
                instance.addEventListener(eventType, (event: Event) => {
                    // Drop lifecycle events arriving from a non-active transport, or from a close
                    // that a newer connect has replaced. Each is about a link that is gone.
                    if (lifecycleEvents.has(eventType) && this._isStale(instance)) {
                        return;
                    }

                    this.dispatchEvent(
                        new CustomEvent(event.type, {
                            detail: this._tagDetail(event, name),
                            bubbles: event.bubbles,
                            cancelable: event.cancelable,
                        }),
                    );
                });
            }
        }
    }

    /**
     * Whether a lifecycle event of a transport is about a link that is gone.
     * @param instance - the transport that sent the event
     */
    _isStale(instance: SerialProtocol): boolean {
        if (instance !== this._protocol) {
            return true;
        }
        return this._closing?.protocol === instance && this._closing.superseded;
    }

    /**
     * Waits for a close that is still running, for at most CLOSE_WAIT_LIMIT_MS. A transport can
     * then open the port again, and the events of the close are dropped (see _isStale).
     */
    async _waitForClose(): Promise<void> {
        const closing = this._closing;
        if (!closing) {
            return;
        }
        closing.superseded = true;
        let limit: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<void>((resolve) => {
            limit = setTimeout(() => {
                console.warn(`${this.logHead} Close did not finish in ${CLOSE_WAIT_LIMIT_MS} ms. Connecting anyway.`);
                resolve();
            }, CLOSE_WAIT_LIMIT_MS);
        });
        // A failed close also ends the wait. Serial.disconnect logs the error.
        await Promise.race([closing.done.catch(() => undefined), timeout]);
        clearTimeout(limit);
        // Forget the close here, also after the limit: the next link can use the same transport, and its own
        // events must not be dropped. A close that passes the limit can then still send a late
        // event to the next link. #5889 task 4 removes that case: a transport waits for its own
        // close before it opens.
        if (this._closing === closing) {
            this._closing = null;
        }
    }

    /**
     * Tag a forwarded event's detail with its originating protocol.
     * @param event - the source protocol event
     * @param protocolType - the originating protocol name
     * @returns `receive` re-wrapped, an object detail tagged with its slot, a primitive as-is.
     */
    _tagDetail(event: Event, protocolType: SerialProtocolName): unknown {
        const { detail } = event as CustomEvent<unknown>;
        // 'receive' carries a raw data chunk; re-wrap as { data, protocolType }.
        if (event.type === "receive") {
            return { data: detail, protocolType };
        }
        // A PRIMITIVE detail (notably connect/disconnect dispatching `false` on a
        // failed open) is forwarded as-is — spreading `false` would turn it into a
        // truthy { protocolType }, so onOpen() would treat a failed open as success.
        if (detail !== null && typeof detail === "object") {
            return { ...detail, protocolType };
        }
        return detail;
    }

    /**
     * Finds a registered protocol instance by slot name.
     * @param name - the slot name ("serial", "tcp", "websocket", ...).
     * @returns The instance, or undefined when the platform does not register that slot.
     */
    _instance(name: string | undefined): SerialProtocol | undefined {
        return this._protocols.find((p) => p.name === name)?.instance;
    }

    /**
     * The transport for an address. The address type picks it; only a manual target or a listed
     * network bridge is looked at further, and only to choose between raw TCP and WebSocket
     * (device_address.resolveManual), so a manual target never reaches virtual or Bluetooth.
     * @param address - what to connect to
     * @returns The matching protocol instance, or undefined when the platform has none.
     */
    selectProtocol(address: ConnectableAddress): SerialProtocol | undefined {
        switch (address.type) {
            case "virtual":
                return this._instance("virtual");
            case "bluetooth":
                return this._instance("bluetooth");
            case "serial":
                return this._instance("serial");
            case "tcp":
            case "manual": {
                const transport = resolveManual(connectionPath(address));
                // A listed bridge is always a network link, so it never falls to serial.
                const kind = transport === "serial" && address.type === "tcp" ? "tcp" : transport;
                return MANUAL_SLOTS[kind].map((name) => this._instance(name)).find(Boolean);
            }
        }
    }

    /**
     * Whether a manual target can be opened here, judged by its scheme. A browser has no raw
     * sockets, so a tcp:// address (SITL, the Betaflight bridge) is unreachable from one
     * however it is routed, and offering it only produces a connection that always fails.
     * @param target - a manual target (URL or bare host[:port])
     * @returns true when a transport on this platform understands it
     */
    canOpen(target: string): boolean {
        return !isRawTcpTarget(typeof target === "string" ? target : "") || this._hasRawTcp;
    }

    /**
     * Connect to an address with options
     * @param address - what to connect to; resolve a selection first (DeviceAddress → ResolvedAddress)
     * @param options - Connection options (baudRate, etc.)
     * @param callback - Called with the result too. The WebSocket transport resolves with no value.
     */
    async connect(
        address: ConnectableAddress,
        options?: SerialConnectOptions,
        callback?: (result: boolean | void) => void,
    ): Promise<boolean | void> {
        let result: boolean | void = false;
        try {
            // A transport cannot open a port that it is still closing. Wait for the close first.
            await this._waitForClose();
            this._protocol = this.selectProtocol(address);
            // An address with no slot on this platform throws here, and is logged below.
            result = await this._protocol!.connect(connectionPath(address), options);
        } catch (error) {
            console.error(
                `${this.logHead} Error during connection to '${describeAddress(address)}' with protocol '${this._protocol?.constructor?.name || "undefined"}':`,
                error,
            );
        }
        callback?.(result);
        return result;
    }

    /**
     * Hands the native port for a serial address to a tool that drives it itself (esptool-js),
     * closing the transport's own connection to it first. Interim: the connection manager's raw
     * mode replaces this (#5889 task 9).
     * @param address - a listed serial device or a manual serial path
     * @returns the native port, or undefined when the address has none on this platform
     */
    async takeNativePort(address: ConnectableAddress): Promise<WebSerialPort | undefined> {
        const protocol = this.selectProtocol(address);
        const nativePort = protocol?.getNativePort?.(connectionPath(address));
        if (protocol && nativePort && protocol.connected) {
            await protocol.disconnect();
        }
        return nativePort;
    }

    /**
     * Disconnect from the current connection
     * @param callback - Optional callback for backward compatibility
     * @returns Promise resolving to true if disconnection was successful
     */
    async disconnect(callback?: (result: boolean | void) => void): Promise<boolean | void> {
        let result: boolean | void = false;
        const protocol = this._protocol;
        try {
            // Keep the close while it runs, so that a connect waits for it.
            const closing: PendingClose | null = protocol
                ? { protocol, done: Promise.resolve(protocol.disconnect()), superseded: false }
                : null;
            this._closing = closing ?? this._closing;
            try {
                result = (await closing?.done) ?? false;
            } finally {
                if (closing && this._closing === closing) {
                    this._closing = null;
                }
            }
        } catch (error) {
            console.error(`${this.logHead} Error during disconnect:`, error);
        }
        callback?.(result);
        return result;
    }

    /**
     * Send data through the serial connection.
     *
     * The callback is invoked here and only here. Protocols must not be handed
     * it, or every transport that fires it internally would deliver it twice.
     */
    async send(data: SerialPayload, callback?: (result: SerialSendResult) => void): Promise<SerialSendResult> {
        let result: SerialSendResult;
        try {
            // Guard the method too: virtual mode has no send(), and that is a
            // normal path, not an error to log.
            result = (await this._protocol?.send?.(data)) ?? { bytesSent: 0 };
        } catch (error) {
            result = { bytesSent: 0 };
            console.error(`${this.logHead} Error sending data:`, error);
        }
        callback?.(result);
        return result;
    }

    /**
     * Get devices from a specific protocol type or current protocol
     * @param protocolType - Optional protocol type ('serial', 'bluetooth', 'tcp', 'virtual')
     * @returns List of devices. Only the virtual slot lists bare paths, with no display name.
     */
    getDevices(protocolType: "virtual"): Promise<VirtualDevice[]>;
    getDevices(protocolType?: Exclude<SerialProtocolName, "virtual"> | null): Promise<SerialDevice[]>;
    async getDevices(protocolType: string | null = null): Promise<ListedDevice[]> {
        try {
            // Get the appropriate protocol
            const targetProtocol = this._instance(protocolType?.toLowerCase());

            if (!targetProtocol) {
                console.warn(`${this.logHead} No valid protocol for getting devices`);
                return [];
            }

            if (typeof targetProtocol.getDevices !== "function") {
                console.error(`${this.logHead} Selected protocol does not implement getDevices`);
                return [];
            }

            const devices = await targetProtocol.getDevices?.();
            return devices ?? [];
        } catch (error) {
            console.error(`${this.logHead} Error getting devices:`, error);
            return [];
        }
    }

    /**
     * Request permission to access a device
     * @param showAllDevices - Whether to show all devices or only those with filters
     * @param protocolType - Optional protocol type ('serial', 'bluetooth', etc.)
     * @returns The selected device, or false/null/undefined when none was granted
     */
    async requestPermissionDevice(
        showAllDevices = false,
        protocolType?: string,
    ): Promise<SerialDevice | false | null | undefined> {
        let result: SerialDevice | false | null | undefined = false;
        try {
            const targetProtocol = this._instance(protocolType?.toLowerCase());
            // TCP and WebSocket have no prompt; asking one throws, and is logged below.
            result = await targetProtocol?.requestPermissionDevice!(showAllDevices);
        } catch (error) {
            console.error(`${this.logHead} Error requesting device permission:`, error);
        }
        return result;
    }

    forceClose(): void {
        try {
            this._protocol?.forceClose?.();
        } catch (error) {
            console.error(`${this.logHead} Error during force close:`, error);
        }
    }

    /**
     * Get the currently connected device
     */
    getConnectedDevice(): unknown {
        return this._protocol?.getConnectedDevice() || null;
    }

    /**
     * Whether MSP should accept a frame despite a checksum mismatch. The connected transport decides
     * per device and per frame (only BT-11/CC2541 bridges, which corrupt the checksum to 0xff); no
     * transport, or one without the rule, means no bypass.
     * @param expectedChecksum - the checksum byte received on the wire
     * @param computedChecksum - the checksum MSP calculated over the frame
     */
    shouldBypassCrc(expectedChecksum: number, computedChecksum: number): boolean {
        if (!this.connected) {
            return false;
        }
        return this._protocol?.shouldBypassCrc?.(expectedChecksum, computedChecksum) ?? false;
    }

    /**
     * Get connection status
     */
    get connected(): boolean {
        return this._protocol?.connected || false;
    }

    /**
     * The id of the connected device. Every transport sets it to the path it was connected with,
     * so it matches the device's entry in the device lists.
     */
    get connectionId(): string | null {
        return this._protocol?.connectionId || null;
    }

    /**
     * The kind of link the current transport provides: "serial", "bluetooth", "tcp" or "virtual".
     * The value comes from the slot the transport is registered in, not from its class name, so
     * it is the same on every platform and survives minification.
     * @returns null before the first connect, or when the path has no transport on this platform.
     */
    get protocol(): SerialConnectionType | null {
        const name = this._protocols.find((p) => p.instance === this._protocol)?.name;
        if (!name) {
            return null;
        }
        return name === "websocket" ? "tcp" : name;
    }
}

// Export a singleton instance
export const serial = new Serial();
