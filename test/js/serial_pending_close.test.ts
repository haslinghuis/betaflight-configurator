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
import { serial, type SerialProtocol } from "../../src/js/serial";

// A connect made while the facade still closes a link waits for the close, and the events of
// that close do not reach the listeners of the new link.

const VIRTUAL = { type: "virtual", apiVersion: "1.47.0" } as const;

function virtualSlot(): SerialProtocol {
    return serial._protocols.find((p) => p.name === "virtual")!.instance;
}

/** Makes the transport's next close wait until the test ends it. The close event comes first. */
function holdClose(transport: SerialProtocol) {
    let finish!: () => void;
    vi.spyOn(transport, "disconnect").mockImplementationOnce(
        () =>
            new Promise<boolean>((resolve) => {
                finish = () => {
                    transport.dispatchEvent(new CustomEvent("disconnect", { detail: true }));
                    resolve(true);
                };
            }),
    );
    return () => finish();
}

function recordLifecycle() {
    const seen: string[] = [];
    const handler = (event: Event) => seen.push(event.type);
    for (const type of ["connect", "disconnect"]) {
        serial.addEventListener(type, handler);
    }
    const stop = () => {
        for (const type of ["connect", "disconnect"]) {
            serial.removeEventListener(type, handler);
        }
    };
    return { seen, stop };
}

describe("serial facade — a connect during a close", () => {
    let transport: SerialProtocol;
    let connect: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        transport = virtualSlot();
        serial._protocol = transport;
        serial._closing = null;
        connect = vi.spyOn(transport, "connect").mockImplementation(async () => {
            transport.dispatchEvent(new CustomEvent("connect", { detail: true }));
            return true;
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
        serial._protocol = null;
        serial._closing = null;
    });

    it("opens the transport only after the close", async () => {
        const finishClose = holdClose(transport);
        const closed = serial.disconnect();

        const opened = serial.connect(VIRTUAL);
        await Promise.resolve();
        expect(connect).not.toHaveBeenCalled();

        finishClose();
        await closed;
        await opened;
        expect(connect).toHaveBeenCalledTimes(1);
    });

    it("drops the disconnect event of the replaced close, and forwards the new connect", async () => {
        const finishClose = holdClose(transport);
        const events = recordLifecycle();
        const closed = serial.disconnect();
        const opened = serial.connect(VIRTUAL);

        finishClose();
        await closed;
        await opened;
        events.stop();

        expect(events.seen).toEqual(["connect"]);
    });

    it("forwards the disconnect event of a close that no connect replaced", async () => {
        const finishClose = holdClose(transport);
        const events = recordLifecycle();
        const closed = serial.disconnect();

        finishClose();
        await closed;
        events.stop();

        expect(events.seen).toEqual(["disconnect"]);
    });

    it("opens after the limit when the close does not finish", async () => {
        vi.useFakeTimers();
        vi.spyOn(console, "warn").mockImplementation(() => {});
        holdClose(transport); // never finished
        void serial.disconnect();

        const opened = serial.connect(VIRTUAL);
        await vi.advanceTimersByTimeAsync(1999);
        expect(connect).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        await opened;
        expect(connect).toHaveBeenCalledTimes(1);
        expect(serial._closing).toBeNull();
    });

    it("opens after a close that fails", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(transport, "disconnect").mockRejectedValueOnce(new Error("close failed"));
        const closed = serial.disconnect();

        const result = await serial.connect(VIRTUAL);
        await closed;
        expect(connect).toHaveBeenCalledTimes(1);
        expect(result).toBe(true);
    });

    it("opens at once when nothing is closing", async () => {
        await serial.connect(VIRTUAL);
        expect(connect).toHaveBeenCalledTimes(1);
    });
});
