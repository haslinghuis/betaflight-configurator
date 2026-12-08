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

import type { WebSerialPort } from "./protocols/WebSerial";
import type { VirtualDevice } from "./protocols/VirtualSerial";
import {
    NO_CAPABILITIES,
    type SerialDevice,
    type SerialTransport,
    type TransportCapabilities,
} from "./protocols/SerialTransport";
import { createSerialTransports, type TransportSlot } from "./platform";
import { registerLeaseLink } from "./connection_manager";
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

export type { SerialDevice } from "./protocols/SerialTransport";

/** The virtual transport lists a bare path, with no display name. */
type ListedDevice = SerialDevice | VirtualDevice;

/**
 * The part of a transport this facade calls. Every transport extends SerialTransport, which
 * holds the shared state and a default for each function that a transport does not have (for
 * example `send` on the virtual transport). What a transport can do is in its `capabilities`.
 */
export interface SerialProtocol extends SerialTransport {
    connect(path: string, options?: SerialConnectOptions): Promise<boolean | void> | boolean;
    disconnect(): Promise<boolean | void> | boolean;
    send(data: SerialPayload): Promise<SerialSendResult>;
    /** The facade reads a missing list as empty. */
    getDevices(): Promise<ListedDevice[] | undefined>;
    /**
     * Releases what the instance holds for its lifetime, such as native listeners. Owners that make an
     * instance per connection call it once they are done with one; the instance is unusable after.
     */
    dispose?(): Promise<void>;
    getConnectedDevice(): unknown;
}

/**
 * Base Serial class that manages all protocol implementations
 * and handles event forwarding.
 */
/** An open of a transport, from connect() until it settles. */
interface OpenRecord {
    instance: SerialProtocol;
    /** Given up by cancelPendingOpen(). When it completes, its link is closed. */
    abandoned: boolean;
    settled: boolean;
}

class Serial extends EventTarget {
    /**
     * The transport of the current connection. Read directly by msp.ts and port_usage.
     * Null until the first connect, undefined after a connect to a slot this platform lacks.
     */
    _protocol: SerialProtocol | null | undefined;
    _eventHandlers: Record<string, unknown>;
    logHead: string;
    _protocols: TransportSlot[];
    /**
     * Transports whose running close a connect replaced. Their lifecycle events are stale until
     * the close ends (see _isStale).
     */
    _replacedCloses: WeakSet<SerialProtocol>;
    /**
     * The open that runs on each transport, until it settles: its "connect" or "disconnect"
     * event, or the end of its connect() with a result. See cancelPendingOpen().
     */
    _opens: Map<SerialProtocol, OpenRecord>;

    constructor() {
        super();
        this._protocol = null;
        this._eventHandlers = {};
        this._replacedCloses = new WeakSet();
        this._opens = new Map();

        this.logHead = "[SERIAL]";

        // The platform registry chooses the transports (src/js/platform.ts).
        this._protocols = createSerialTransports();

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
                    // Before the stale test: an open that was given up must be closed also when
                    // another transport is current now.
                    if (
                        (eventType === "connect" || eventType === "disconnect") &&
                        this._settleByEvent(instance, event)
                    ) {
                        return;
                    }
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
        return this._replacedCloses.has(instance);
    }

    /**
     * Marks the running close of the current transport as replaced by a connect, so that its
     * events are dropped until the close ends (see _isStale). A transport that tracks its closes
     * (SerialTransport.trackClose) opens only after they end, so no event of its next link is
     * dropped. VirtualSerial closes at once and is never marked.
     */
    _supersedeClose(protocol: SerialProtocol | null | undefined): void {
        if (protocol?.closing && !this._replacedCloses.has(protocol)) {
            this._replacedCloses.add(protocol);
            // Also when more closes follow: the transport ends the mark when all have ended.
            protocol.whenClosed(() => this._replacedCloses.delete(protocol));
        }
    }

