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

import { describe, expect, it, beforeEach } from "vitest";
import { stubWebDeviceApis } from "./webDeviceApis";

// The browser registry makes the Bluetooth slot only where Web Bluetooth exists.
stubWebDeviceApis("bluetooth");
const { serial } = await import("../../src/js/serial");
const { getDfuProtocol } = await import("../../src/js/platform");

// ---------------------------------------------------------------------------
// The serial facade multiplexes several transports. Device-enumeration events
// (addedDevice/removedDevice) are forwarded from EVERY transport so discovery
// can build the combined device list. Connection-lifecycle events
// (connect/disconnect/receive) are forwarded ONLY from the active transport —
// otherwise a late event from a transport we've switched away from (e.g. a BLE
// link's gattserverdisconnected firing after the user connected a serial FC)
// would reach onClosed / read_serial against the wrong connection and corrupt
// the live one. This pins that routing.
// ---------------------------------------------------------------------------

type SerialProtocolName = import("../../src/js/serial").SerialProtocolName;

/** The transport in a slot of the facade. */
function protocol(name: SerialProtocolName) {
    const slot = serial._protocols.find((p) => p.name === name);
    if (!slot) {
        throw new Error(`no ${name} slot`);
    }
    return slot.instance;
}

/** A CustomEvent's detail, read off the plain Event a listener is typed with. */
const detail = (event: Event): unknown => (event as CustomEvent).detail;

describe("serial facade event routing", () => {
    beforeEach(() => {
        serial._protocol = null;
    });

    it("forwards a disconnect from the ACTIVE transport", () => {
        serial._protocol = protocol("virtual");
        let seen: unknown = null;
        const handler = (e: Event) => (seen = detail(e));
        serial.addEventListener("disconnect", handler);
        protocol("virtual").dispatchEvent(new CustomEvent("disconnect", { detail: { ok: true } }));
        serial.removeEventListener("disconnect", handler);
        expect(seen).toMatchObject({ ok: true, protocolType: "virtual" });
    });

    it("DROPS a connect/disconnect/receive from a non-active transport (stale link)", () => {
        serial._protocol = protocol("virtual"); // active transport
        const stale = protocol("bluetooth"); // a transport we are no longer connected through

        const seen: string[] = [];
        const handler = (e: Event) => seen.push(e.type);
        for (const type of ["connect", "disconnect", "receive"]) {
            serial.addEventListener(type, handler);
        }
        stale.dispatchEvent(new CustomEvent("connect", { detail: { connectionId: "bluetooth_x" } }));
        stale.dispatchEvent(new CustomEvent("disconnect", { detail: true }));
        stale.dispatchEvent(new CustomEvent("receive", { detail: new Uint8Array([1, 2, 3]) }));
        for (const type of ["connect", "disconnect", "receive"]) {
            serial.removeEventListener(type, handler);
        }

        expect(seen).toEqual([]);
    });

    it("forwards a primitive connect:false unchanged (not spread into a truthy object)", () => {
        serial._protocol = protocol("virtual");
        let seen: unknown;
        const handler = (e: Event) => (seen = detail(e));
        serial.addEventListener("connect", handler);
        // A failed open dispatches `false`; if the facade spread it into
        // { protocolType }, onOpen() would treat the failure as a success.
        protocol("virtual").dispatchEvent(new CustomEvent("connect", { detail: false }));
        serial.removeEventListener("connect", handler);
        expect(seen).toBe(false);
    });

    it("still forwards device-enumeration events from ANY transport regardless of the active one", () => {
        serial._protocol = protocol("virtual");
        let seen: unknown = null;
        const handler = (e: Event) => (seen = detail(e));
        serial.addEventListener("addedDevice", handler);
        protocol("bluetooth").dispatchEvent(new CustomEvent("addedDevice", { detail: { path: "bluetooth_x" } }));
        serial.removeEventListener("addedDevice", handler);
        expect(seen).toMatchObject({ path: "bluetooth_x", protocolType: "bluetooth" });
    });

    // Discovery listens to the facade only, so the DFU device events come through it too.
    it.each(["addedDevice", "removedDevice"])("forwards a DFU %s once, tagged usb", (type) => {
        const seen: unknown[] = [];
        const handler = (e: Event) => seen.push(detail(e));
        serial.addEventListener(type, handler);
        getDfuProtocol().dispatchEvent(new CustomEvent(type, { detail: { path: "usb_1", displayName: "DFU" } }));
        serial.removeEventListener(type, handler);
        expect(seen).toEqual([{ path: "usb_1", displayName: "DFU", protocolType: "usb" }]);
    });

    it("does not forward a lifecycle event of the DFU protocol", () => {
        const seen: string[] = [];
        const handler = (e: Event) => seen.push(e.type);
        serial.addEventListener("connect", handler);
        getDfuProtocol().dispatchEvent(new CustomEvent("connect", { detail: true }));
        serial.removeEventListener("connect", handler);
        expect(seen).toEqual([]);
    });
});
