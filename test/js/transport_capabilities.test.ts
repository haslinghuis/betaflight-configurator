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

// ---------------------------------------------------------------------------
// The capabilities of each real transport class.
//
// The flags replace the old platform tests: AutoBackup tested a "capacitor-" path prefix, and
// canOpen() read a _hasRawTcp field. A wrong flag changes what the app does on one platform
// (for example, a backup on Android loses the device), so this table pins each value.
//
// The native APIs are mocked so that each constructor runs without a device or a plugin.
// ---------------------------------------------------------------------------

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
    ["WebSerial", { permissionPrompt: true, serialOptions: true, backupSupported: true, nativePort: true }],
    ["WebBluetooth", { permissionPrompt: true }],
    ["WebSocket", {}],
    ["VirtualSerial", {}],
    ["TauriSerial", { permissionPrompt: true, serialOptions: true, backupSupported: true }],
    ["TauriTcp", { rawTcp: true }],
    ["TauriBle", { permissionPrompt: true }],
    // No backupSupported: a close of the port on Android loses the device.
    ["CapacitorSerial", { permissionPrompt: true, serialOptions: true }],
    ["CapacitorTcp", { rawTcp: true }],
    ["CapacitorBle", { permissionPrompt: true }],
] as const;

describe("transport capabilities", () => {
    it.each(TRANSPORTS)("%s declares its capabilities", async (name, flags) => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(console, "log").mockImplementation(() => {});
        const { default: Transport } = await import(`../../src/js/protocols/${name}.ts`);

        const transport = new Transport({ monitorDevices: false });

        expect(transport.capabilities).toEqual({
            rawTcp: false,
            permissionPrompt: false,
            serialOptions: false,
            backupSupported: false,
            nativePort: false,
            ...flags,
        });
        vi.restoreAllMocks();
    });
});
