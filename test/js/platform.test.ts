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

import { beforeEach, describe, expect, it, vi } from "vitest";

// The platform registry, on each platform. The transports are stubs named after their class, and
// the checks of the runtime are set per test.

const runtime = vi.hoisted(() => ({
    android: false,
    tauri: false,
    macos: false,
    webSerial: false,
    webBluetooth: false,
    webUsb: false,
}));

vi.mock("../../src/js/utils/checkCompatibility", () => ({
    isAndroid: () => runtime.android,
    isTauri: () => runtime.tauri,
    isTauriMacOS: () => runtime.tauri && runtime.macos,
    hasWebSerial: () => runtime.webSerial,
    hasWebBluetooth: () => runtime.webBluetooth,
    hasWebUsb: () => runtime.webUsb,
}));

const { named } = vi.hoisted(() => ({
    named: (name: string) => ({ default: { [name]: class {} }[name] }),
}));

vi.mock("../../src/js/protocols/WebSerial", () => named("WebSerial"));
vi.mock("../../src/js/protocols/WebBluetooth", () => named("WebBluetooth"));
vi.mock("../../src/js/protocols/WebSocket", () => named("Websocket"));
vi.mock("../../src/js/protocols/VirtualSerial", () => named("VirtualSerial"));
vi.mock("../../src/js/protocols/CapacitorSerial", () => named("CapacitorSerial"));
vi.mock("../../src/js/protocols/CapacitorBle", () => named("CapacitorBle"));
vi.mock("../../src/js/protocols/CapacitorTcp", () => named("CapacitorTcp"));
vi.mock("../../src/js/protocols/TauriSerial", () => named("TauriSerial"));
vi.mock("../../src/js/protocols/TauriTcp", () => named("TauriTcp"));
vi.mock("../../src/js/protocols/TauriBle", () => named("TauriBle"));
vi.mock("../../src/js/protocols/CapacitorDfuTransport", () => named("CapacitorDfuTransport"));
vi.mock("../../src/js/protocols/TauriDfuTransport", () => named("TauriDfuTransport"));
vi.mock("../../src/js/protocols/usbdfu", () => ({
    default: { transport: { constructor: { name: "WebUsbDfuTransport" } } },
    UsbDfuProtocol: class {
        constructor(readonly transport: unknown) {}
    },
}));

type Runtime = typeof runtime;

/**
 * Loads a new registry for a runtime. The registry keeps its DFU protocol and options once made.
 * @param on - the runtime checks that are true
 * @returns the registry module
 */
async function loadPlatform(on: Partial<Runtime>) {
    Object.assign(runtime, {
        android: false,
        tauri: false,
        macos: false,
        webSerial: false,
        webBluetooth: false,
        webUsb: false,
        ...on,
    });
    vi.resetModules();
    return import("../../src/js/platform");
}

/** The slot table, as slot name → transport class name. */
function slotTable(platform: Awaited<ReturnType<typeof loadPlatform>>): Record<string, string> {
    return Object.fromEntries(
        platform.createSerialTransports().map(({ name, instance }) => [name, instance.constructor.name]),
    );
}

function dfuTransportName(platform: Awaited<ReturnType<typeof loadPlatform>>): string {
    return (platform.getDfuProtocol().transport as object).constructor.name;
}

const PLATFORMS: Array<{
    name: string;
    on: Partial<Runtime>;
    slots: Record<string, string>;
    dfu: string;
    options: { serial: boolean; bluetooth: boolean; usb: boolean; tcp: boolean };
}> = [
    {
        name: "Android",
        on: { android: true },
        slots: { serial: "CapacitorSerial", bluetooth: "CapacitorBle", tcp: "CapacitorTcp", virtual: "VirtualSerial" },
        dfu: "CapacitorDfuTransport",
        options: { serial: true, bluetooth: true, usb: true, tcp: false },
    },
    {
        // WebKitGTK has no Web Serial, Web Bluetooth or WebUSB. The native BLE plugin is not built.
        name: "Tauri on Linux",
        on: { tauri: true },
        slots: { serial: "TauriSerial", tcp: "TauriTcp", websocket: "Websocket", virtual: "VirtualSerial" },
        dfu: "TauriDfuTransport",
        options: { serial: true, bluetooth: false, usb: true, tcp: true },
    },
    {
        // WKWebView has no Web Bluetooth or WebUSB, so both go native.
        name: "Tauri on macOS",
        on: { tauri: true, macos: true },
        slots: {
            serial: "TauriSerial",
            bluetooth: "TauriBle",
            tcp: "TauriTcp",
            websocket: "Websocket",
            virtual: "VirtualSerial",
        },
        dfu: "TauriDfuTransport",
        options: { serial: true, bluetooth: true, usb: true, tcp: true },
    },
    {
        // WebView2 is Chromium: it has Web Bluetooth and WebUSB. Serial stays native.
        name: "Tauri on Windows",
        on: { tauri: true, webSerial: true, webBluetooth: true, webUsb: true },
        slots: {
            serial: "TauriSerial",
            bluetooth: "WebBluetooth",
            tcp: "TauriTcp",
            websocket: "Websocket",
            virtual: "VirtualSerial",
        },
        dfu: "WebUsbDfuTransport",
        options: { serial: true, bluetooth: true, usb: true, tcp: true },
    },
    {
        name: "a Chromium browser",
        on: { webSerial: true, webBluetooth: true, webUsb: true },
        slots: { serial: "WebSerial", bluetooth: "WebBluetooth", tcp: "Websocket", virtual: "VirtualSerial" },
        dfu: "WebUsbDfuTransport",
        options: { serial: true, bluetooth: true, usb: true, tcp: false },
    },
    {
        // Firefox and Safari: only the network and virtual slots.
        name: "a browser without device APIs",
        on: {},
        slots: { tcp: "Websocket", virtual: "VirtualSerial" },
        dfu: "WebUsbDfuTransport",
        options: { serial: false, bluetooth: false, usb: false, tcp: false },
    },
];

describe.each(PLATFORMS)("platform registry — $name", ({ on, slots, dfu, options }) => {
    let platform: Awaited<ReturnType<typeof loadPlatform>>;

    beforeEach(async () => {
        platform = await loadPlatform(on);
    });

    it("makes the transports of this platform", () => {
        expect(slotTable(platform)).toEqual(slots);
    });

    it("chooses the DFU transport", () => {
        expect(dfuTransportName(platform)).toBe(dfu);
    });

    it("offers the device types it has transports for", () => {
        expect(platform.getPlatformOptions()).toEqual(options);
        expect(platform.getPlatformOptions().serial).toBe("serial" in slots);
        expect(platform.getPlatformOptions().bluetooth).toBe("bluetooth" in slots);
    });
});

describe("platform registry — instances", () => {
    it("makes new serial transports on each call", async () => {
        const platform = await loadPlatform({ webSerial: true });
        const [first] = platform.createSerialTransports();
        const [second] = platform.createSerialTransports();
        expect(first.instance).not.toBe(second.instance);
    });

    it("keeps one DFU protocol for the app", async () => {
        const platform = await loadPlatform({ tauri: true });
        expect(platform.getDfuProtocol()).toBe(platform.getDfuProtocol());
    });
});
