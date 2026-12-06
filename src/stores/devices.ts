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

import { defineStore } from "pinia";
import { computed, shallowReactive } from "vue";

/** A listed port, as the serial facade and the DFU protocol report it. */
export interface PortDevice {
    path: string;
    displayName: string;
    vendorId?: unknown;
    productId?: unknown;
}

/** The kinds of device the picker lists. "usb" is a board in DFU mode. */
export type DeviceType = "serial" | "usb" | "bluetooth" | "tcp";

export const DEVICE_TYPES: readonly DeviceType[] = ["serial", "usb", "bluetooth", "tcp"];

export function isDeviceType(value: unknown): value is DeviceType {
    return DEVICE_TYPES.includes(value as DeviceType);
}

function emptyLists(): Record<DeviceType, PortDevice[]> {
    return { serial: [], usb: [], bluetooth: [], tcp: [] };
}

/**
 * The devices the transports currently list, one list per connection type. DeviceHandler
 * writes them; the device picker, the flasher and the connection code read them.
 *
 * Each list is replaced as a whole rather than edited in place, so the record is only
 * shallowly reactive. That also keeps Vue from wrapping the transport handles the
 * entries carry (SerialPort, BluetoothDevice and the like) in proxies.
 */
export const useDevicesStore = defineStore("devices", () => {
    const lists = shallowReactive(emptyLists());

    /** Whether each connection type lists at least one device. */
    const available = computed(
        () =>
            Object.fromEntries(DEVICE_TYPES.map((type) => [type, lists[type].length > 0])) as Record<
                DeviceType,
                boolean
            >,
    );

    function setDevices(type: DeviceType, devices: PortDevice[]) {
        lists[type] = [...devices];
    }

    /** The listed device with this path, searching the given types (all of them by default). */
    function findByPath(
        path: string | null | undefined,
        types: readonly DeviceType[] = DEVICE_TYPES,
    ): PortDevice | undefined {
        if (!path) {
            return undefined;
        }
        for (const type of types) {
            const device = lists[type].find((port) => port.path === path);
            if (device) {
                return device;
            }
        }
        return undefined;
    }

    /** Empties every list. */
    function clear() {
        for (const type of DEVICE_TYPES) {
            lists[type] = [];
        }
    }

    return { lists, available, setDevices, findByPath, clear };
});
