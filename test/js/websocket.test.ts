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
import Websocket, { type WebsocketConnectDetail } from "../../src/js/protocols/WebSocket";

// Minimal stand-in for the browser WebSocket: the protocol assigns the on* handlers
// directly, so tests can capture and invoke them like the platform would. Like the real
// one, it starts CONNECTING and refuses to send until it is open.
class FakeWebSocket extends EventTarget {
    // Own constants: once stubbed, the global WebSocket IS this class, so
    // WebSocket.OPEN would read these too.
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    url: string;
    protocols: string[];
    readyState: number = FakeWebSocket.CONNECTING;
    close = vi.fn();
    send = vi.fn(() => {
        if (this.readyState !== FakeWebSocket.OPEN) {
            throw new DOMException("Still in CONNECTING state.", "InvalidStateError");
        }
    });

    constructor(url: string, protocols: string[]) {
        super();
        this.url = url;
        this.protocols = protocols;
    }
}

/** The socket the protocol currently holds, which a test cannot reach before connect(). */
function currentSocket(socket: Websocket): WebSocket {
    expect(socket.ws).not.toBeNull();
    return socket.ws as WebSocket;
}

/** Opens the socket as the platform would: the state changes before onopen fires. */
function open(ws: WebSocket): void {
    (ws as unknown as FakeWebSocket).readyState = FakeWebSocket.OPEN;
    ws.onopen?.call(ws, new Event("open"));
}

/** Closes the socket as the platform does: the state changes, then onclose and the listeners run. */
function fireClose(ws: WebSocket): Promise<void> | undefined {
    (ws as unknown as FakeWebSocket).readyState = FakeWebSocket.CLOSED;
    const handled = ws.onclose?.call(ws, new Event("close") as CloseEvent) as Promise<void> | undefined;
    ws.dispatchEvent(new Event("close"));
    return handled;
}

