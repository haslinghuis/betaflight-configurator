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

const { dfu } = vi.hoisted(() => ({
    dfu: {
        requestPermission: vi.fn(),
        dispatchEvent: vi.fn(),
        // The serial facade subscribes to the device events of the DFU protocol.
        addEventListener: vi.fn(),
        transport: undefined as { emitsAddedDeviceOnPermissionGrant?: boolean } | undefined,
    },
}));

vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (k: string) => k } }));
vi.mock("../../src/js/platform", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/js/platform")>()),
    getDfuProtocol: () => dfu,
}));

import STM32 from "../../src/js/protocols/webstm32";

describe("webstm32 DFU permission grant", () => {
    beforeEach(() => {
        dfu.requestPermission.mockReset();
        dfu.dispatchEvent.mockReset();
        dfu.transport = undefined;
    });

    // The board is already attached, so a WebUSB grant fires no connect event. Without the
    // addedDevice event nothing continues the flash, and the flash keeps its lease.
    it("continues the flash when the user grants the permission", async () => {
        const device = { usbDevice: {} };
        dfu.requestPermission.mockResolvedValue(device);

        await expect(STM32.grantDfuPermission()).resolves.toBe(true);

        expect(dfu.dispatchEvent).toHaveBeenCalledTimes(1);
        const event = dfu.dispatchEvent.mock.calls[0][0] as CustomEvent;
        expect(event.type).toBe("addedDevice");
        expect(event.detail).toBe(device);
    });

    it("does not continue the flash twice when the transport sends addedDevice itself", async () => {
        dfu.transport = { emitsAddedDeviceOnPermissionGrant: true };
        dfu.requestPermission.mockResolvedValue({ usbDevice: {} });

        await expect(STM32.grantDfuPermission()).resolves.toBe(true);

        expect(dfu.dispatchEvent).not.toHaveBeenCalled();
    });

    it("reports no grant when no device is picked", async () => {
        dfu.requestPermission.mockResolvedValue(null);

        await expect(STM32.grantDfuPermission()).resolves.toBe(false);

        expect(dfu.dispatchEvent).not.toHaveBeenCalled();
    });
});
