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
 * The platform registry: the only module that chooses the serial transports, the DFU protocol and
 * the device types of the connect menu. MAVLink chooses its own transports.
 */

import type { SerialProtocol, SerialProtocolName } from "./serial";
import WebSerial from "./protocols/WebSerial";
import WebBluetooth from "./protocols/WebBluetooth";
import Websocket from "./protocols/WebSocket";
import VirtualSerial from "./protocols/VirtualSerial";
import CapacitorSerial from "./protocols/CapacitorSerial";
import CapacitorBle from "./protocols/CapacitorBle";
import CapacitorTcp from "./protocols/CapacitorTcp";
import TauriSerial from "./protocols/TauriSerial";
import TauriTcp from "./protocols/TauriTcp";
import TauriBle from "./protocols/TauriBle";
import defaultDfu, { UsbDfuProtocol } from "./protocols/usbdfu";
import CapacitorDfuTransport from "./protocols/CapacitorDfuTransport";
import TauriDfuTransport from "./protocols/TauriDfuTransport";
import { hasWebBluetooth, hasWebSerial, hasWebUsb, isAndroid, isTauri, isTauriMacOS } from "./utils/checkCompatibility";

/** A transport and the slot name the serial facade registers it under. */
export interface TransportSlot {
    name: SerialProtocolName;
    instance: SerialProtocol;
}

/** The device types the connect menu offers, and the device lists the app fills. */
export interface PlatformOptions {
    readonly serial: boolean;
    readonly bluetooth: boolean;
    readonly usb: boolean;
    /** The bridge list (mDNS). Only the Tauri shell browses for bridges. */
    readonly tcp: boolean;
}

type TransportClass = new () => SerialProtocol;

type Shell = "android" | "tauri" | "browser";

function shell(): Shell {
    if (isAndroid()) {
        return "android";
    }
    return isTauri() ? "tauri" : "browser";
}

/**
 * The Bluetooth transport of the Tauri shell. WebView2 (Windows) has Web Bluetooth. macOS uses the
 * native plugin. WebKitGTK 2.52 (Linux) has no Web Bluetooth, so Linux has none.
 */
function tauriBluetooth(): TransportClass | null {
    if (hasWebBluetooth()) {
        return WebBluetooth;
    }
    return isTauriMacOS() ? TauriBle : null;
}

/** The serial facade's slots for this platform, without the virtual slot. */
function transportClasses(): Array<[SerialProtocolName, TransportClass | null]> {
    switch (shell()) {
        case "android":
            return [
                ["serial", CapacitorSerial],
                ["bluetooth", CapacitorBle],
                ["tcp", CapacitorTcp],
            ];
        case "tauri":
            // Raw TCP uses the Rust tcp_* commands. ws:// and wss:// use the WebSocket API.
            return [
                ["serial", TauriSerial],
                ["bluetooth", tauriBluetooth()],
                ["tcp", TauriTcp],
                ["websocket", Websocket],
            ];
        case "browser":
            // A browser has no raw sockets, so its "tcp" slot is a WebSocket.
            return [
                ["serial", hasWebSerial() ? WebSerial : null],
                ["bluetooth", hasWebBluetooth() ? WebBluetooth : null],
                ["tcp", Websocket],
            ];
    }
}

/** Makes new instances of the transports of this platform, with the virtual slot last. */
export function createSerialTransports(): TransportSlot[] {
    const slots: TransportSlot[] = [];
    for (const [name, Transport] of transportClasses()) {
        if (Transport) {
            slots.push({ name, instance: new Transport() });
        }
    }
    slots.push({ name: "virtual", instance: new VirtualSerial() });
    return slots;
}

/**
 * The DFU transport of this platform. Android's system webview, WebKitGTK and WKWebView have no
 * WebUSB, so they use a native transport. WebView2 (Tauri on Windows) and Chromium have WebUSB.
 * A browser without WebUSB gets the WebUSB transport too, but it has no DFU device type.
 */
function dfuTransport(): "capacitor" | "tauri" | "webusb" {
    if (shell() === "android") {
        return "capacitor";
    }
    return shell() === "tauri" && !hasWebUsb() ? "tauri" : "webusb";
}

function createDfuProtocol(): UsbDfuProtocol {
    switch (dfuTransport()) {
        case "capacitor":
            return new UsbDfuProtocol(new CapacitorDfuTransport());
        case "tauri":
            return new UsbDfuProtocol(new TauriDfuTransport());
        case "webusb":
            return defaultDfu;
    }
}

let dfu: UsbDfuProtocol | null = null;

/** The DFU protocol of this platform. There is one for the app. */
export function getDfuProtocol(): UsbDfuProtocol {
    dfu ??= createDfuProtocol();
    return dfu;
}

let options: PlatformOptions | null = null;

/** The device types this platform offers. They do not change while the app runs. */
export function getPlatformOptions(): PlatformOptions {
    if (!options) {
        const slots = new Set(
            transportClasses()
                .filter(([, Transport]) => Transport)
                .map(([name]) => name),
        );
        options = Object.freeze({
            serial: slots.has("serial"),
            bluetooth: slots.has("bluetooth"),
            usb: dfuTransport() !== "webusb" || hasWebUsb(),
            tcp: shell() === "tauri",
        });
    }
    return options;
}
