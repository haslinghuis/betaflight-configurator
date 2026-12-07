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
 * Device addresses: what the app selects and connects to.
 *
 * This module owns every conversion between a string and an address, and it is the only code
 * outside the transports that may look inside a path or URL. Everything else asks it, so the
 * rules are in one place (ESLint enforces this, see eslint.config.js).
 *
 * The safety rule: no string from outside the app (a deeplink, a bookmark, a typed or stored
 * manual target) can produce a virtual or a listed-device address. Such a string only ever
 * becomes a manual address, and a manual target can only reach the serial, tcp or websocket
 * transport (resolveManual).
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

/**
 * What the device picker selects. A manual selection reads its target from the device store's
 * portOverride when it connects, and a virtual one reads the API version the same way.
 * "Nothing selected" is null.
 */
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

/**
 * What a connection is opened to. Manual and virtual carry the values taken when the connection
 * started, so a later edit of the stored target or version does not change them.
 */
export type ResolvedAddress = ListedAddress | ManualAddress | VirtualAddress;

/** What `serial.connect` accepts. A DFU device is flashed, never connected through the facade. */
export type ConnectableAddress = Exclude<ResolvedAddress, { type: "usb" }>;

/** The transports a manual target may reach. Never virtual, Bluetooth or USB. */
export type ManualTransport = "serial" | "tcp" | "websocket";

/** Where an external string came from. Each source has its own rules in parseAddress. */
export type AddressSource = "deeplink" | "manual" | "bookmark";

// A host name, an IPv4 address, or an IPv6 address in brackets, with an optional port.
// The pattern permits the underscore. mDNS host names can contain an underscore, for example
// elrs_rx.local. An IPv6 address must have brackets, as in a URL, for example [fe80::1]:5761.
const HOST = String.raw`(?:\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::\d+)?`;
/**
 * Makes a regular expression for "<scheme>://host[:port][/path]".
 * @param scheme - one scheme, or an alternation of schemes, for example "wss?".
 * @returns the case-insensitive pattern for that scheme.
 */
const urlPattern = (scheme: string): RegExp => new RegExp(`^(?:${scheme})://${HOST}(?:/.*)?$`, "i");
const WEBSOCKET_URL = urlPattern("wss?");
const TCP_URL = urlPattern("tcp");

/**
 * The transport a manual target is opened with, judged by its scheme. WebSocket endpoints
 * (ws://, wss://) use the HTTP upgrade handshake, so they need the WebSocket transport rather
 * than raw TCP. Anything that is not a network URL is a serial path, such as /dev/rfcomm0.
 * @param target - a manual target
 * @returns the transport kind; never virtual, Bluetooth or USB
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

/**
 * Whether a manual target needs a raw TCP socket (tcp://), which a browser does not have.
 * @param target - a manual target
 */
export function isRawTcpTarget(target: string): boolean {
    return resolveManual(target) === "tcp";
}

/**
 * Whether a manual target is a network address (ws://, wss:// or tcp://).
 * @param target - a manual target
 */
export function isNetworkTarget(target: string): boolean {
    return resolveManual(target) !== "serial";
}

/**
 * Whether an address is a network link: a listed network bridge, or a manual network target.
 * @param address - a resolved address
 */
export function isNetworkAddress(address: ResolvedAddress | null | undefined): boolean {
    if (!address) {
        return false;
    }
    if (address.type === "manual") {
        return isNetworkTarget(address.target);
    }
    return address.type === "tcp";
}

/**
 * Turns a string from outside the app into an address.
 *
 * Every source yields a manual address or nothing, so no string can select virtual mode or a
 * listed device. A deeplink must also pass the connect-deeplink rules: a ws://, wss:// or tcp://
 * URL with a host, no fragment, at most 512 characters. Bookmarks are sanitised by their store
 * before they get here.
 * @param text - the string as entered, linked or saved
 * @param source - where the string came from
 * @returns the manual address with its target, or null when the string is not acceptable
 */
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

/**
 * The address a selection connects to, with the manual target and virtual API version taken
 * from the settings now.
 * @param selection - the selected address
 * @param settings - the device store's portOverride and virtualApiVersion
 * @returns a new object, safe to keep after the selection or settings change
 */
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

/**
 * A listed-device address.
 * @param type - the list the device is in
 * @param id - the transport's id for it
 */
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

/**
 * Compares two addresses by value. Use this rather than `===`: the store hands out reactive
 * proxies, which are never identical to the objects they wrap.
 */
export function sameAddress(a: AnyAddress, b: AnyAddress): boolean {
    if (!a || !b) {
        return !a && !b;
    }
    if (a.type !== b.type) {
        return false;
    }
    return addressValue(a) === addressValue(b);
}

// The value that tells two addresses of one type apart; undefined for an unresolved selection.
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

/**
 * Whether a transport path names the device an address points at. A manual target that is a
 * serial path (/dev/rfcomm0) matches that path too, so removing it still disconnects.
 * @param address - the resolved address
 * @param path - a path a transport reported, for example in a removedDevice event
 */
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

/**
 * The string a transport is opened with: the device id, the manual target, or "virtual".
 * @param address - the address being connected to
 */
export function connectionPath(address: ConnectableAddress): string {
    if (address.type === "manual") {
        return address.target;
    }
    if (address.type === "virtual") {
        return "virtual";
    }
    return address.id;
}

/**
 * A short text for logs and messages: the device id, the manual target, or "virtual".
 * @param address - the address, or null for none
 */
export function describeAddress(address: ResolvedAddress | null | undefined): string {
    if (!address) {
        return "";
    }
    if (address.type === "usb") {
        return address.id;
    }
    return connectionPath(address);
}
