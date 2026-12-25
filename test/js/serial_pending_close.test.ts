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
import { CLOSE_TIMEOUT_MS, serial, type SerialProtocol } from "../../src/js/serial";

// A connect made while a link still closes: the facade opens the transport after its close, and
// the events of that close do not reach the listeners of the new link.

const VIRTUAL = { type: "virtual", apiVersion: "1.47.0" } as const;

/** The base-class close tracking, which a real transport uses from disconnect(). */
type Tracking = { trackClose(close: Promise<boolean>): Promise<boolean> };

function virtualSlot(): SerialProtocol {
    return serial._protocols.find((p) => p.name === "virtual")!.instance;
}

/** Holds the next close of the transport until the test ends it. The close event comes first. */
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
        vi.spyOn(transport, "connect").mockImplementation(async () => {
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

    it("opens the transport after its close, and drops the event of that close", async () => {
        const finishClose = holdClose(transport);
        const events = recordLifecycle();
        const closed = serial.disconnect();
        const connected = serial.connect(VIRTUAL);
        await Promise.resolve();
        expect(opened).not.toHaveBeenCalled();

        finishClose();
        await closed;
        await expect(connected).resolves.toBe(true);
        events.stop();

        expect(opened).toHaveBeenCalledTimes(1);
        expect(events.seen).toEqual(["connect"]);
    });

    it("fails an open when the close does not end in time, and opens after the close", async () => {
        vi.useFakeTimers();
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const finishClose = holdClose(transport);
        const events = recordLifecycle();
        void serial.disconnect();

        const failed = serial.connect(VIRTUAL);
        await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS);
        await expect(failed).resolves.toBe(false);
        expect(opened).not.toHaveBeenCalled();
        expect(transport.closing).toBe(true);

        finishClose();
        await transport.waitForClose();
        await expect(serial.connect(VIRTUAL)).resolves.toBe(true);
        events.stop();

        expect(opened).toHaveBeenCalledTimes(1);
        expect(events.seen).toEqual(["connect", "disconnect", "connect"]);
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
});

// A cancel closes an open that has started. Most transports cannot stop the open with that close,
// so a given-up open that completes must not leave a link open.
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

    it.each([
        [true, 2],
        [false, 1],
    ])("drops the connect event of an open that completes with %s, and closes %i times", async (result, closes) => {
        const events = recordLifecycle();
        const connected = serial.connect(VIRTUAL);

        serial.cancelPendingOpen();
        completeOpen(result);
        events.stop();

        await expect(connected).resolves.toBe(false);
        expect(events.seen).toEqual([]);
        expect(transport.disconnect).toHaveBeenCalledTimes(closes);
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
        expect(transport.disconnect).toHaveBeenCalledTimes(2); // the cancel, and the link that opened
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

        expect(transport.disconnect).toHaveBeenCalledTimes(2);
    });

    it.each([
        ["serial.disconnect()", () => serial.disconnect()],
        [
            "cancelPendingOpen() and then serial.disconnect()",
            () => {
                serial.cancelPendingOpen();
                return serial.disconnect();
            },
        ],
    ])("%s during an open closes the transport once", async (_name, close) => {
        const connected = serial.connect(VIRTUAL);

        await expect(close()).resolves.toBe(true);
        completeOpen(false);

        await expect(connected).resolves.toBe(false);
        expect(transport.disconnect).toHaveBeenCalledTimes(1);
    });

    it("makes serial.disconnect() after cancelPendingOpen() wait for the close that the cancel started", async () => {
        let finishClose!: (result: boolean) => void;
        vi.mocked(transport.disconnect).mockImplementationOnce(
            () => new Promise<boolean>((resolve) => (finishClose = resolve)),
        );
        const connected = serial.connect(VIRTUAL);
        serial.cancelPendingOpen();

        let settled = false;
        const closed = serial.disconnect().then((result) => {
            settled = true;
            return result;
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(settled).toBe(false);

        finishClose(false);
        await expect(closed).resolves.toBe(false);
        expect(transport.disconnect).toHaveBeenCalledTimes(1);
        completeOpen(false);
        await connected;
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

describe("serial facade — a transport whose open throws", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        serial._protocol = null;
    });

    it("sends one connect event with false, for the session that waits for it", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const transport = virtualSlot();
        vi.spyOn(transport, "connect").mockRejectedValue(new Error("native open failed"));
        const details: unknown[] = [];
        const listener = (event: Event) => details.push((event as CustomEvent).detail);
        serial.addEventListener("connect", listener);

        await expect(serial.connect(VIRTUAL)).resolves.toBe(false);
        serial.removeEventListener("connect", listener);

        expect(details).toEqual([false]);
    });

    it("sends no event for an open that was given up", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const transport = virtualSlot();
        let fail!: (error: Error) => void;
        vi.spyOn(transport, "connect").mockReturnValue(new Promise<boolean>((_resolve, reject) => (fail = reject)));
        vi.spyOn(transport, "disconnect").mockResolvedValue(true);
        const events = recordLifecycle();

        const connected = serial.connect(VIRTUAL);
        serial.cancelPendingOpen();
        fail(new Error("native open failed"));
        await expect(connected).resolves.toBe(false);
        events.stop();

        expect(events.seen).toEqual([]);
    });
});

