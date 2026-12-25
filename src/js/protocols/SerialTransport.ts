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

import type { WebSerialPort } from "./WebSerial";

/** A device as a transport lists it. Bluetooth ids are strings ("unknown" for the vendor). */
export interface SerialDevice {
    path: string;
    displayName: string;
    vendorId?: number | string;
    productId?: number | string;
}

/** What a transport can do. Callers read it and do not test the transport type or path. */
export interface TransportCapabilities {
    /** Opens raw TCP targets (tcp://). A WebSocket transport opens ws:// and wss:// only. */
    readonly rawTcp: boolean;
    /** connect() applies the serial line options: parity and stop bits. */
    readonly serialOptions: boolean;
    /** AutoBackup can back up the configuration over this transport before a flash. */
    readonly backupSupported: boolean;
    /** getNativePort() gives a W3C SerialPort with DTR/RTS control, as esptool-js needs. */
    readonly nativePort: boolean;
}

/** The capabilities of a transport that has none of them. */
export const NO_CAPABILITIES: TransportCapabilities = Object.freeze({
    rawTcp: false,
    serialOptions: false,
    backupSupported: false,
    nativePort: false,
});

/** The parity and stop bits that a transport with `serialOptions` applies. */
export interface SerialLineOptions {
    parity?: "none" | "odd" | "even";
    stopBits?: 1 | 2;
}

const PARITIES: Readonly<Record<string, SerialLineOptions["parity"]>> = Object.freeze({
    none: "none",
    odd: "odd",
    even: "even",
});
const STOP_BITS: Readonly<Record<string, SerialLineOptions["stopBits"]>> = Object.freeze({
    one: 1,
    two: 2,
    "1": 1,
    "2": 2,
});

/**
 * The line options in one form. The STM32 flasher gives `parityBit: "even"` and `stopBits: "one"`.
 * Throws an Error for a value that a transport cannot set.
 */
export function serialLineOptions(options: { parityBit?: string; stopBits?: number | string }): SerialLineOptions {
    const line: SerialLineOptions = {};
    if (options.parityBit != null) {
        line.parity = PARITIES[options.parityBit.toLowerCase()];
        if (line.parity === undefined) {
            throw new Error(`Unknown parity: ${options.parityBit}`);
        }
    }
    if (options.stopBits != null) {
        line.stopBits = STOP_BITS[String(options.stopBits).toLowerCase()];
        if (line.stopBits === undefined) {
            throw new Error(`Cannot use ${options.stopBits} stop bits`);
        }
    }
    return line;
}

/** The state and the defaults that every serial transport shares. The facade reads them. */
export abstract class SerialTransport extends EventTarget {
    /** True while the link is open. */
    connected = false;
    /** The path the transport is connected to; null when it is not connected. */
    connectionId: string | null = null;
    /** The link speed in bit/s, used for the port usage; 0 when the transport does not know it. */
    bitrate = 0;
    bytesSent = 0;
    bytesReceived = 0;
    /** What this transport can do. A transport sets the capabilities that it has. */
    readonly capabilities: TransportCapabilities = NO_CAPABILITIES;

    /** Counts the bytes and sends them in a "receive" event. */
    protected emitReceive(bytes: Uint8Array): void {
        this.bytesReceived += bytes.byteLength;
        this.dispatchEvent(new CustomEvent<Uint8Array>("receive", { detail: bytes }));
    }

    /** Whether a frame with a bad checksum is accepted. Only BT-11/CC2541 bridges accept it. */
    shouldBypassCrc(_expectedChecksum: number, _computedChecksum: number): boolean {
        return false;
    }

    // The defaults below are for a transport that does not have the function.

    /** Sends bytes on the link. The default sends nothing. */
    send(_data: ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<{ bytesSent: number }> {
        return Promise.resolve({ bytesSent: 0 });
    }

    /** The devices that the transport can open. The default lists none. */
    getDevices(): Promise<SerialDevice[] | undefined> {
        return Promise.resolve([]);
    }

    /** Asks the user for access to a device. The default has no prompt and gives no device. */
    requestPermissionDevice(_showAllDevices?: boolean): Promise<SerialDevice | null | undefined> {
        return Promise.resolve(null);
    }

    /**
     * Removes a device from the list, so that the user must discover it again. Call it only when
     * the link to the device is closed. The default keeps the list.
     */
    forgetDevice(_path: string): Promise<void> {
        return Promise.resolve();
    }

    /** Closes the link at once, without waiting, when the page unloads. The default does nothing. */
    forceClose(): void {
        // Nothing to close at once.
    }

    /** The native W3C port for a path, for esptool-js. Only Web Serial has one. */
    getNativePort(_path: string): WebSerialPort | undefined {
        return undefined;
    }

    /** The chained closes of this transport that are still running; null when none is. */
    private pendingClose: Promise<void> | null = null;
    /** When the last tracked closes ended (Date.now()); null before the first close. */
    private lastCloseEndedAt: number | null = null;

    /** Keeps a close until it ends, so that the facade opens the next link after it. */
    protected trackClose(close: Promise<boolean>): Promise<boolean> {
        const pending: Promise<void> = Promise.allSettled([this.pendingClose, close]).then(() => {
            if (this.pendingClose === pending) {
                this.pendingClose = null;
                this.lastCloseEndedAt = Date.now();
            }
        });
        this.pendingClose = pending;
        return close;
    }

    /** Closes the link. The facade opens the next link after this close (see trackClose). */
    disconnect(): Promise<boolean> {
        return this.trackClose(this.closeLink());
    }

    /** Closes the link of the transport. The default has no link to close. */
    protected closeLink(): Promise<boolean> {
        return Promise.resolve(true);
    }

    /** True when a close ended less than `ms` ago. Some OS links stay up for a short time (WebBluetooth). */
    protected closedWithin(ms: number): boolean {
        return this.lastCloseEndedAt !== null && Date.now() - this.lastCloseEndedAt < ms;
    }

    /** True while a close of this transport is running. */
    get closing(): boolean {
        return this.pendingClose !== null;
    }

    /** Waits until no close of this transport is running. */
    async waitForClose(): Promise<void> {
        while (this.pendingClose) {
            // A new close can start during the wait, so check again after each one.
            await this.pendingClose; // NOSONAR typescript:S9382
        }
    }
}
