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
import {
    NO_CAPABILITIES,
    type SerialDevice,
    type SerialTransport,
    type TransportCapabilities,
} from "./protocols/SerialTransport";
import { createSerialTransports, getDfuProtocol, type TransportSlot } from "./platform";
import { registerLeaseLink } from "./connection_manager";
import { describeAddress, resolveManual, type ConnectableAddress, type ManualTransport } from "./device_address";

/**
 * The slots a manual target may open, in order of preference. Tauri has a "websocket" slot and a
 * raw "tcp" slot. Other platforms have only "tcp" (a WebSocket in the browser).
 */
const MANUAL_SLOTS: Record<ManualTransport, SerialProtocolName[]> = {
    websocket: ["websocket", "tcp"],
    tcp: ["tcp"],
    serial: ["serial"],
};

/** The longest time that an open waits for the close of its transport. Then the open fails. */
export const CLOSE_TIMEOUT_MS = 5000;

/** The slot names a platform registers its transports under. */
export type SerialProtocolName = "serial" | "bluetooth" | "tcp" | "websocket" | "virtual";

/** The kind of link a slot gives. The "websocket" slot is a network link, so it is "tcp". */
export type SerialConnectionType = Exclude<SerialProtocolName, "websocket">;

function connectionType(slot: SerialProtocolName): SerialConnectionType {
    return slot === "websocket" ? "tcp" : slot;
}

/** Options for the transport's `connect`. Only the serial transports read them. */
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

/** The part of a transport this facade calls. SerialTransport gives the defaults. */
export interface SerialProtocol extends SerialTransport {
    connect(path: string, options?: SerialConnectOptions): Promise<boolean>;
    /** Releases the native listeners. The instance is unusable after. */
    dispose?(): Promise<void>;
}

/** An open of a transport, from connect() until connect() returns. */
interface OpenRecord {
    /**
     * The close that the first cancelPendingOpen() or disconnect() started, or null while the open
     * is not given up. When a given-up open completes, its link is closed.
     */
    abandon: Promise<boolean> | null;
    /**
     * Stops the open. Before protocol.connect() starts, it ends the wait for the close. After,
     * it closes the link of the transport. Gives the result of the close.
     */
    stop: () => Promise<boolean>;
}

/** The serial facade: it routes each connect to the transport of the address type, and forwards the transport events. */
class Serial extends EventTarget {
    /** The transport of the current connection. Undefined after a connect to a missing slot. */
    _protocol: SerialProtocol | null | undefined;
    logHead: string;
    _protocols: TransportSlot[];
    /** The open that runs on each transport. See cancelPendingOpen(). */
    _opens: Map<SerialProtocol, OpenRecord>;

    constructor() {
        super();
        this._protocol = null;
        this._opens = new Map();

        this.logHead = "[SERIAL]";
        this._protocols = createSerialTransports();
        this._setupEventForwarding();
    }

    /** Forwards the device events of every transport and of the DFU protocol, and the link events of the current link. */
    _setupEventForwarding(): void {
        const deviceEvents = ["addedDevice", "removedDevice"];
        const lifecycleEvents = new Set(["connect", "disconnect", "receive"]);

        for (const { name, instance } of this._protocols) {
            for (const eventType of [...deviceEvents, ...lifecycleEvents]) {
                instance.addEventListener(eventType, (event: Event) => {
                    if (lifecycleEvents.has(eventType) && this._isStale(instance, eventType)) {
                        return;
                    }
                    this._forward(event, connectionType(name));
                });
            }
        }

        // The DFU protocol is not a connect target. Only its device events come here.
        const dfu = getDfuProtocol();
        for (const eventType of deviceEvents) {
            dfu.addEventListener(eventType, (event: Event) => this._forward(event, "usb"));
        }
    }

