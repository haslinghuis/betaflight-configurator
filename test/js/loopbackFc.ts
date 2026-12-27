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

/**
 * A loopback flight controller for tests: a serial transport that answers MSP requests itself,
 * so a test runs the real `serial_backend` handshake, MSP decoder and MSPHelper through the
 * `serial` facade. Put it in the WebSerial slot with `vi.mock`; `LoopbackFc.last` is the
 * instance the facade made.
 */

import MSPCodes, { MSP2TextType } from "../../src/js/msp/MSPCodes";
import { SerialTransport } from "../../src/js/protocols/SerialTransport";

/** The MSP reply payload for one request, or null to send no reply. */
type Responder = (request: Uint8Array) => number[] | null;

/** One MSP request, as the loopback received it. */
interface LoopbackRequest {
    code: number;
    payload: Uint8Array;
}

const DOLLAR = 36;
const PROTO_V1 = 77; // "M"
const PROTO_V2 = 88; // "X"
const TO_FC = 60; // "<"
const FROM_FC = 62; // ">"
const REFUSED = 33; // "!"

const text = (value: string): number[] => Array.from(value, (c) => c.codePointAt(0)!);
const lengthPrefixed = (value: string): number[] => [value.length, ...text(value)];
const u16 = (value: number): number[] => [value & 0xff, (value >> 8) & 0xff];
const u32 = (value: number): number[] => [...u16(value & 0xffff), ...u16((value >>> 16) & 0xffff)];

function crc8DvbS2(crc: number, byte: number): number {
    let value = crc ^ byte;
    for (let i = 0; i < 8; i++) {
        value = value & 0x80 ? ((value << 1) ^ 0xd5) & 0xff : (value << 1) & 0xff;
    }
    return value;
}

/** The facts the loopback reports about itself. */
interface LoopbackIdentity {
    /** Major and minor MSP API version, for example [1, 47]. */
    apiVersion: [number, number];
    variant: string;
    firmwareVersion: [number, number, number];
    boardIdentifier: string;
    targetName: string;
    boardName: string;
    manufacturerId: string;
    craftName: string;
    pilotName: string;
    uid: [number, number, number];
}

const IDENTITY: LoopbackIdentity = {
    apiVersion: [1, 47],
    variant: "BTFL",
    firmwareVersion: [4, 5, 0],
    boardIdentifier: "S405",
    targetName: "STM32F405",
    boardName: "LOOPBACK",
    manufacturerId: "TEST",
    craftName: "loopback",
    pilotName: "",
    uid: [0x11111111, 0x22222222, 0x33333333],
};

function handshakeResponders(id: LoopbackIdentity): Map<number, Responder> {
    const textReply = (request: Uint8Array): number[] => {
        const type = request[0];
        const values: Partial<Record<number, string>> = {
            [MSP2TextType.CRAFT_NAME]: id.craftName,
            [MSP2TextType.PILOT_NAME]: id.pilotName,
            // An empty build key: the handshake does not ask the build server for options.
            [MSP2TextType.BUILDKEY]: "",
        };
        return [type, ...lengthPrefixed(values[type] ?? "")];
    };

    return new Map<number, Responder>([
        [MSPCodes.MSP_API_VERSION, () => [0, ...id.apiVersion]],
        [MSPCodes.MSP_FC_VARIANT, () => text(id.variant)],
        [MSPCodes.MSP_FC_VERSION, () => [...id.firmwareVersion]],
        [
            MSPCodes.MSP_BUILD_INFO,
            // Date (11), time (8), git revision (7), then a build-option list ended by 0.
            () => [...text("Dec 07 2026"), ...text("12:00:00"), ...text("0000000"), ...u16(0)],
        ],
        [
            MSPCodes.MSP_BOARD_INFO,
            () => [
                ...text(id.boardIdentifier),
                ...u16(0), // board version
                0, // board type
                0, // target capabilities
                ...lengthPrefixed(id.targetName),
                ...lengthPrefixed(id.boardName),
                ...lengthPrefixed(id.manufacturerId),
                ...new Array<number>(32).fill(0), // signature
                0, // MCU type
                2, // configuration state: configured
                ...u16(8000), // gyro sample rate
                ...u32(0), // configuration problems
            ],
        ],
        [
            MSPCodes.MSP_STATUS,
            () => [...u16(125), ...u16(0), ...u16(0), ...u32(0), 0], // cycle time, i2c errors, sensors, mode, profile
        ],
        [MSPCodes.MSP_UID, () => id.uid.flatMap(u32)],
        [MSPCodes.MSP2_GET_TEXT, textReply],
    ]);
}

/**
 * Builds an MSP reply frame in the version of the request.
 * @param version - PROTO_V1 or PROTO_V2
 * @param code - the request code
 * @param payload - the reply payload
 * @param direction - FROM_FC, or REFUSED for an error reply
 */
function encodeReply(version: number, code: number, payload: number[], direction = FROM_FC): Uint8Array {
    if (version === PROTO_V1) {
        const body = [payload.length, code, ...payload];
        const checksum = body.reduce((acc, byte) => acc ^ byte, 0);
        return Uint8Array.from([DOLLAR, PROTO_V1, direction, ...body, checksum]);
    }
    const body = [0, ...u16(code), ...u16(payload.length), ...payload];
    const crc = body.reduce((acc, byte) => crc8DvbS2(acc, byte), 0);
    return Uint8Array.from([DOLLAR, PROTO_V2, direction, ...body, crc]);
}

