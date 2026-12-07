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
import { reactive } from "vue";
import {
    addressMatchesPath,
    connectionPath,
    describeAddress,
    isConnectable,
    isNetworkAddress,
    isNetworkTarget,
    isRawTcpTarget,
    parseAddress,
    resolveAddress,
    resolveManual,
    sameAddress,
    type AddressSource,
    type ResolvedAddress,
} from "../../src/js/device_address";

// Strings that name a non-manual kind, or look like a listed device's id. None of them may come
// out of the parser as anything but a manual address.
const LOOKALIKES = [
    "virtual",
    "manual",
    "bluetooth_AA:BB",
    "bluetooth-x",
    "usb_316B387E3331",
    "serial_0",
    "noselection",
];

describe("parseAddress — no external string selects virtual mode or a listed device", () => {
    it.each(["manual", "bookmark"] as AddressSource[])("a %s string only ever becomes a manual address", (source) => {
        for (const text of [...LOOKALIKES, "/dev/rfcomm0", "tcp://10.0.0.1:5761", "ws://quad.local:81"]) {
            expect(parseAddress(text, source)).toEqual({ type: "manual", target: text });
        }
    });

    it("trims the target and refuses an empty one", () => {
        expect(parseAddress("  ws://quad.local  ", "manual")).toEqual({ type: "manual", target: "ws://quad.local" });
        expect(parseAddress("", "manual")).toBeNull();
        expect(parseAddress("   ", "bookmark")).toBeNull();
    });

    it("accepts a deeplink network target as a manual address", () => {
        for (const target of ["ws://192.168.4.1:81", "wss://quad.local", "tcp://127.0.0.1:5761"]) {
            expect(parseAddress(target, "deeplink")).toEqual({ type: "manual", target });
        }
    });

    // The connect-deeplink rules: ws/wss/tcp only, a host, no fragment, at most 512 characters.
    it.each([
        ...LOOKALIKES,
        "/dev/ttyUSB0",
        "COM3",
        "javascript:alert(1)",
        "http://quad.local",
        "ws://",
        "ws://quad.local#extra",
        `ws://${"a".repeat(520)}.local`,
    ])("refuses %s from a deeplink", (text) => {
        expect(parseAddress(text, "deeplink")).toBeNull();
    });
});

describe("resolveManual — a manual target never reaches virtual, Bluetooth or USB", () => {
    it.each([
        ["ws://10.0.0.1:81", "websocket"],
        ["WSS://quad.local/serial", "websocket"],
        ["ws://elrs_rx.local", "websocket"],
        ["ws://[fe80::1]:81", "websocket"],
        ["tcp://127.0.0.1:5761", "tcp"],
        ["TCP://[fe80::1]:5761", "tcp"],
        ["/dev/rfcomm0", "serial"],
        ["COM8", "serial"],
        ...LOOKALIKES.map((text) => [text, "serial"]),
    ])("%s → %s", (target, transport) => {
        expect(resolveManual(target)).toBe(transport);
    });

    it("tells network targets and raw TCP apart", () => {
        expect(isNetworkTarget("ws://quad.local")).toBe(true);
        expect(isNetworkTarget("tcp://quad.local:5761")).toBe(true);
        expect(isNetworkTarget("/dev/rfcomm0")).toBe(false);
        expect(isRawTcpTarget("tcp://quad.local:5761")).toBe(true);
        expect(isRawTcpTarget("ws://quad.local")).toBe(false);
    });
});

describe("resolveAddress — manual and virtual take their values at connect", () => {
    const settings = { portOverride: "tcp://10.0.0.1:5761", virtualApiVersion: "1.47.0" };

    it("resolves each kind", () => {
        expect(resolveAddress({ type: "manual" }, settings)).toEqual({ type: "manual", target: "tcp://10.0.0.1:5761" });
        expect(resolveAddress({ type: "virtual" }, settings)).toEqual({ type: "virtual", apiVersion: "1.47.0" });
        expect(resolveAddress({ type: "serial", id: "COM8" }, settings)).toEqual({ type: "serial", id: "COM8" });
    });

    it("is a snapshot: a later edit of the settings does not change it", () => {
        const live = { ...settings };
        const resolved = resolveAddress({ type: "manual" }, live);
        live.portOverride = "ws://elsewhere";

        expect(resolved).toEqual({ type: "manual", target: "tcp://10.0.0.1:5761" });
    });
});

