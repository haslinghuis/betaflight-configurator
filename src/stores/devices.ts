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
import { ref } from "vue";
import { get as getConfig, set as setConfig } from "../js/ConfigStorage";
import { isNetworkOnlyBrowser } from "../js/utils/checkCompatibility";
import { isExpertModeEnabled } from "../js/utils/isExpertModeEnabled";
import {
    resolveAddress,
    type DeviceAddress,
    type ListedAddress,
    type ListedType,
    type ResolvedAddress,
} from "../js/device_address";
import type { SerialDevice } from "../js/protocols/SerialTransport";

export const DEVICE_TYPES: readonly ListedType[] = ["serial", "usb", "bluetooth", "tcp"];

/** The baud rate every serial connection opens with. */
export const DEFAULT_BAUDS = 115200;

// A browser has no raw sockets, so it reaches SITL through the websockify port (see sitlBookmark()).
const DEFAULT_NETWORK_TARGET = "ws://127.0.0.1:6761";

// Plain values only: the transports keep the native handles.
function toEntry(device: SerialDevice): SerialDevice {
    return {
        path: device.path,
        displayName: device.displayName,
        vendorId: device.vendorId,
        productId: device.productId,
    };
}

/** The device lists and the device picker state. Discovery fills the lists and sets the selection. */
export const useDevicesStore = defineStore("devices", () => {
    const lists = ref<Record<ListedType, SerialDevice[]>>({ serial: [], usb: [], bluetooth: [], tcp: [] });

    // null when nothing is selected. Not persisted.
    const selected = ref<DeviceAddress | null>(null);
    const portOverride = ref<string>(
        getConfig("portOverride", isNetworkOnlyBrowser() ? DEFAULT_NETWORK_TARGET : "/dev/rfcomm0")
            .portOverride as string,
    );
    // Stored under its historical key; it is the MSP API version virtual mode emulates.
    const virtualApiVersion = ref<string>(getConfig("virtualMspVersion", "1.46.0").virtualMspVersion as string);
    const autoConnect = ref<boolean>(Boolean(getConfig("autoConnect", false).autoConnect));
    const pickerDisabled = ref(false);

    const showVirtualMode = ref<boolean>(Boolean(getConfig("showVirtualMode", false).showVirtualMode));
    const showManualMode = ref<boolean>(Boolean(getConfig("showManualMode", false).showManualMode));
    const showAllSerialDevices = ref<boolean>(Boolean(getConfig("showAllSerialDevices", false).showAllSerialDevices));

    function setDevices(type: ListedType, devices: SerialDevice[]): void {
        lists.value[type] = devices.map(toEntry);
    }

    /** Whether any device of a type is listed. */
    function available(type: ListedType): boolean {
        return lists.value[type].length > 0;
    }

    /** The listed device an address names, from the list of its type. */
    function findDevice(address: ListedAddress | null | undefined): SerialDevice | undefined {
        if (!address) {
            return undefined;
        }
        return lists.value[address.type].find((entry) => entry.path === address.id);
    }

    /**
     * The manual entry needs expert mode, except on a network-only browser, where it is the only
     * way to reach a flight controller. A function: expert mode is not store state.
     */
    function manualModeAvailable(): boolean {
        return isNetworkOnlyBrowser() || (showManualMode.value && isExpertModeEnabled());
    }

    function select(address: DeviceAddress | null): void {
        // A copy, so the caller's object cannot change the selection behind the store's back.
        selected.value = address ? { ...address } : null;
    }

    /** The selection as it would connect now, or null when nothing is selected. */
    function resolvedSelection(): ResolvedAddress | null {
        return selected.value
            ? resolveAddress(selected.value, {
                  portOverride: portOverride.value,
                  virtualApiVersion: virtualApiVersion.value,
              })
            : null;
    }

    function setPortOverride(value: string): void {
        portOverride.value = value;
        setConfig({ portOverride: value });
    }

    function setVirtualApiVersion(value: string): void {
        virtualApiVersion.value = value;
        setConfig({ virtualMspVersion: value });
    }

    function setAutoConnect(value: boolean): void {
        autoConnect.value = value;
        setConfig({ autoConnect: value });
    }

    function setPickerDisabled(value: boolean): void {
        pickerDisabled.value = value;
    }

    function setShowVirtualMode(value: boolean): void {
        showVirtualMode.value = value;
        setConfig({ showVirtualMode: value });
    }

    function setShowManualMode(value: boolean): void {
        showManualMode.value = value;
        setConfig({ showManualMode: value });
    }

    function setShowAllSerialDevices(value: boolean): void {
        showAllSerialDevices.value = value;
        setConfig({ showAllSerialDevices: value });
    }

    return {
        lists,
        selected,
        portOverride,
        virtualApiVersion,
        autoConnect,
        pickerDisabled,
        showVirtualMode,
        showManualMode,
        showAllSerialDevices,
        setDevices,
        available,
        findDevice,
        manualModeAvailable,
        select,
        resolvedSelection,
        setPortOverride,
        setVirtualApiVersion,
        setAutoConnect,
        setPickerDisabled,
        setShowVirtualMode,
        setShowManualMode,
        setShowAllSerialDevices,
    };
});
