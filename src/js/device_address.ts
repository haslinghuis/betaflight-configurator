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
 * Device addresses: what the app selects and connects to. Outside the transports, only this
 * module looks inside a path or URL. A string from outside the app (a deeplink, a bookmark, a
 * manual target) only becomes a manual address, never a virtual or a listed-device address.
 */

import { isDeeplinkTarget } from "./utils/connectDeeplink";

/** The kinds of device the app lists, one list each. */
export type ListedType = "serial" | "usb" | "bluetooth" | "tcp";

/** A listed device. The id is the transport's own path or URL for it. */
export type ListedAddress =
    | { type: "serial"; id: string }
    | { type: "usb"; id: string }
    | { type: "bluetooth"; id: string }
    | { type: "tcp"; id: string };

/** What the device picker selects. Manual and virtual read their values from the store at connect. */
export type DeviceAddress = ListedAddress | { type: "manual" } | { type: "virtual" };

/** A manual target, as connected to. */
export interface ManualAddress {
    type: "manual";
    target: string;
}

/** Virtual mode, with the API version it emulates. */
export interface VirtualAddress {
    type: "virtual";
    apiVersion: string;
}

/** What a connection is opened to, with the manual and virtual values from the start of the connection. */
export type ResolvedAddress = ListedAddress | ManualAddress | VirtualAddress;

/** What `serial.connect` accepts. A DFU device is flashed, never connected through the facade. */
export type ConnectableAddress = Exclude<ResolvedAddress, { type: "usb" }>;

/** The transports a manual target may reach. Never virtual, Bluetooth or USB. */
export type ManualTransport = "serial" | "tcp" | "websocket";

/** Where an external string came from. Each source has its own rules in parseAddress. */
export type AddressSource = "deeplink" | "manual" | "bookmark";

// A host name, IPv4, or [IPv6], with an optional port. mDNS names can have "_" (elrs_rx.local).
const HOST = String.raw`(?:\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::\d+)?`;
/** A case-insensitive pattern for "<scheme>://host[:port][/path]". */
const urlPattern = (scheme: string): RegExp => new RegExp(`^(?:${scheme})://${HOST}(?:[/?#].*)?$`, "i");
const WEBSOCKET_URL = urlPattern("wss?");
const TCP_URL = urlPattern("tcp");

/**
 * The transport for a manual target, from its scheme. ws:// and wss:// need the WebSocket
 * handshake, so they do not use raw TCP. A target that is not a network URL is a serial path.
 */
export function resolveManual(target: string): ManualTransport {
    const text = target.trim();
    if (WEBSOCKET_URL.test(text)) {
        return "websocket";
    }
    if (TCP_URL.test(text)) {
        return "tcp";
    }
    return "serial";
}

/** Whether an address is a network link: a listed bridge, or a manual network target. */
export function isNetworkAddress(address: ResolvedAddress | null | undefined): boolean {
    if (address?.type === "manual") {
        return resolveManual(address.target) !== "serial";
    }
    return address?.type === "tcp";
}

/** Turns a string from outside the app into a manual address. A deeplink must also pass isDeeplinkTarget(). */
export function parseAddress(text: string, source: AddressSource): ManualAddress | null {
    const target = typeof text === "string" ? text.trim() : "";
    if (!target) {
        return null;
    }
    if (source === "deeplink" && !isDeeplinkTarget(target)) {
        return null;
    }
    return { type: "manual", target };
}

/** The values a manual or virtual selection is resolved with. */
export interface AddressSettings {
    portOverride: string;
    virtualApiVersion: string;
}

/** The address a selection connects to, with the current settings. Returns a new object. */
export function resolveAddress(selection: DeviceAddress, settings: AddressSettings): ResolvedAddress {
    switch (selection.type) {
        case "manual":
            return { type: "manual", target: settings.portOverride };
        case "virtual":
            return { type: "virtual", apiVersion: settings.virtualApiVersion };
        default:
            return { type: selection.type, id: selection.id } as ListedAddress;
    }
}

/** A listed-device address. The id is the path that the transport lists. */
export function listedAddress(type: ListedType, id: string): ListedAddress {
    return { type, id } as ListedAddress;
}

/** A selection or a resolved address, or none. */
type AnyAddress = DeviceAddress | ResolvedAddress | null | undefined;

/** Whether an address names a listed device. */
export function isListedAddress(address: AnyAddress): address is ListedAddress {
    return !!address && "id" in address;
}

/** Whether an address can be passed to `serial.connect`. */
export function isConnectable(address: ResolvedAddress | null | undefined): address is ConnectableAddress {
    return !!address && address.type !== "usb";
}

/** Compares two addresses by value. Do not use `===`: the store gives reactive proxies. */
export function sameAddress(a: AnyAddress, b: AnyAddress): boolean {
    if (!a || !b) {
        return !a && !b;
    }
    if (a.type !== b.type) {
        return false;
    }
    return addressValue(a) === addressValue(b);
}

// The value that tells two addresses of one type apart. Unlike describeAddress(), virtual gives its API version.
function addressValue(address: DeviceAddress | ResolvedAddress): string | undefined {
    if ("id" in address) {
        return address.id;
    }
    if ("target" in address) {
        return address.target;
    }
    if ("apiVersion" in address) {
        return address.apiVersion;
    }
    return undefined;
}

/** Whether a transport path names the device of an address. A manual serial path matches too. */
export function addressMatchesPath(
    address: ResolvedAddress | null | undefined,
    path: string | null | undefined,
): boolean {
    if (!address || !path) {
        return false;
    }
    if ("id" in address) {
        return address.id === path;
    }
    return address.type === "manual" && address.target === path;
}

/** The path a transport opens, also for logs: the device id, the manual target, or "virtual". Empty for none. */
export function describeAddress(address: ResolvedAddress | null | undefined): string {
    if (!address) {
        return "";
    }
    if (address.type === "manual") {
        return address.target;
    }
    return address.type === "virtual" ? "virtual" : address.id;
}
