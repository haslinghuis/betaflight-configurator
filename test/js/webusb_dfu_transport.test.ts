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
