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

import { describe, expect, it, vi } from "vitest";

// A wrong flag changes what the app does on one platform, so this table pins each value.

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@capacitor/core", () => ({
    Capacitor: { isNativePlatform: () => false, getPlatform: () => "web" },
    registerPlugin: () => undefined,
}));
vi.mock("../../src/stores/appInfo", () => ({ useAppInfoStore: () => ({ operatingSystem: "Linux" }) }));
vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));
vi.mock("../../src/js/gui_log", () => ({ gui_log: vi.fn() }));

const TRANSPORTS = [
    // The only transport that hands esptool-js a W3C SerialPort.
    ["WebSerial", { serialOptions: true, backupSupported: true, nativePort: true }],
    ["WebBluetooth", {}],
    ["WebSocket", {}],
    ["VirtualSerial", {}],
    ["TauriSerial", { serialOptions: true, backupSupported: true }],
    ["TauriTcp", { rawTcp: true }],
    ["TauriBle", {}],
    // No backupSupported: a close of the port on Android loses the device.
    ["CapacitorSerial", { serialOptions: true }],
    ["CapacitorTcp", { rawTcp: true }],
    ["CapacitorBle", {}],
] as const;

describe("transport capabilities", () => {
    it.each(TRANSPORTS)("%s declares its capabilities", async (name, flags) => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(console, "log").mockImplementation(() => {});
        const { default: Transport } = await import(`../../src/js/protocols/${name}.ts`);

        const transport = new Transport({ monitorDevices: false });

        expect(transport.capabilities).toEqual({
            rawTcp: false,
            serialOptions: false,
            backupSupported: false,
            nativePort: false,
            ...flags,
        });
        vi.restoreAllMocks();
    });
});
