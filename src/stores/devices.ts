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

/** The kinds of device the app lists, one list each. */
export type DeviceType = ListedType;

export const DEVICE_TYPES: readonly DeviceType[] = ["serial", "usb", "bluetooth", "tcp"];

/** A listed device: plain values only, no native handles (the transports keep those). */
export interface DeviceEntry {
    path: string;
    displayName: string;
    vendorId?: unknown;
    productId?: unknown;
}

/** The baud rate every serial connection opens with. */
export const DEFAULT_BAUDS = 115200;

// Where a network-only browser starts looking. A browser has no raw sockets, so it reaches
// SITL through the websockify proxy's own port rather than the raw 5761 — the same address
// the seeded SITL bookmark uses, see sitlBookmark() in stores/connectionBookmarks.ts.
const DEFAULT_NETWORK_TARGET = "ws://127.0.0.1:6761";

function toEntry(device: DeviceEntry): DeviceEntry {
    return {
        path: device.path,
        displayName: device.displayName,
        vendorId: device.vendorId,
        productId: device.productId,
    };
}

/**
 * The device lists and the device picker's state. DeviceHandler fills the lists from the device
 * sources and owns the selection policy; components and modules read from here.
 */
export const useDevicesStore = defineStore("devices", () => {
    const lists = ref<Record<DeviceType, DeviceEntry[]>>({ serial: [], usb: [], bluetooth: [], tcp: [] });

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

    function setDevices(type: DeviceType, devices: DeviceEntry[]): void {
        lists.value[type] = devices.map(toEntry);
    }

    /** Whether any device of a type is listed. */
    function available(type: DeviceType): boolean {
        return lists.value[type].length > 0;
    }

    /** The listed device an address names, from the list of its type. */
    function findDevice(address: ListedAddress | null | undefined): DeviceEntry | undefined {
        if (!address) {
            return undefined;
        }
        return lists.value[address.type].find((entry) => entry.path === address.id);
    }

    /** Whether a path is listed as a device of this type. */
    function isListed(type: DeviceType, path: string | null | undefined): boolean {
        return !!path && lists.value[type].some((entry) => entry.path === path);
    }

    /**
     * The manual entry is a development option behind expert mode, except on a network-only
     * browser. There it is the only way to reach a flight controller, so neither expert mode nor
     * a development-option reset may take it away. A function, not a getter: expert mode is read
     * from outside the store.
     */
    function manualModeAvailable(): boolean {
        return isNetworkOnlyBrowser() || (showManualMode.value && isExpertModeEnabled());
    }

    function select(address: DeviceAddress | null): void {
        // A copy, so the caller's object cannot change the selection behind the store's back.
        selected.value = address ? { ...address } : null;
    }

    /**
     * The selection as it would connect now: a manual selection with the current portOverride, a
     * virtual one with the current API version.
     * @returns a new object, or null when nothing is selected
     */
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
        isListed,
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