    /** Sends an event again from the facade, with its detail tagged with its device type. */
    _forward(event: Event, source: SerialConnectionType | "usb"): void {
        this.dispatchEvent(
            new CustomEvent(event.type, {
                detail: this._tagDetail(event, source),
                bubbles: event.bubbles,
                cancelable: event.cancelable,
            }),
        );
    }

    /**
     * Whether a lifecycle event of a transport is about a link that nobody waits for: the transport
     * is not current, its open was given up, or an open runs and the close is of the old link.
     * @param instance - the transport that sent the event
     * @param eventType - the type of the event
     */
    _isStale(instance: SerialProtocol, eventType: string): boolean {
        const open = this._opens.get(instance);
        return (
            instance !== this._protocol ||
            (eventType === "connect" && open !== undefined && open.abandon !== null) ||
            (eventType === "disconnect" && open !== undefined)
        );
    }

    /**
     * Gives up the open of the current transport, so that the port does not open later with nobody
     * listening. An open that waits for a close does not open. An open that has started is closed.
     * If it completes, its "connect" event is dropped and its link is closed.
     */
    cancelPendingOpen(): void {
        this._abandonOpen()?.catch((error: unknown) =>
            console.error(`${this.logHead} Close of a given-up open failed:`, error),
        );
    }

    /**
     * Gives up the open of the current transport once. Returns the close that the first call
     * started, or undefined when no open runs. A second call does not close again, but waits for
     * the same close.
     */
    _abandonOpen(): Promise<boolean> | undefined {
        const open = this._protocol ? this._opens.get(this._protocol) : undefined;
        if (!open) {
            return undefined;
        }
        open.abandon ??= open.stop();
        return open.abandon;
    }

    /** Wraps `receive` data as { data, protocolType }, tags an object detail, and keeps a primitive. */
    _tagDetail(event: Event, protocolType: SerialConnectionType | "usb"): unknown {
        const { detail } = event as CustomEvent<unknown>;
        if (event.type === "receive") {
            return { data: detail, protocolType };
        }
        // Keep a primitive. A failed open sends `false`, and a tagged object would read as success.
        if (detail !== null && typeof detail === "object") {
            return { ...detail, protocolType };
        }
        return detail;
    }

    /** The transport in a slot; undefined when the platform has no such slot. */
    _instance(name: string | undefined): SerialProtocol | undefined {
        return this._protocols.find((p) => p.name === name)?.instance;
    }

    /**
     * The transport for an address. A manual target or a listed bridge goes through
     * resolveManual(), so it never reaches virtual or Bluetooth.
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
                const transport = resolveManual(describeAddress(address));
                // A listed bridge is always a network link, so it never falls to serial.
                const kind = transport === "serial" && address.type === "tcp" ? "tcp" : transport;
                return MANUAL_SLOTS[kind].map((name) => this._instance(name)).find(Boolean);
            }
        }
    }

    /** What the transport for an address, or in a slot, can do. */
    capabilitiesOf(target: ConnectableAddress | SerialProtocolName): TransportCapabilities {
        const protocol = typeof target === "string" ? this._instance(target) : this.selectProtocol(target);
        return protocol?.capabilities ?? NO_CAPABILITIES;
    }

    /**
     * Whether a manual target can be opened here. It fails when the platform has no slot for it,
     * or for a raw tcp:// target when the "tcp" slot is a WebSocket (a browser).
     */
    canOpen(target: string): boolean {
        if (typeof target !== "string" || target === "") {
            return true;
        }
        if (!this.selectProtocol({ type: "manual", target })) {
            return false;
        }
        return resolveManual(target) !== "tcp" || this.capabilitiesOf("tcp").rawTcp;
    }