    /**
     * Gives up the open of the current transport. Call it when the connect attempt is given up,
     * so that the port does not open later with nobody listening (#5889 task 9):
     * - an open that waits for a close does not open (cancelWaitingOpens);
     * - an open that has started completes on most transports (WebSocket, WebSerial, TCP do not
     *   stop it). When it completes, its "connect" event is dropped and its link is closed.
     */
    cancelPendingOpen(): void {
        const protocol = this._protocol;
        protocol?.cancelWaitingOpens();
        const open = protocol ? this._opens.get(protocol) : undefined;
        if (open) {
            open.abandoned = true;
        }
    }

    /**
     * Settles an open. An open that was given up and opened is closed: nobody listens to it.
     * @param open - the open
     * @param opened - the link opened
     */
    _settleOpen(open: OpenRecord, opened: boolean): void {
        if (open.settled) {
            return;
        }
        open.settled = true;
        if (this._opens.get(open.instance) === open) {
            this._opens.delete(open.instance);
        }
        if (open.abandoned && opened) {
            console.warn(`${this.logHead} An open that was given up completed: closing it`);
            // Catch a throw and a rejection: this runs from an event of the transport.
            Promise.resolve()
                .then(() => open.instance.disconnect())
                .catch((error: unknown) => console.error(`${this.logHead} Close of a given-up open failed:`, error));
        }
    }

