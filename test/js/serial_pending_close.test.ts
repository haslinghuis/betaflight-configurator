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

// A connect made while the facade still closes a link: the transport opens only after its own
// close (SerialTransport), and the events of that close do not reach the listeners of the new
// link, however long the close takes.

const VIRTUAL = { type: "virtual", apiVersion: "1.47.0" } as const;

/** The base-class close tracking, which a real transport uses from connect() and disconnect(). */
type Tracking = {
    trackClose<T>(close: Promise<T>): Promise<T>;
    waitForCloseBeforeOpen(): Promise<boolean>;
};

function virtualSlot(): SerialProtocol {
    return serial._protocols.find((p) => p.name === "virtual")!.instance;
}

/**
 * Makes the transport's next close wait until the test ends it, and keeps the close as a real
 * transport does. The close event comes first, then the close resolves.
 */
function holdClose(transport: SerialProtocol) {
    let finish!: () => void;
    vi.spyOn(transport, "disconnect").mockImplementationOnce(() =>
        (transport as unknown as Tracking).trackClose(
            new Promise<boolean>((resolve) => {
                finish = () => {
                    transport.dispatchEvent(new CustomEvent("disconnect", { detail: true }));
                    resolve(true);
                };
            }),
        ),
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
    let opened: () => void;

    beforeEach(() => {
        transport = virtualSlot();
        serial._protocol = transport;
        opened = vi.fn<() => void>();
        // Opens as a real transport does: after its own close, unless a close or cancel came.
        vi.spyOn(transport, "connect").mockImplementation(async () => {
            if (transport.closing && !(await (transport as unknown as Tracking).waitForCloseBeforeOpen())) {
                return false;
            }
            opened();
            transport.dispatchEvent(new CustomEvent("connect", { detail: true }));
            return true;
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
        serial._protocol = null;
    });

    it("calls the transport at once; the transport opens after its close", async () => {
        const finishClose = holdClose(transport);
        const closed = serial.disconnect();

        const connected = serial.connect(VIRTUAL);
        expect(transport.connect).toHaveBeenCalledTimes(1);
        await Promise.resolve();
        expect(opened).not.toHaveBeenCalled();

        finishClose();
        await closed;
        await connected;
        expect(opened).toHaveBeenCalledTimes(1);
    });

    it("drops the disconnect event of the replaced close, and forwards the new connect", async () => {
        const finishClose = holdClose(transport);
        const events = recordLifecycle();
        const closed = serial.disconnect();
        const connected = serial.connect(VIRTUAL);

        finishClose();
        await closed;
        await connected;
        events.stop();

        expect(events.seen).toEqual(["connect"]);
    });

    it("drops the event of a replaced close that ends late, with no time limit", async () => {
        vi.useFakeTimers();
        const finishClose = holdClose(transport);
        const events = recordLifecycle();
        const closed = serial.disconnect();
        const connected = serial.connect(VIRTUAL);

        await vi.advanceTimersByTimeAsync(60_000);
        expect(opened).not.toHaveBeenCalled();

        finishClose();
        await closed;
        await connected;
        events.stop();

        expect(events.seen).toEqual(["connect"]);
        expect(transport.closing).toBe(false);
    });

    it("keeps dropping the events of a slow close when a second close ends first", async () => {
        const finishSlow = holdClose(transport);
        const events = recordLifecycle();
        void serial.disconnect(); // slow close A
        const first = serial.connect(VIRTUAL); // waits for A

        const finishFast = holdClose(transport);
        const fast = serial.disconnect(); // close C cancels the waiting open
        finishFast();
        await fast;
        await expect(first).resolves.toBe(false);

        const second = serial.connect(VIRTUAL); // waits for A
        finishSlow(); // A ends late
        await second;
        events.stop();

        expect(events.seen).toEqual(["connect"]);
        expect(opened).toHaveBeenCalledTimes(1);
    });

    it("cancels an open that waits, at once, also when the close does not end", async () => {
        const finishClose = holdClose(transport);
        void serial.disconnect();
        const connected = serial.connect(VIRTUAL);

        serial.cancelPendingOpen();
        await expect(connected).resolves.toBe(false);

        finishClose();
        await transport.waitForClose();
        expect(opened).not.toHaveBeenCalled();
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

    it("logs a close that fails, and forgets it", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(transport, "disconnect").mockRejectedValueOnce(new Error("close failed"));

        await serial.disconnect();
        expect(console.error).toHaveBeenCalled();
    });
});

// Most transports cannot stop an open that has started (WebSocket onopen, WebSerial port.open).
// A connect attempt that is given up must not leave such a link open with nobody listening.
describe("serial facade — an open that has started and is given up", () => {
    let transport: SerialProtocol;
    let completeOpen: (opened: boolean) => void;

    beforeEach(() => {
        transport = virtualSlot();
        serial._protocol = transport;
        // An open that runs until the test completes it, and does not check a cancel.
        vi.spyOn(transport, "connect").mockImplementation(
            () =>
                new Promise<boolean>((resolve) => {
                    completeOpen = (opened) => {
                        transport.dispatchEvent(new CustomEvent("connect", { detail: opened }));
                        resolve(opened);
                    };
                }),
        );
        vi.spyOn(transport, "disconnect").mockResolvedValue(true);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        serial._protocol = null;
    });

    it("closes the link and drops its connect event when it completes", async () => {
        const events = recordLifecycle();
        const connected = serial.connect(VIRTUAL);

        serial.cancelPendingOpen();
        completeOpen(true);
        events.stop();

        await expect(connected).resolves.toBe(false);
        expect(events.seen).toEqual([]);
        expect(transport.disconnect).toHaveBeenCalledTimes(1);
    });

    it("drops the failed result of an open that was given up, and closes nothing", async () => {
        const events = recordLifecycle();
        const connected = serial.connect(VIRTUAL);

        serial.cancelPendingOpen();
        completeOpen(false);
        events.stop();

        await expect(connected).resolves.toBe(false);
        expect(events.seen).toEqual([]);
        expect(transport.disconnect).not.toHaveBeenCalled();
    });

    it("forwards the next open normally", async () => {
        const first = serial.connect(VIRTUAL);
        serial.cancelPendingOpen();
        completeOpen(true);
        await first;

        const events = recordLifecycle();
        const second = serial.connect(VIRTUAL);
        completeOpen(true);
        events.stop();

        await expect(second).resolves.toBe(true);
        expect(events.seen).toEqual(["connect"]);
    });

    // The reboot loop starts a new retry about 1 s after it gives one up.
    it("refuses a new open on the transport while one that was given up runs, and closes the old one", async () => {
        const first = serial.connect(VIRTUAL);
        const completeFirst = completeOpen;
        serial.cancelPendingOpen();

        const events = recordLifecycle();
        await expect(serial.connect(VIRTUAL)).resolves.toBe(false);
        expect(events.seen).toEqual(["connect"]); // the refusal: "connect" false
        expect(transport.connect).toHaveBeenCalledTimes(1);

        completeFirst(true); // the old open completes late
        events.stop();
        await expect(first).resolves.toBe(false);
        expect(transport.disconnect).toHaveBeenCalledTimes(1);
        expect(events.seen).toEqual(["connect"]); // its own event was dropped

        const third = serial.connect(VIRTUAL); // the transport is free again
        completeOpen(true);
        await expect(third).resolves.toBe(true);
    });

    it("closes an open that was given up also when another transport is current now", async () => {
        const first = serial.connect(VIRTUAL);
        serial.cancelPendingOpen();
        serial._protocol = serial._protocols.find((p) => p.instance !== transport)!.instance;

        completeOpen(true);
        await first;

        expect(transport.disconnect).toHaveBeenCalledTimes(1);
    });

    // A failed WebSocket open sends only "disconnect", and connect() returns no value.
    it("settles an open at its disconnect event, so that a later cancel does not block the transport", async () => {
        vi.mocked(transport.connect).mockImplementationOnce(async () => undefined);
        await serial.connect(VIRTUAL);
        transport.dispatchEvent(new CustomEvent("disconnect", { detail: false }));

        serial.cancelPendingOpen();
        const next = serial.connect(VIRTUAL);
        completeOpen(true);

        await expect(next).resolves.toBe(true);
    });

    // The open waits for the close of the old link. That close sends "disconnect", which is about
    // the old link: the open must stay marked, so that a cancel later still closes it.
    it("closes a given-up open that waited for the close of the old link", async () => {
        vi.mocked(transport.disconnect).mockRestore();
        const finishClose = holdClose(transport);
        const closed = serial.disconnect();
        const first = serial.connect(VIRTUAL);

        finishClose(); // "disconnect" of the old link
        await closed;
        vi.spyOn(transport, "disconnect").mockClear().mockResolvedValue(true); // count from here
        serial.cancelPendingOpen(); // the attempt watchdog gives the open up
        completeOpen(true);

        await expect(first).resolves.toBe(false);
        expect(transport.disconnect).toHaveBeenCalledTimes(1);
    });

    // The facade closes a given-up open on a transport that is no longer current. A connect to
    // that transport during this close must not take the close's "disconnect" as its own.
    it("does not give the close of a given-up open to a new open on the same transport", async () => {
        const first = serial.connect(VIRTUAL);
        serial.cancelPendingOpen();
        serial._protocol = serial._protocols.find((p) => p.instance !== transport)!.instance;
        const finishClose = holdClose(transport);
        completeOpen(true); // the facade closes it; the close runs
        await first;

        const events = recordLifecycle();
        const second = serial.connect(VIRTUAL);
        finishClose(); // "disconnect" of the closed open
        serial.cancelPendingOpen(); // the new open is still marked, so a cancel can close it
        completeOpen(true);
        events.stop();

        await expect(second).resolves.toBe(false);
        expect(events.seen).toEqual([]);
    });

    it("logs a failed close of a given-up open, and does not leave it unhandled", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        vi.mocked(transport.disconnect).mockImplementationOnce(() => {
            throw new Error("close failed");
        });
        const connected = serial.connect(VIRTUAL);
        serial.cancelPendingOpen();

        completeOpen(true);
        await connected;

        await vi.waitFor(() =>
            expect(error).toHaveBeenCalledWith(
                expect.stringContaining("Close of a given-up open failed"),
                expect.any(Error),
            ),
        );
    });

    it("does nothing when no open runs", async () => {
        const connected = serial.connect(VIRTUAL);
        completeOpen(true);
        await connected;

        serial.cancelPendingOpen();
        const events = recordLifecycle();
        transport.dispatchEvent(new CustomEvent("disconnect", { detail: true }));
        events.stop();

        expect(events.seen).toEqual(["disconnect"]);
        expect(transport.disconnect).not.toHaveBeenCalled();
    });
});