    /** Opens a link to a resolved address. Returns true when the link opened. */
    async connect(
        address: ConnectableAddress,
        options?: SerialConnectOptions,
        callback?: (result: boolean) => void,
    ): Promise<boolean> {
        let result = false;
        try {
            this._protocol = this.selectProtocol(address);
            const protocol = this._protocol;
            const running = protocol ? this._opens.get(protocol) : undefined;
            if (protocol && running && running.abandon !== null) {
                // An open that was given up still runs. Its events look like the events of a new
                // open, so fail the new open now, as for a busy port.
                console.warn(`${this.logHead} Connect refused: an open that was given up still runs`);
                this.dispatchEvent(new CustomEvent("connect", { detail: false }));
            } else if (protocol) {
                result = await this._open(protocol, describeAddress(address), options);
            } else {
                // No transport for the address. The caller waits for the "connect" event.
                console.error(`${this.logHead} No transport on this platform for '${describeAddress(address)}'`);
                this.dispatchEvent(new CustomEvent("connect", { detail: false }));
            }
        } catch (error) {
            console.error(
                `${this.logHead} Error during connection to '${describeAddress(address)}' with protocol '${this._protocol?.constructor?.name || "undefined"}':`,
                error,
            );
        }
        callback?.(result);
        return result;
    }

    /** Opens a transport after its running close. Closes the link of an open that was given up. */
    async _open(protocol: SerialProtocol, path: string, options?: SerialConnectOptions): Promise<boolean> {
        let endWait!: () => void;
        const waitEnded = new Promise<void>((resolve) => {
            endWait = resolve;
        });
        const open: OpenRecord = {
            abandon: null,
            stop: () => {
                endWait();
                return Promise.resolve(true);
            },
        };
        this._opens.set(protocol, open);
        let opened = false;
        try {
            // Wait only when a close runs, so that the open starts in the same tick otherwise.
            if (protocol.closing && !(await this._closedInTime(Promise.race([protocol.waitForClose(), waitEnded])))) {
                console.warn(`${this.logHead} The close did not end in ${CLOSE_TIMEOUT_MS} ms: the open fails`);
                this.dispatchEvent(new CustomEvent("connect", { detail: false }));
            } else if (open.abandon === null) {
                // From now on, a cancel closes the link. A WebSocket handshake then ends at once.
                open.stop = async () => protocol.disconnect();
                opened = await this._connectTransport(protocol, open, path, options);
            }
        } finally {
            if (this._opens.get(protocol) === open) {
                this._opens.delete(protocol);
            }
        }
        const abandoned = open.abandon !== null;
        if (abandoned && opened) {
            console.warn(`${this.logHead} An open that was given up completed: closing it`);
            Promise.resolve()
                .then(() => protocol.disconnect())
                .catch((error: unknown) => console.error(`${this.logHead} Close of a given-up open failed:`, error));
        }
        return opened && !abandoned;
    }

    /**
     * Opens the link of a transport. A transport that throws sent no "connect" event, so send
     * "connect" with false for it, unless the open was given up.
     */
    async _connectTransport(
        protocol: SerialProtocol,
        open: OpenRecord,
        path: string,
        options?: SerialConnectOptions,
    ): Promise<boolean> {
        try {
            return await protocol.connect(path, options);
        } catch (error) {
            if (open.abandon === null && this._protocol === protocol) {
                this.dispatchEvent(new CustomEvent("connect", { detail: false }));
            }
            throw error;
        }
    }

