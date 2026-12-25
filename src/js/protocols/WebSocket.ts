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
import { SerialTransport } from "./SerialTransport";

/** The device record this transport reports; a SITL endpoint has no USB identity. */
export interface WebsocketDevice {
    path: string;
    displayName: string;
    vendorId: number;
    productId: number;
    port: number;
}

/** `connect` carries `false` for a failed open, so the connection session can tell it from success. */
export type WebsocketConnectDetail = false | { socketId: string };

export interface WebsocketSendResult {
    bytesSent: number;
}

/** Same payloads `WebSocket.send` accepts, minus the string and Blob forms, which carry no `byteLength`. */
export type WebsocketPayload = ArrayBuffer | ArrayBufferView<ArrayBuffer>;

class Websocket extends SerialTransport {
    // Never written by this transport; kept for parity with the other protocols.
    connectionInfo: null;
    logHead: string;
    address: string;
    ws: WebSocket | null;

    constructor() {
        super();

        this.connectionInfo = null;

        this.logHead = "[WEBSOCKET]";

        this.address = "ws://localhost:5761";

        this.ws = null;

        this.connect = this.connect.bind(this);
    }

    handleDisconnect(): void {
        void this.disconnect();
    }

    createPort(url: string): WebsocketDevice {
        this.address = url;
        return {
            path: url,
            displayName: `Betaflight SITL`,
            vendorId: 0,
            productId: 0,
            port: 0,
        };
    }

    async getDevices(): Promise<WebsocketDevice[]> /* NOSONAR: implements the async SerialProtocol interface */ {
        return [];
    }

    async blob2uint(blob: Blob): Promise<Uint8Array> {
        const buffer = await new Response(blob).arrayBuffer();
        return new Uint8Array(buffer);
    }

    async connect(path: string): Promise<boolean> /* NOSONAR: implements the async SerialProtocol interface */ {
        this.address = path;
        console.log(`${this.logHead} Connecting to ${this.address}`);

        // Close a socket that another open left. Its handlers see that it is not this.ws and do nothing.
        try {
            this.ws?.close();
        } catch (e) {
            console.error(`${this.logHead} Failed to close superseded socket: ${e}`);
        }

        let ws: WebSocket;
        try {
            ws = new WebSocket(this.address, ["binary"]);
        } catch (e) {
            // A browser cannot open some URLs, for example raw tcp://.
            console.error(`${this.logHead} Failed to open ${this.address}:`, e);
            this.ws = null;
            this.dispatchEvent(new CustomEvent<WebsocketConnectDetail>("connect", { detail: false }));
            return false;
        }
        this.ws = ws;

        ws.onerror = (e: Event) => {
            console.error(`${this.logHead} Connection error: `, e);
        };
        ws.onmessage = async (msg: MessageEvent<Blob>) => {
            const uint8Chunk = await this.blob2uint(msg.data);
            // Drop the bytes of a socket that another open replaced, also during the decode.
            if (this.ws !== ws) {
                return;
            }
            this.emitReceive(uint8Chunk);
        };

        let opened = false;
        return new Promise<boolean>((resolve) => {
            ws.onopen = (e: Event) => {
                if (this.ws !== ws) {
                    resolve(false);
                    return;
                }
                console.log(`${this.logHead} Connected: `, e);
                opened = true;
                this.connectionId = path;
                this.connected = true;
                this.dispatchEvent(
                    new CustomEvent<WebsocketConnectDetail>("connect", { detail: { socketId: this.address } }),
                );
                resolve(true);
            };

            ws.onclose = async (e: CloseEvent) => {
                if (this.ws !== ws) {
                    resolve(false);
                    return;
                }
                console.log(`${this.logHead} Connection closed: `, e);
                if (!opened) {
                    // The socket closed before it opened: the open failed.
                    this.ws = null;
                    this.dispatchEvent(new CustomEvent<WebsocketConnectDetail>("connect", { detail: false }));
                    resolve(false);
                    return;
                }
                await this.disconnect();
                this.dispatchEvent(new CustomEvent("disconnect", { detail: { socketId: this.address } }));
            };
        });
    }

    protected async closeLink(): Promise<boolean> /* NOSONAR: async, so that disconnect() always gets a promise */ {
        this.connected = false;
        this.connectionId = null;
        this.bytesReceived = 0;
        this.bytesSent = 0;

        const ws = this.ws;
        if (!ws || ws.readyState === WebSocket.CLOSED) {
            return true;
        }
        // The close ends at the close event of the socket. Do not replace onclose: the handler
        // of an open socket sends "disconnect".
        const closed = new Promise<boolean>((resolve) => {
            ws.addEventListener("close", () => resolve(true), { once: true });
        });
        try {
            ws.close();
        } catch (e) {
            console.error(`${this.logHead}Failed to close socket: ${e}`);
            return false;
        }
        return closed;
    }

    async /* NOSONAR: implements the async SerialProtocol interface */ send(
        data: WebsocketPayload,
        cb?: (result: { error: unknown; bytesSent: number }) => void,
    ): Promise<WebsocketSendResult> {
        // Report only what was written: MSP fires its sent-callback when bytesSent
        // equals the frame length, so a failed or socketless send must report 0.
        let bytesSent = 0;
        if (this.ws) {
            try {
                // A closing or closed socket discards sent data without throwing, and
                // disconnect() leaves this.ws set, so check before claiming the bytes.
                if (this.ws.readyState === WebSocket.CLOSING || this.ws.readyState === WebSocket.CLOSED) {
                    cb?.({ error: null, bytesSent: 0 });
                    return { bytesSent: 0 };
                }

                this.ws.send(data);
                this.bytesSent += data.byteLength;
                bytesSent = data.byteLength;

                if (cb) {
                    cb({
                        error: null,
                        bytesSent: data.byteLength,
                    });
                }
            } catch (e) {
                console.error(`${this.logHead}Failed to send data e: ${e}`);

                if (cb) {
                    cb({
                        error: e,
                        bytesSent: 0,
                    });
                }
            }
        }

        return { bytesSent };
    }
}

export default Websocket;
