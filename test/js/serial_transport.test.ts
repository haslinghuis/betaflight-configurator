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

/** A transport whose close the test ends. */
class ClosingTransport extends SerialTransport {
    private finishers: Array<() => void> = [];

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
        this.emitReceive(bytes);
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
        });
    });

    it("counts the bytes that it sends in receive events", () => {
        const transport = new TestTransport();
        const received = vi.fn();
        transport.addEventListener("receive", (e) => received((e as CustomEvent<Uint8Array>).detail));
        transport.receive(new Uint8Array(3));
        transport.receive(new Uint8Array(4));
        expect(transport.bytesReceived).toBe(7);
        expect(received).toHaveBeenCalledTimes(2);
    });

    it("does not bypass the checksum by default", () => {
        expect(new TestTransport().shouldBypassCrc(0xff, 0x12)).toBe(false);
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

describe("SerialTransport — close tracking", () => {
    it("is closing until every close ends", async () => {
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

    it("ends the wait after a close that fails", async () => {
        const transport = new ClosingTransport();
        const failed = transport.failClose();

        await expect(failed).rejects.toThrow("close failed");
        await transport.waitForClose();
        expect(transport.closing).toBe(false);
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
});