describe("sameAddress", () => {
    it("compares by value, through reactive proxies", () => {
        const stored = reactive({ type: "serial", id: "serial_1" } as ResolvedAddress);

        expect(stored).not.toBe({ type: "serial", id: "serial_1" });
        expect(sameAddress(stored, { type: "serial", id: "serial_1" })).toBe(true);
    });

    it("tells types and values apart", () => {
        expect(sameAddress({ type: "serial", id: "a" }, { type: "bluetooth", id: "a" })).toBe(false);
        expect(sameAddress({ type: "serial", id: "a" }, { type: "serial", id: "b" })).toBe(false);
        expect(sameAddress({ type: "manual", target: "x" }, { type: "manual", target: "y" })).toBe(false);
        expect(sameAddress({ type: "virtual" }, { type: "virtual" })).toBe(true);
        expect(sameAddress({ type: "manual" }, { type: "virtual" })).toBe(false);
    });

    it("treats two empty selections as the same, and one empty as different", () => {
        expect(sameAddress(null, null)).toBe(true);
        expect(sameAddress(null, undefined)).toBe(true);
        expect(sameAddress(null, { type: "virtual" })).toBe(false);
    });
});

describe("addressMatchesPath — which connection a removed device ends", () => {
    it("matches a listed device by its id", () => {
        expect(addressMatchesPath({ type: "serial", id: "serial_1" }, "serial_1")).toBe(true);
        expect(addressMatchesPath({ type: "serial", id: "serial_1" }, "serial_0")).toBe(false);
    });

    it("matches a manual target that is a serial path", () => {
        expect(addressMatchesPath({ type: "manual", target: "/dev/rfcomm0" }, "/dev/rfcomm0")).toBe(true);
    });

    it("never matches virtual, nothing, or an empty path", () => {
        expect(addressMatchesPath({ type: "virtual", apiVersion: "1.46.0" }, "virtual")).toBe(false);
        expect(addressMatchesPath(null, "serial_1")).toBe(false);
        expect(addressMatchesPath({ type: "serial", id: "" }, "")).toBe(false);
    });
});

describe("describing and opening an address", () => {
    it("opens each kind with its path", () => {
        expect(connectionPath({ type: "serial", id: "COM8" })).toBe("COM8");
        expect(connectionPath({ type: "manual", target: "ws://quad.local" })).toBe("ws://quad.local");
        expect(connectionPath({ type: "virtual", apiVersion: "1.46.0" })).toBe("virtual");
    });

    it("describes each kind, and nothing as empty", () => {
        expect(describeAddress({ type: "usb", id: "usb_1" })).toBe("usb_1");
        expect(describeAddress({ type: "manual", target: "/dev/rfcomm0" })).toBe("/dev/rfcomm0");
        expect(describeAddress(null)).toBe("");
    });

    it("refuses a DFU device as a connection", () => {
        expect(isConnectable({ type: "usb", id: "usb_1" })).toBe(false);
        expect(isConnectable(null)).toBe(false);
        expect(isConnectable({ type: "bluetooth", id: "bluetooth_1" })).toBe(true);
    });

    it("knows which addresses are network links", () => {
        expect(isNetworkAddress({ type: "tcp", id: "bridge" })).toBe(true);
        expect(isNetworkAddress({ type: "manual", target: "ws://quad.local" })).toBe(true);
        expect(isNetworkAddress({ type: "manual", target: "/dev/rfcomm0" })).toBe(false);
        expect(isNetworkAddress({ type: "bluetooth", id: "bluetooth_1" })).toBe(false);
        expect(isNetworkAddress(null)).toBe(false);
    });
});