    /** Waits for a close for CLOSE_TIMEOUT_MS at most. Returns false at the timeout. */
    async _closedInTime(close: Promise<unknown>): Promise<boolean> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), CLOSE_TIMEOUT_MS);
        });
        try {
            return await Promise.race([close.then(() => true), timedOut]);
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * Closes the link and gives the native port to a tool that drives it (esptool-js). Use a lease.
     * Gives undefined when the close does not end in CLOSE_TIMEOUT_MS.
     */
    async takeNativePort(address: ConnectableAddress): Promise<WebSerialPort | undefined> {
        const protocol = this.selectProtocol(address);
        const nativePort = protocol?.getNativePort(describeAddress(address));
        if (protocol && nativePort) {
            const close = (async () => {
                if (protocol.connected) {
                    await protocol.disconnect();
                }
                await protocol.waitForClose();
            })();
            if (!(await this._closedInTime(close))) {
                console.warn(`${this.logHead} The close did not end in ${CLOSE_TIMEOUT_MS} ms: no native port`);
                return undefined;
            }
        }
        return nativePort;
    }

    /** Sends "connect" with false, as a failed open does. The connection manager refuses a connect with it. */
    refuseConnect(reason: string): void {
        console.warn(`${this.logHead} ${reason}`);
        this.dispatchEvent(new CustomEvent("connect", { detail: false }));
    }

    /** Closes the current link. A close gives up the open that runs, and closes the link once. */
    async disconnect(callback?: (result: boolean) => void): Promise<boolean> {
        let result = false;
        const protocol = this._protocol;
        try {
            result = (await (this._abandonOpen() ?? protocol?.disconnect())) ?? false;
        } catch (error) {
            console.error(`${this.logHead} Error during disconnect:`, error);
        }
        callback?.(result);
        return result;
    }

    /** Sends data. Only the facade calls the callback, so it does not run twice. */
    async send(data: SerialPayload, callback?: (result: SerialSendResult) => void): Promise<SerialSendResult> {
        let result: SerialSendResult;
        try {
            result = (await this._protocol?.send(data)) ?? { bytesSent: 0 };
        } catch (error) {
            result = { bytesSent: 0 };
            console.error(`${this.logHead} Error sending data:`, error);
        }
        callback?.(result);
        return result;
    }

    /** The devices that the transport in a slot lists. */
    async getDevices(protocolType: SerialProtocolName): Promise<SerialDevice[]> {
        try {
            const targetProtocol = this._instance(protocolType);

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

    /** Asks the user for access to a device. Gives false, null or undefined when none was granted. */
    async requestPermissionDevice(
        showAllDevices: boolean,
        protocolType: SerialProtocolName,
    ): Promise<SerialDevice | false | null | undefined> {
        let result: SerialDevice | false | null | undefined = false;
        try {
            const targetProtocol = this._instance(protocolType);
            if (!targetProtocol) {
                console.warn(`${this.logHead} No transport for protocol: ${protocolType}`);
                return null;
            }
            result = await targetProtocol.requestPermissionDevice(showAllDevices);
        } catch (error) {
            console.error(`${this.logHead} Error requesting device permission:`, error);
        }
        return result;
    }

    /**
     * Removes a device from the list of its transport, so that the user must discover it again.
     * Waits for the running close of the transport first: do not forget a device with an open link.
     */
    async forgetDevice(address: ConnectableAddress): Promise<void> {
        const protocol = this.selectProtocol(address);
        if (!protocol) {
            return;
        }
        try {
            await protocol.waitForClose();
            await protocol.forgetDevice(describeAddress(address));
        } catch (error) {
            console.error(`${this.logHead} Error forgetting device '${describeAddress(address)}':`, error);
        }
    }

    forceClose(): void {
        try {
            this._protocol?.forceClose();
        } catch (error) {
            console.error(`${this.logHead} Error during force close:`, error);
        }
    }

    /** Whether MSP accepts a frame with a bad checksum. The connected transport decides. */
    shouldBypassCrc(expectedChecksum: number, computedChecksum: number): boolean {
        if (!this.connected) {
            return false;
        }
        return this._protocol?.shouldBypassCrc(expectedChecksum, computedChecksum) ?? false;
    }

    get connected(): boolean {
        return this._protocol?.connected || false;
    }

    /** The path the current link was opened with. It matches the entry in the device lists. */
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

    /** The kind of link of the current transport, from its slot. Null when there is no transport. */
    get protocol(): SerialConnectionType | null {
        const name = this._protocols.find((p) => p.instance === this._protocol)?.name;
        return name ? connectionType(name) : null;
    }
}

export const serial = new Serial();

// The leases of the connection manager open and close the link through the facade.
registerLeaseLink(serial);
