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

import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { computed, isProxy } from "vue";
import { useDevicesStore } from "../../src/stores/devices";

describe("useDevicesStore", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
    });

    it("starts with every list empty and nothing available", () => {
        const devices = useDevicesStore();
        expect(devices.lists).toEqual({ serial: [], usb: [], bluetooth: [], tcp: [] });
        expect(devices.available).toEqual({ serial: false, usb: false, bluetooth: false, tcp: false });
    });

    it("derives availability from the list length", () => {
        const devices = useDevicesStore();
        devices.setDevices("usb", [{ path: "usb_1", displayName: "DFU" }]);
        expect(devices.available.usb).toBe(true);
        expect(devices.available.serial).toBe(false);

        devices.setDevices("usb", []);
        expect(devices.available.usb).toBe(false);
    });

    it("finds a device by path, limited to the given types", () => {
        const devices = useDevicesStore();
        const ble = { path: "bluetooth_1", displayName: "BLE" };
        devices.setDevices("bluetooth", [ble]);

        expect(devices.findByPath("bluetooth_1")).toEqual(ble);
        expect(devices.findByPath("bluetooth_1", ["serial"])).toBeUndefined();
        expect(devices.findByPath(null)).toBeUndefined();
    });

    it("re-runs a computed over a list when that list is replaced", () => {
        const devices = useDevicesStore();
        const serial = computed(() => devices.lists.serial.map((d) => d.path));
        expect(serial.value).toEqual([]);

        devices.setDevices("serial", [{ path: "/dev/ttyACM0", displayName: "STM32" }]);
        expect(serial.value).toEqual(["/dev/ttyACM0"]);
    });

    // The entries carry transport handles (SerialPort, BluetoothDevice); Vue must not proxy them.
    it("keeps the listed entries unproxied", () => {
        const devices = useDevicesStore();
        devices.setDevices("serial", [{ path: "/dev/ttyACM0", displayName: "STM32" }]);
        expect(isProxy(devices.lists.serial[0])).toBe(false);
    });

    it("clear() empties every list", () => {
        const devices = useDevicesStore();
        devices.setDevices("serial", [{ path: "a", displayName: "a" }]);
        devices.setDevices("tcp", [{ path: "tcp://b", displayName: "b" }]);
        devices.clear();
        expect(devices.available).toEqual({ serial: false, usb: false, bluetooth: false, tcp: false });
    });
});