describe("Websocket protocol", () => {
    beforeEach(() => {
        vi.stubGlobal("WebSocket", FakeWebSocket);
        vi.spyOn(console, "log").mockImplementation(() => {});
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    /** Starts an open and opens its socket, as the platform does. */
    async function openSocket(socket: Websocket, url = "ws://localhost:5761"): Promise<WebSocket> {
        const opening = socket.connect(url);
        const ws = currentSocket(socket);
        open(ws);
        expect(await opening).toBe(true);
        return ws;
    }

    it("fails the open when the WebSocket constructor throws (e.g. raw tcp://)", async () => {
        vi.stubGlobal(
            "WebSocket",
            class {
                constructor() {
                    throw new DOMException("invalid scheme", "SyntaxError");
                }
            },
        );
        vi.spyOn(console, "error").mockImplementation(() => {});
        const socket = new Websocket();
        const connected = vi.fn();
        socket.addEventListener("connect", (e) => connected((e as CustomEvent<WebsocketConnectDetail>).detail));

        expect(await socket.connect("tcp://localhost:5761")).toBe(false);
        expect(connected).toHaveBeenCalledWith(false);
    });

    it("fails the open when the socket closes before it opens", async () => {
        const socket = new Websocket();
        const connected = vi.fn();
        const disconnected = vi.fn();
        socket.addEventListener("connect", (e) => connected((e as CustomEvent<WebsocketConnectDetail>).detail));
        socket.addEventListener("disconnect", disconnected);

        const opening = socket.connect("ws://localhost:5761");
        const ws = currentSocket(socket);
        await fireClose(ws);

        expect(await opening).toBe(false);
        expect(connected).toHaveBeenCalledWith(false);
        expect(disconnected).not.toHaveBeenCalled();
    });

    it("opens, reports the address, and sends one disconnect when the socket closes", async () => {
        const socket = new Websocket();
        const connected = vi.fn();
        const disconnected = vi.fn();
        socket.addEventListener("connect", (e) => connected((e as CustomEvent<WebsocketConnectDetail>).detail));
        socket.addEventListener("disconnect", disconnected);

        const ws = await openSocket(socket, "ws://sitl.local:5761");

        expect(socket.connected).toBe(true);
        expect(socket.connectionId).toBe("ws://sitl.local:5761");
        expect(connected).toHaveBeenCalledWith({ socketId: "ws://sitl.local:5761" });

        await fireClose(ws);
        expect(disconnected).toHaveBeenCalledTimes(1);
        expect(socket.connectionId).toBeNull();
    });

    it("fails a superseded open, and its late events do not touch the new socket", async () => {
        const socket = new Websocket();
        const disconnected = vi.fn();
        socket.addEventListener("disconnect", disconnected);

        const first = socket.connect("ws://localhost:5761");
        const firstWs = currentSocket(socket);
        const ws = await openSocket(socket);
        expect(firstWs.close).toHaveBeenCalled();

        await fireClose(firstWs);
        expect(await first).toBe(false);
        expect(disconnected).not.toHaveBeenCalled();
        expect(ws.close).not.toHaveBeenCalled();
        expect(socket.connected).toBe(true);
    });

    it("forwards and counts a frame, but drops it if superseded while the blob decoded", async () => {
        const socket = new Websocket();
        const received = vi.fn();
        socket.addEventListener("receive", (e) => received((e as CustomEvent<Uint8Array>).detail));

        // jsdom's Blob does not survive Node's Response, so decoding is stubbed; that also
        // lets the test hold a decode open across a reconnect.
        let finishDecode: (bytes: Uint8Array) => void = () => {};
        const decode = vi
            .spyOn(socket, "blob2uint")
            .mockResolvedValueOnce(new Uint8Array([1, 2, 3]))
            .mockImplementationOnce(() => new Promise((resolve) => (finishDecode = resolve)));

        const ws = await openSocket(socket);
        const frame = () => new MessageEvent("message", { data: new Blob() });

        await ws.onmessage?.call(ws, frame());
        expect(received).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]));
        expect(socket.bytesReceived).toBe(3);

        // Start decoding a frame on the old socket, then reconnect before it resolves.
        const stale = ws.onmessage?.call(ws, frame());
        void socket.connect("ws://localhost:5761");
        finishDecode(new Uint8Array([9]));
        await stale;
        expect(decode).toHaveBeenCalledTimes(2);
        expect(received).toHaveBeenCalledTimes(1);
    });

    it("send counts the bytes it wrote and reports them", async () => {
        const socket = new Websocket();
        const ws = await openSocket(socket);

        const result = await socket.send(new Uint8Array([1, 2, 3, 4]));

        expect(ws.send).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ bytesSent: 4 });
        expect(socket.bytesSent).toBe(4);
    });

    it("a send before the socket opens counts no bytes", async () => {
        const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const socket = new Websocket();
        void socket.connect("ws://localhost:5761");

        const result = await socket.send(new Uint8Array([1, 2, 3, 4]));

        expect(result).toEqual({ bytesSent: 0 });
        expect(socket.bytesSent).toBe(0);
        expect(errSpy).toHaveBeenCalled();
    });

    it("a send with no socket reports no bytes", async () => {
        const socket = new Websocket();

        expect(await socket.send(new Uint8Array([1, 2, 3, 4]))).toEqual({ bytesSent: 0 });
    });

    it.each([
        ["CLOSING", FakeWebSocket.CLOSING],
        ["CLOSED", FakeWebSocket.CLOSED],
    ])("a send on a %s socket is not written and reports no bytes", async (_state, readyState) => {
        const socket = new Websocket();
        const ws = await openSocket(socket);
        (ws as unknown as FakeWebSocket).readyState = readyState;
        const cb = vi.fn();

        const result = await socket.send(new Uint8Array([1, 2, 3, 4]), cb);

        expect(ws.send).not.toHaveBeenCalled();
        expect(result).toEqual({ bytesSent: 0 });
        expect(cb).toHaveBeenCalledWith({ error: null, bytesSent: 0 });
        expect(socket.bytesSent).toBe(0);
    });

    it("a close ends at the close event of the socket", async () => {
        const socket = new Websocket();
        const ws = await openSocket(socket);

        let ended = false;
        const closing = socket.disconnect().then((result) => {
            ended = true;
            return result;
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(ws.close).toHaveBeenCalledTimes(1);
        expect(ended).toBe(false);
        expect(socket.closing).toBe(true);

        await fireClose(ws);
        await expect(closing).resolves.toBe(true);
        expect(socket.closing).toBe(false);
    });

    it("a close with no socket, or of a closed socket, ends at once", async () => {
        const socket = new Websocket();
        await expect(socket.disconnect()).resolves.toBe(true);

        const ws = await openSocket(socket);
        (ws as unknown as FakeWebSocket).readyState = FakeWebSocket.CLOSED;
        await expect(socket.disconnect()).resolves.toBe(true);
        expect(ws.close).not.toHaveBeenCalled();
    });
});
