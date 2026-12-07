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

import { describe, expect, it } from "vitest";
import { SerialTransport } from "../../src/js/protocols/SerialTransport";
import WebSerial from "../../src/js/protocols/WebSerial";
import WebBluetooth from "../../src/js/protocols/WebBluetooth";
import Websocket from "../../src/js/protocols/WebSocket";
import VirtualSerial from "../../src/js/protocols/VirtualSerial";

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