export class LoopbackFc extends SerialTransport {
    /** The instance the facade made last. */
    static last: LoopbackFc | null = null; // NOSONAR: the constructor sets it, so it cannot be readonly

    /** Every MSP request received in the current session, in order. */
    readonly requests: LoopbackRequest[] = [];
    /** Replies that take precedence over the handshake ones; null means no reply. */
    readonly overrides = new Map<number, Responder>();
    /** Codes that get an error reply. A responder can add its own code to refuse from then on. */
    readonly refused = new Set<number>();
    /** While set, a close waits for this promise before it ends. See holdClose(). */
    private closeGate: Promise<void> | null = null;
    /** Goes up on each connect and disconnect. A request queued in an earlier session gets no answer. */
    private session = 0;

    constructor() {
        super();
        LoopbackFc.last = this;
    }

    /** The facade keeps one instance for all tests in a file, so call this before each test. */
    reset(): void {
        this.overrides.clear();
        this.refused.clear();
        this.requests.length = 0;
        this.closeGate = null;
    }

    /**
     * Holds each close until the returned function is called. The disconnect event comes after
     * the release, before disconnect() resolves. A test can then examine the time while the close
     * is pending, with no fixed delay.
     * @returns the function that lets the close end
     */
    holdClose(): () => void {
        let release!: () => void;
        this.closeGate = new Promise<void>((resolve) => {
            release = () => {
                this.closeGate = null;
                resolve();
            };
        });
        return release;
    }

    async /* NOSONAR: implements the async SerialProtocol interface */ connect(
        path: string,
        options?: { baudRate?: number },
    ): Promise<boolean> {
        this.session++;
        this.connected = true;
        this.connectionId = path;
        this.bitrate = options?.baudRate ?? 0;
        this.bytesSent = 0;
        this.bytesReceived = 0;
        this.dispatchEvent(new CustomEvent("connect", { detail: { path } }));
        return true;
    }

    protected async closeLink(): Promise<boolean> {
        if (!this.connected) {
            return false;
        }
        this.session++;
        this.connected = false;
        this.connectionId = null;
        this.bitrate = 0;
        if (this.closeGate) {
            await this.closeGate;
        }
        this.dispatchEvent(new CustomEvent("disconnect", { detail: true }));
        return true;
    }

    async /* NOSONAR: implements the async SerialProtocol interface */ send(
        data: ArrayBuffer | Uint8Array,
    ): Promise<{ bytesSent: number }> {
        if (!this.connected) {
            return { bytesSent: 0 };
        }
        const bytes = new Uint8Array(data instanceof Uint8Array ? data : new Uint8Array(data));
        this.bytesSent += bytes.byteLength;
        // Answer after send() returns, as a real link does. A link that closed in the meantime
        // gets no answer, and the request is not recorded.
        const session = this.session;
        setTimeout(() => {
            if (session === this.session) {
                this.answer(bytes);
            }
        }, 0);
        return { bytesSent: bytes.byteLength };
    }

    getDevices(): Promise<{ path: string; displayName: string }[]> {
        return Promise.resolve([]);
    }

    /** The MSP codes received, in order. */
    get requestCodes(): number[] {
        return this.requests.map((request) => request.code);
    }

    private answer(bytes: Uint8Array): void {
        let offset = 0;
        while (offset < bytes.length) {
            const frame = this.parseRequest(bytes, offset);
            if (!frame) {
                return;
            }
            offset = frame.next;
            this.requests.push({ code: frame.code, payload: frame.payload });
            this.reply(frame.version, frame.code, frame.payload);
        }
    }

    private parseRequest(bytes: Uint8Array, offset: number) {
        const version = bytes[offset + 1];
        if (bytes[offset] !== DOLLAR || bytes[offset + 2] !== TO_FC) {
            return null;
        }
        if (version === PROTO_V1) {
            const length = bytes[offset + 3];
            const start = offset + 5;
            return {
                version,
                code: bytes[offset + 4],
                payload: bytes.slice(start, start + length),
                next: start + length + 1,
            };
        }
        if (version === PROTO_V2) {
            const code = bytes[offset + 4] | (bytes[offset + 5] << 8);
            const length = bytes[offset + 6] | (bytes[offset + 7] << 8);
            const start = offset + 8;
            return { version, code, payload: bytes.slice(start, start + length), next: start + length + 1 };
        }
        return null;
    }

    private reply(version: number, code: number, request: Uint8Array): void {
        const responder = this.overrides.get(code) ?? handshakeResponders(IDENTITY).get(code);
        // A code with no responder gets an empty reply, as a set command does.
        const payload = responder ? responder(request) : [];
        if (payload === null || !this.connected) {
            return;
        }
        const refused = this.refused.has(code);
        const frame = encodeReply(version, code, refused ? [] : payload, refused ? REFUSED : FROM_FC);
        this.bytesReceived += frame.byteLength;
        this.dispatchEvent(new CustomEvent("receive", { detail: frame }));
    }
}