    /**
     * Settles the running open of a transport at its "connect" or "disconnect" event (a failed
     * WebSocket open sends only "disconnect").
     * @param instance - the transport that sent the event
     * @param event - the event
     * @returns true when the open was given up: the caller drops the event
     */
    _settleByEvent(instance: SerialProtocol, event: Event): boolean {
        const open = this._opens.get(instance);
        // The "disconnect" of a close that this open replaced is about the old link, not the open.
        if (!open || (event.type === "disconnect" && this._replacedCloses.has(instance))) {
            return false;
        }
        const opened = event.type === "connect" && Boolean((event as CustomEvent<unknown>).detail);
        this._settleOpen(open, opened);
        return open.abandoned;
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
     * What the transport for an address, or in a slot, can do.
     * @param target - an address, or the name of a transport slot
     * @returns the capabilities; none when this platform has no transport for it
     */
    capabilitiesOf(target: ConnectableAddress | SerialProtocolName): TransportCapabilities {
        const protocol = typeof target === "string" ? this._instance(target) : this.selectProtocol(target);
        return protocol?.capabilities ?? NO_CAPABILITIES;
    }

    /**
     * Whether a manual target can be opened here. Two cases fail:
     * - A target that routes to a slot this platform does not have. For example, a browser without
     *   Web Serial has no serial slot, so a path such as COM3 or a host with no scheme cannot open.
     * - A raw tcp:// target where the "tcp" slot is a WebSocket. A browser has no raw sockets, so
     *   SITL and the Betaflight bridge are unreachable from one however the target is routed.
     * @param target - a manual target (URL or bare host[:port])
     * @returns true when a transport on this platform understands it
     */
    canOpen(target: string): boolean {
        if (typeof target !== "string" || target === "") {
            return true;
        }
        if (!this.selectProtocol({ type: "manual", target })) {
            return false;
        }
        // In a browser the "tcp" slot is a WebSocket, which opens ws:// and wss:// only.
        return !isRawTcpTarget(target) || this.capabilitiesOf("tcp").rawTcp;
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
        let open: OpenRecord | undefined;
        try {
            // The transport waits for its own close before it opens. Drop the events of that close.
            // The transport of the new link can also still close (the facade closes a given-up
            // open on a transport that is no longer current).
            this._supersedeClose(this._protocol);
            this._protocol = this.selectProtocol(address);
            this._supersedeClose(this._protocol);
            const protocol = this._protocol;
            const running = protocol ? this._opens.get(protocol) : undefined;
            if (protocol && running?.abandoned) {
                // An open that was given up still runs on this transport. Its events cannot be
                // told apart from the events of a new open, so the new open must wait: fail it
                // now, as for a busy port. The caller can try again; the old open is closed when
                // it completes.
                console.warn(`${this.logHead} Connect refused: an open that was given up still runs`);
                this.dispatchEvent(new CustomEvent("connect", { detail: false }));
            } else if (protocol) {
                open = { instance: protocol, abandoned: false, settled: false };
                this._opens.set(protocol, open);
                result = await protocol.connect(connectionPath(address), options);
                // A result settles the open (WebSocket returns no value and settles by event).
                if (typeof result === "boolean") {
                    this._settleOpen(open, result);
                }
                // An open that was given up is not a connection, also when it completed.
                if (open.abandoned) {
                    result = false;
                }
            } else {
                // This platform has no transport for the address. Fail at once, as a transport
                // does for a path it does not know: the caller waits for the "connect" event.
                console.error(`${this.logHead} No transport on this platform for '${describeAddress(address)}'`);
                this.dispatchEvent(new CustomEvent("connect", { detail: false }));
            }
        } catch (error) {
            if (open) {
                this._settleOpen(open, false);
            }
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
     * closing the transport's own connection to it first. Call it through a lease
     * (lease.takeNativePort(), the raw mode of the connection manager).
     * @param address - a listed serial device or a manual serial path
     * @returns the native port, or undefined when the address has none on this platform
     */
    async takeNativePort(address: ConnectableAddress): Promise<WebSerialPort | undefined> {
        const protocol = this.selectProtocol(address);
        const nativePort = protocol?.getNativePort(connectionPath(address));
        if (protocol && nativePort) {
            if (protocol.connected) {
                await protocol.disconnect();
            }
            // The tool opens the port itself. The port must be closed first.
            await protocol.waitForClose();
        }
        return nativePort;
    }

    /**
     * Sends a "connect" event with false, as a failed open does: an owner that waits for that
     * event sees the failure. The connection manager calls it for a connect that it refuses. The
     * event does not name the owner, so every "connect" listener gets it, as for the other
     * refusals in connect().
     * @param reason - logged
     */
    refuseConnect(reason: string): void {
        console.warn(`${this.logHead} ${reason}`);
        this.dispatchEvent(new CustomEvent("connect", { detail: false }));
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
            result = (await protocol?.disconnect()) ?? false;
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
            // Without a transport, report zero bytes quietly. Virtual mode keeps the
            // base send(), which also reports zero bytes.
            result = (await this._protocol?.send(data)) ?? { bytesSent: 0 };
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

            const devices = await targetProtocol.getDevices();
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
            if (!targetProtocol?.capabilities.permissionPrompt) {
                console.warn(`${this.logHead} No permission prompt for protocol: ${protocolType}`);
                return null;
            }
            result = await targetProtocol.requestPermissionDevice(showAllDevices);
        } catch (error) {
            console.error(`${this.logHead} Error requesting device permission:`, error);
        }
        return result;
    }

    forceClose(): void {
        try {
            this._protocol?.forceClose();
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
     * per device and per frame (only BT-11/CC2541 bridges, which corrupt the checksum to 0xff). No
     * transport means no bypass, and the base rule in SerialTransport never bypasses.
     * @param expectedChecksum - the checksum byte received on the wire
     * @param computedChecksum - the checksum MSP calculated over the frame
     */
    shouldBypassCrc(expectedChecksum: number, computedChecksum: number): boolean {
        if (!this.connected) {
            return false;
        }
        return this._protocol?.shouldBypassCrc(expectedChecksum, computedChecksum) ?? false;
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
        return this._protocol?.connectionId ?? null;
    }

    /** The link speed of the current transport in bit/s; 0 when there is none. */
    get bitrate(): number {
        return this._protocol?.bitrate ?? 0;
    }

    /** The bytes that the current transport received on this link. */
    get bytesReceived(): number {
        return this._protocol?.bytesReceived ?? 0;
    }

    /** The bytes that the current transport sent on this link. */
    get bytesSent(): number {
        return this._protocol?.bytesSent ?? 0;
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

// The leases of the connection manager open and close the link through the facade.
registerLeaseLink(serial);
