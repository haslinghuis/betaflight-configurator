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

/**
 * What a transport can do. Callers read it, and do not test the transport type, a path prefix or
 * whether the transport has a method.
 */
export interface TransportCapabilities {
    /** Opens raw TCP targets (tcp://). A WebSocket transport opens ws:// and wss:// only. */
    readonly rawTcp: boolean;
    /** requestPermissionDevice() lets the user grant access to a device, or finds new devices. */
    readonly permissionPrompt: boolean;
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
    permissionPrompt: false,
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
 * The line options in one form. Callers give `parityBit: "even"` and `stopBits: "one"` (the STM32
 * flasher) or `stopBits: 1`; each transport then writes them in the form that its API reads.
 * @param options - the options from the caller
 * @returns only the options that the caller gave
 * @throws Error when a value is not a parity or a stop-bits value that a transport can set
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

/**
 * A "receive" event, or the same shape built by a transport that counts its own bytes. The Event
 * member lets the handler be an event listener; direct callers pass a plain { detail } object.
 */
type ReceivedBytes = Event | { detail: { byteLength: number } };

/**
 * The state that every serial transport shares. A transport extends this class and keeps its
 * device and link code. The facade (serial.ts) reads this state from the active transport.
 */
export abstract class SerialTransport extends EventTarget {
    /** True while the link is open. */
    connected = false;
    /** The path the transport is connected to; null when it is not connected. */
    connectionId: string | null = null;
    /** The link speed in bit/s, used for the port usage; 0 when the transport does not know it. */
    bitrate = 0;
    bytesSent = 0;
    bytesReceived = 0;
    /** The number of failed sends. */
    failed = 0;
    /** What this transport can do. A transport sets the capabilities that it has. */
    readonly capabilities: TransportCapabilities = NO_CAPABILITIES;

    /**
     * Counts the bytes of a "receive" event. A transport adds it as a listener for its own
     * "receive" events, or calls it with the bytes that it dispatches.
     */
    protected readonly handleReceiveBytes = (info: ReceivedBytes): void => {
        this.bytesReceived += (info as CustomEvent<{ byteLength: number }>).detail.byteLength;
    };

    /**
     * Whether a frame with a bad checksum is accepted. Only a link that corrupts the checksum
     * byte in a known way (BT-11/CC2541 Bluetooth bridges) accepts it.
     * @param _expectedChecksum - the checksum in the frame
     * @param _computedChecksum - the checksum computed from the payload
     */
    shouldBypassCrc(_expectedChecksum: number, _computedChecksum: number): boolean {
        return false;
    }

    // The defaults below are for a transport that does not have the function. The facade calls
    // them directly, so it does not test whether a transport has a method.

    /**
     * Sends bytes on the link. The default sends nothing (the virtual transport).
     * @param _data - the bytes to send
     * @returns the number of bytes sent
     */
    send(_data: ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<{ bytesSent: number }> {
        return Promise.resolve({ bytesSent: 0 });
    }

    /** The devices that the transport can open. The default lists none. */
    getDevices(): Promise<unknown[] | undefined> {
        return Promise.resolve([]);
    }

    /**
     * Asks the user for access to a device (see capabilities.permissionPrompt). The default has no
     * prompt and gives no device.
     * @param _showAllDevices - list all devices, also the ones that the filters do not match
     */
    requestPermissionDevice(_showAllDevices?: boolean): Promise<SerialDevice | null | undefined> {
        return Promise.resolve(null);
    }

    /** Closes the link at once, without waiting, when the page unloads. The default does nothing. */
    forceClose(): void {
        // Nothing to close at once.
    }

    /**
     * The native W3C port for a path, for a tool that drives the port itself (esptool-js). Only
     * Web Serial has one. The default has none.
     * @param _path - the device path
     */
    getNativePort(_path: string): WebSerialPort | undefined {
        return undefined;
    }

    /** The chained closes of this transport that are still running; null when none is. */
    private pendingClose: Promise<void> | null = null;
    /** Counts the close requests and cancels, so that a waiting open can see one. */
    private closeRequests = 0;
    /** Ends the wait of each open that waits for a close. */
    private readonly endWaits = new Set<() => void>();
    /** Runs when the running closes end (see whenClosed). */
    private readonly closedCallbacks: Array<() => void> = [];
    /** When the last tracked closes ended (Date.now()); null before the first close. */
    private lastCloseEndedAt: number | null = null;

    /**
     * Keeps a close of this transport until it ends, so that the next open waits for it. A close
     * also cancels each open that waits. A transport calls it from disconnect() with the promise
     * of its close.
     * @param close - the close, which resolves or rejects when it ends
     * @returns the same close
     */
    protected trackClose<T>(close: Promise<T>): Promise<T> {
        this.cancelWaitingOpens();
        const pending: Promise<void> = Promise.allSettled([this.pendingClose, close]).then(() => {
            if (this.pendingClose === pending) {
                this.pendingClose = null;
                this.lastCloseEndedAt = Date.now();
                for (const callback of this.closedCallbacks.splice(0)) {
                    callback();
                }
            }
        });
        this.pendingClose = pending;
        return close;
    }

    /**
     * Cancels each open that waits for a close of this transport. A cancelled open does not open
     * and returns false at once. The caller that cancels it owns the result. The close continues.
     */
    cancelWaitingOpens(): void {
        this.closeRequests++;
        for (const endWait of this.endWaits) {
            endWait();
        }
        this.endWaits.clear();
    }

    /**
     * Runs a callback when the running closes of this transport end, before a waiting open
     * continues. Runs it at once when nothing is closing.
     * @param callback - runs once
     */
    whenClosed(callback: () => void): void {
        if (this.pendingClose) {
            this.closedCallbacks.push(callback);
        } else {
            callback();
        }
    }

    /**
     * True when a tracked close of this transport ended less than `ms` ago. Some links stay up in
     * the OS for a short time after the transport closes them (see WebBluetooth).
     * @param ms - the time window in milliseconds
     */
    protected closedWithin(ms: number): boolean {
        return this.lastCloseEndedAt !== null && Date.now() - this.lastCloseEndedAt < ms;
    }

    /**
     * The number of close requests and cancels so far. An open that reads it when it starts, and
     * finds another value later, was cancelled (for example by serial.cancelPendingOpen()).
     */
    protected get closeRequestCount(): number {
        return this.closeRequests;
    }

    /** True while a close of this transport is running. */
    get closing(): boolean {
        return this.pendingClose !== null;
    }

    /**
     * Waits until no close of this transport is running. The wait has no limit: a port that is
     * still closing cannot open again, and the events of the close must not reach the next link.
     */
    async waitForClose(): Promise<void> {
        while (this.pendingClose) {
            // A new close can start during the wait, so check again after each one.
            await this.pendingClose; // NOSONAR typescript:S9382
        }
    }

    /**
     * Waits for the closes of this transport before an open. A transport calls it first in
     * connect() while `closing` is true, and does not open when it returns false. When nothing is
     * closing, connect() does not call it, so the open starts in the same tick as before.
     * @returns false when a close or a cancel came during the wait; the wait then ends at once
     */
    protected async waitForCloseBeforeOpen(): Promise<boolean> {
        const requests = this.closeRequests;
        let endWait!: () => void;
        const cancelled = new Promise<void>((resolve) => {
            endWait = resolve;
        });
        this.endWaits.add(endWait);
        try {
            await Promise.race([this.waitForClose(), cancelled]);
        } finally {
            this.endWaits.delete(endWait);
        }
        return this.closeRequests === requests;
    }
}
