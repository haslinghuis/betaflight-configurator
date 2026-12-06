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

import WebUsbDfuTransport, { type WebUsbDevice } from "../../src/js/protocols/WebUsbDfuTransport";

// DeviceHandler finds the connected DFU device by looking up getConnectedDevice() in the usb
// device list, which holds the paths createPort() gives. Both must produce the same path.
describe("WebUsbDfuTransport.getConnectedDevice", () => {
    const device = (fields: Partial<WebUsbDevice>) =>
        ({ vendorId: 0x0483, productId: 0xdf11, productName: "STM32 BOOTLOADER", ...fields }) as WebUsbDevice;

    it.each([
        ["with a serial number", device({ serialNumber: "316B387E3331" }), "usb_316B387E3331"],
        ["without a serial number", device({}), "usb_1155_57105"],
    ])("reports the listed path for a device %s", (_label, usbDevice, path) => {
        const transport = new WebUsbDfuTransport();
        transport.usbDevice = usbDevice;

        expect(transport.createPort(usbDevice).path).toBe(path);
        expect(transport.getConnectedDevice()).toBe(path);
    });

    it("reports null when no device is open", () => {
        expect(new WebUsbDfuTransport().getConnectedDevice()).toBeNull();
    });
});
