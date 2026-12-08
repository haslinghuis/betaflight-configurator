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

import { describe, expect, it, vi } from "vitest";
import { SerialTransport } from "../../src/js/protocols/SerialTransport";
import WebSerial from "../../src/js/protocols/WebSerial";
import WebBluetooth from "../../src/js/protocols/WebBluetooth";
import Websocket from "../../src/js/protocols/WebSocket";
import VirtualSerial from "../../src/js/protocols/VirtualSerial";

/** A transport whose close the test ends, and whose open records that it ran. */
class ClosingTransport extends SerialTransport {
    opens = 0;
    private finishers: Array<() => void> = [];

    async connect(): Promise<boolean> {
        if (this.closing && !(await this.waitForCloseBeforeOpen())) {
            return false;
        }
        this.opens++;
        this.connected = true;
        return true;
    }

    disconnect(): Promise<boolean> {
        return this.trackClose(
            new Promise<boolean>((resolve) => {
                this.finishers.push(() => resolve(true));
            }),
        );
    }

    failClose(): Promise<boolean> {
        return this.trackClose(Promise.reject(new Error("close failed")));
    }

    finishClose(index = 0) {
        this.finishers[index]();
    }

    closedWithinForTest(ms: number): boolean {
        return this.closedWithin(ms);
    }
}

class TestTransport extends SerialTransport {
    receive(bytes: Uint8Array) {
        this.dispatchEvent(new CustomEvent("receive", { detail: bytes }));
    }
    listen() {
        this.addEventListener("receive", this.handleReceiveBytes);
    }
    count(bytes: Uint8Array) {
        this.handleReceiveBytes({ detail: bytes });
    }
}

describe("SerialTransport — the state every transport shares", () => {
    it("starts not connected, with no id and zero counters", () => {
        const transport = new TestTransport();
        expect(transport).toBeInstanceOf(EventTarget);
        expect(transport).toMatchObject({
            connected: false,
            connectionId: null,
            bitrate: 0,
            bytesSent: 0,
            bytesReceived: 0,
            failed: 0,
        });
    });

    it("counts the bytes of its own receive events", () => {
        const transport = new TestTransport();
        transport.listen();
        transport.receive(new Uint8Array(3));
        transport.receive(new Uint8Array(4));
        expect(transport.bytesReceived).toBe(7);
    });

    it("counts bytes that a transport passes in", () => {
        const transport = new TestTransport();
        transport.count(new Uint8Array(5));
        expect(transport.bytesReceived).toBe(5);
    });

    it("does not bypass the checksum by default", () => {
        expect(new TestTransport().shouldBypassCrc(0xff, 0x12)).toBe(false);
    });

    it.each([
        ["WebSerial", () => new WebSerial()],
        ["WebBluetooth", () => new WebBluetooth()],
        ["WebSocket", () => new Websocket()],
        ["VirtualSerial", () => new VirtualSerial()],
    ])("%s extends it and keeps its defaults", (_name, create) => {
        const transport = create();
        expect(transport).toBeInstanceOf(SerialTransport);
        expect(transport).toMatchObject({ connected: false, connectionId: null, bytesReceived: 0, bytesSent: 0 });
    });
});

describe("SerialTransport — the time since the last close", () => {
    it("tells when the last close ended less than the given time ago", async () => {
        vi.useFakeTimers();
        try {
            const transport = new ClosingTransport();
            expect(transport.closedWithinForTest(5000)).toBe(false);

            void transport.disconnect();
            await vi.advanceTimersByTimeAsync(3000);
            // The close is still running, so it did not end yet.
            expect(transport.closedWithinForTest(5000)).toBe(false);

            transport.finishClose();
            await transport.waitForClose();
            expect(transport.closedWithinForTest(5000)).toBe(true);

            await vi.advanceTimersByTimeAsync(5000);
            expect(transport.closedWithinForTest(5000)).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe("SerialTransport — an open waits for the transport's own close", () => {
    it("opens at once, in the same tick, when nothing is closing", () => {
        const transport = new ClosingTransport();
        void transport.connect();
        expect(transport.opens).toBe(1);
        expect(transport.closing).toBe(false);
    });

    it("opens only after the close ends", async () => {
        const transport = new ClosingTransport();
        void transport.disconnect();
        expect(transport.closing).toBe(true);

        const opened = transport.connect();
        await Promise.resolve();
        expect(transport.opens).toBe(0);

        transport.finishClose();
        await expect(opened).resolves.toBe(true);
        expect(transport.opens).toBe(1);
        expect(transport.closing).toBe(false);
    });

    it("waits for every close that is running", async () => {
        const transport = new ClosingTransport();
        void transport.disconnect();
        void transport.disconnect();
        transport.finishClose(0);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(transport.closing).toBe(true);

        transport.finishClose(1);
        await transport.waitForClose();
        expect(transport.closing).toBe(false);
    });

    it("does not open when a close is requested during the wait, and ends the wait at once", async () => {
        const transport = new ClosingTransport();
        void transport.disconnect(); // never ends
        const opened = transport.connect();
        void transport.disconnect(); // cancels the open

        await expect(opened).resolves.toBe(false);
        expect(transport.opens).toBe(0);
    });

    it("does not open when the wait is cancelled, and ends the wait at once", async () => {
        const transport = new ClosingTransport();
        void transport.disconnect(); // never ends
        const opened = transport.connect();
        transport.cancelWaitingOpens();

        await expect(opened).resolves.toBe(false);
        expect(transport.opens).toBe(0);
        expect(transport.closing).toBe(true);
    });

    it("runs a whenClosed callback when the closes end, before a waiting open", async () => {
        const transport = new ClosingTransport();
        const steps: string[] = [];
        void transport.disconnect();
        transport.whenClosed(() => steps.push("closed"));
        const opened = transport.connect().then(() => steps.push("opened"));

        transport.finishClose();
        await opened;
        expect(steps).toEqual(["closed", "opened"]);
    });

    it("runs a whenClosed callback at once when nothing is closing", () => {
        const callback = vi.fn();
        new ClosingTransport().whenClosed(callback);
        expect(callback).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["WebSerial", () => new WebSerial()],
        ["WebBluetooth", () => new WebBluetooth()],
        ["WebSocket", () => new Websocket()],
    ])("%s keeps its close until it ends", async (_name, create) => {
        const transport = create();
        const closed = transport.disconnect();
        expect(transport.closing).toBe(true);

        await closed;
        await transport.waitForClose();
        expect(transport.closing).toBe(false);
    });

    it.each([
        ["WebSerial", () => new WebSerial()],
        ["WebBluetooth", () => new WebBluetooth()],
        ["WebSocket", () => new Websocket()],
    ])("%s returns false for an open that is cancelled while it waits", async (_name, create) => {
        const transport = create();
        // A close that does not end.
        (transport as unknown as { trackClose(close: Promise<unknown>): Promise<unknown> }).trackClose(
            new Promise(() => {}),
        );
        const opened = transport.connect("path", { baudRate: 115200 });
        transport.cancelWaitingOpens();

        await expect(opened).resolves.toBe(false);
    });

    it("opens after a close that fails", async () => {
        const transport = new ClosingTransport();
        const failed = transport.failClose();
        const opened = transport.connect();

        await expect(failed).rejects.toThrow("close failed");
        await expect(opened).resolves.toBe(true);
        expect(transport.opens).toBe(1);
    });
});