describe("serial facade — takeNativePort", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it("gives no port when the close does not end in time", async () => {
        vi.useFakeTimers();
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const transport = virtualSlot();
        vi.spyOn(transport, "getNativePort").mockReturnValue({} as ReturnType<SerialProtocol["getNativePort"]>);
        vi.spyOn(transport, "connected", "get").mockReturnValue(true);
        vi.spyOn(transport, "disconnect").mockReturnValue(new Promise<boolean>(() => {}));

        const taken = serial.takeNativePort(VIRTUAL);
        await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS);

        await expect(taken).resolves.toBeUndefined();
    });
});

// A WebSocket handshake can wait a long time. A cancel closes the socket, so the slot is free at once.
describe("serial facade — a cancel during a WebSocket handshake", () => {
    const WS = { type: "manual", target: "ws://localhost:5761" } as const;

    class HandshakeSocket extends EventTarget {
        static readonly CONNECTING = 0;
        static readonly OPEN = 1;
        static readonly CLOSING = 2;
        static readonly CLOSED = 3;
        static readonly made: HandshakeSocket[] = [];
        readyState = HandshakeSocket.CONNECTING;
        onopen: ((event: Event) => void) | null = null;
        onclose: ((event: Event) => unknown) | null = null;
        close = vi.fn(() => {
            if (this.readyState === HandshakeSocket.CLOSED) {
                return;
            }
            this.readyState = HandshakeSocket.CLOSED;
            queueMicrotask(() => {
                this.onclose?.(new Event("close"));
                this.dispatchEvent(new Event("close"));
            });
        });

        constructor() {
            super();
            HandshakeSocket.made.push(this);
        }

        open(): void {
            this.readyState = HandshakeSocket.OPEN;
            this.onopen?.(new Event("open"));
        }
    }

    beforeEach(() => {
        HandshakeSocket.made.length = 0;
        vi.stubGlobal("WebSocket", HandshakeSocket);
        vi.spyOn(console, "log").mockImplementation(() => {});
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        serial._protocol = null;
    });

    it("closes the socket, and the next connect is not refused", async () => {
        const events = recordLifecycle();
        const first = serial.connect(WS);
        expect(HandshakeSocket.made).toHaveLength(1);

        serial.cancelPendingOpen();
        expect(HandshakeSocket.made[0].close).toHaveBeenCalledTimes(1);
        await expect(first).resolves.toBe(false);
        expect(events.seen).toEqual([]);

        const second = serial.connect(WS);
        await vi.waitFor(() => expect(HandshakeSocket.made).toHaveLength(2));
        HandshakeSocket.made[1].open();
        await expect(second).resolves.toBe(true);
        events.stop();
        expect(events.seen).toEqual(["connect"]);
    });
});
