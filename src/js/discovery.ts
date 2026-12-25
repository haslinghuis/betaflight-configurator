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

import { watch } from "vue";
import { EventBus } from "../components/eventBus";
import { serial, type SerialDevice } from "./serial";
import { getDfuProtocol, getPlatformOptions } from "./platform";
import { isFlightControllerUsbDevice } from "./protocols/devices";
import { isExpertModeEnabled } from "./utils/isExpertModeEnabled";
import { checkCompatibility, isAndroid } from "./utils/checkCompatibility";
import { DEVICE_TYPES, useDevicesStore } from "../stores/devices";
import { useConnectionStore } from "../stores/connection";
import {
    isListedAddress,
    listedAddress,
    sameAddress,
    type DeviceAddress,
    type ListedAddress,
    type ListedType,
} from "./device_address";
import { getConnectionManager, getConnectionState } from "../stores/connectionInstances";

const dfuProtocol = getDfuProtocol();

/** From describeDevice(): the USB ids let a rebooted device be matched under a new path. */
export type DeviceDescriptor = Pick<SerialDevice, "path" | "vendorId" | "productId">;

/** A device event of the serial facade. The facade tags it with its device type. */
type DeviceEvent = SerialDevice & { protocolType: ListedType };

// The names of a flight controller on a port with no USB ids, such as a Bluetooth module.
const DEVICE_FILTER = ["AT32", "CP210", "SPR", "STM"];

// Transports mark a port without USB ids differently: undefined (Tauri), "unknown" (Bluetooth)
// or 0 (TCP, WebSocket, Capacitor BLE).
function hasUsbIds(device: SerialDevice): boolean {
    return typeof device.vendorId === "number" && device.vendorId !== 0;
}

/** Whether a port is recognisably a flight controller: by its USB ids, or by name where it has none. */
function isRecognisedDevice(device: SerialDevice): boolean {
    if (hasUsbIds(device)) {
        return isFlightControllerUsbDevice(device.vendorId, device.productId);
    }
    return DEVICE_FILTER.some((filter) => device.displayName.includes(filter));
}

function firstRecognised(type: ListedType, ports: SerialDevice[]): ListedAddress | undefined {
    const path = ports.find(isRecognisedDevice)?.path;
    return path ? listedAddress(type, path) : undefined;
}

function selectionIs(selection: DeviceAddress | null, path: string): boolean {
    return isListedAddress(selection) && selection.id === path;
}

function eventDetail<T>(event: Event): T {
    return (event as CustomEvent<T>).detail;
}

// How the log names each list.
const LIST_LABELS: Record<ListedType, string> = { serial: "serial", usb: "DFU", bluetooth: "bluetooth", tcp: "bridge" };

/** True when both lists hold the same paths in the same order. */
function samePaths(a: SerialDevice[], b: SerialDevice[]) {
    return a.length === b.length && a.every((device, index) => device.path === b[index].path);
}

/** Fills the device store from the serial facade and the DFU protocol, and sets the selection. */
class Discovery {
    logHead = "[DISCOVERY]";

    constructor() {
        checkCompatibility();

        const available = getPlatformOptions();
        console.log(`${this.logHead} Bluetooth available: ${available.bluetooth}`);
        console.log(`${this.logHead} Serial available: ${available.serial}`);
        console.log(`${this.logHead} DFU available: ${available.usb}`);
    }

    /** Starts to listen for device events and fills the lists. Call it after Pinia is active. */
    initialize() {
        const store = useDevicesStore();

        // The development options change which fallbacks the selection may use.
        watch(
            () => [store.showVirtualMode, store.showManualMode, store.showAllSerialDevices],
            () => this.selectActivePort(),
        );

        serial.addEventListener("addedDevice", (event) => {
            const detail = eventDetail<DeviceEvent | undefined>(event);
            if (detail) {
                this.handleDeviceAdded(detail, detail.protocolType);
            }
        });
        serial.addEventListener("removedDevice", (event) => this.removedDevice(eventDetail(event)));

        void this.refreshAllDeviceLists();
    }

    async refreshAllDeviceLists() {
        return Promise.all(DEVICE_TYPES.map((type) => this.updateDeviceList(type))).then(() => {
            this.selectActivePort();
        });
    }

    removedDevice({ path, protocolType }: DeviceEvent) {
        console.log(`${this.logHead} Device removal event received:`, path);

        const wasSelectedPort = selectionIs(useDevicesStore().selected, path);

        void this.updateDeviceList(protocolType).then(() => {
            // A DFU removal always selects again. Another removal selects again only when its device was selected.
            if (wasSelectedPort || protocolType === "usb") {
                this.selectActivePort();
            }
            if (wasSelectedPort) {
                EventBus.$emit("device-handler:device-removed", path);
            }
        });
    }

    /**
     * Asks the user for access to a device, then lists and selects it. Returns the granted device
     * also when the selection stays on a connected device or a manual target. Null on cancel.
     */
    async requestDevicePermission(protocol: "serial" | "bluetooth" | "usb"): Promise<ListedAddress | null> {
        try {
            const port = await (protocol === "usb"
                ? dfuProtocol.requestPermission()
                : // eslint-disable-next-line no-restricted-properties
                  serial.requestPermissionDevice(useDevicesStore().showAllSerialDevices, protocol));

            if (!port) {
                console.log(`${this.logHead} Permission request cancelled or failed for ${protocol} device`);
                return null;
            }

            console.log(`${this.logHead} Permission granted for ${protocol} device:`, port);

            await this.updateDeviceList(protocol);

            const granted = listedAddress(protocol, port.path);
            this.selectActivePort(granted);
            return granted;
        } catch (error) {
            console.error(`${this.logHead} Error requesting permission for ${protocol} device:`, error);
            return null;
        }
    }

    sortPorts(ports: SerialDevice[]) {
        // Sort a copy: the list can belong to a transport.
        return [...ports].sort(function (a, b) {
            const locale = typeof window !== "undefined" && window.navigator ? window.navigator.language : "en";

            return a.path.localeCompare(b.path, locale, {
                numeric: true,
                sensitivity: "base",
            });
        });
    }

    /**
     * Describes a listed serial or Bluetooth device, to find it after a reboot. It usually comes
     * back under a new path, so the USB ids go with it. Null for other addresses.
     */
    describeDevice(address: DeviceAddress | null | undefined): DeviceDescriptor | null {
        if (!isListedAddress(address) || (address.type !== "serial" && address.type !== "bluetooth")) {
            return null;
        }
        const device = useDevicesStore().findDevice(address);

        return device ? { path: device.path, vendorId: device.vendorId, productId: device.productId } : null;
    }

    /**
     * The listed device with the path of a descriptor, else with the same USB ids. A port with no
     * ids does not match by ids, else it matches every other port with no ids.
     */
    findDescribedDevice(target: DeviceDescriptor | null | undefined): ListedAddress | undefined {
        if (!target) {
            return undefined;
        }

        const { lists } = useDevicesStore();
        const devices: [ListedType, SerialDevice][] = [
            ...lists.serial.map((device): [ListedType, SerialDevice] => ["serial", device]),
            ...lists.bluetooth.map((device): [ListedType, SerialDevice] => ["bluetooth", device]),
        ];
        const byPath = devices.find(([, device]) => device.path === target.path);
        const match =
            byPath || target.vendorId === undefined || target.productId === undefined
                ? byPath
                : devices.find(
                      ([, device]) => device.vendorId === target.vendorId && device.productId === target.productId,
                  );

        return match ? listedAddress(match[0], match[1].path) : undefined;
    }

    /** True when the address is a listed device that its list still holds. */
    isListedDevice(address: DeviceAddress | null | undefined): boolean {
        return isListedAddress(address) && !!useDevicesStore().findDevice(address);
    }

    /** The listed device of the session, else of the link that an operation lease opened. */
    private connectedDevice(): ListedAddress | undefined {
        const candidates = [useConnectionStore().connectedTo, getConnectionManager().operation?.linkAddress];
        return candidates.find((address): address is ListedAddress => this.isListedDevice(address));
    }

    /** The device to select when nothing is connected, in order of preference. */
    private fallbackAddress(suggestedDevice: ListedAddress | false | null | undefined): DeviceAddress | null {
        const store = useDevicesStore();
        const { lists } = store;
        const recognised =
            // During a reboot, prefer the rebooted device, so that a device added meanwhile does not
            // take the reconnect. If it is not back, the rules below apply.
            this.findDescribedDevice(getConnectionState().rebootTarget?.device) ||
            // The suggested device can be gone again (on Linux, ModemManager removes and adds a
            // CDC-ACM node). Do not select a path that the transport does not list.
            (suggestedDevice && this.isListedDevice(suggestedDevice) ? suggestedDevice : undefined) ||
            // Otherwise some USB, then serial, then Bluetooth port that the filter recognises.
            firstRecognised("usb", lists.usb) ||
            firstRecognised("serial", lists.serial) ||
            firstRecognised("bluetooth", lists.bluetooth);

        if (recognised) {
            return recognised;
        }

        // During a reconnect, keep the last selection. The device is away for a short time only,
        // and a virtual or manual fallback would take the reconnect.
        if (getConnectionState().isReconnecting) {
            return store.selected;
        }

        // On Android, Connect asks for USB permission only when nothing is selected. A virtual or
        // manual default would take that first press.
        if (isAndroid()) {
            return null;
        }

        if (isExpertModeEnabled() && store.showVirtualMode) {
            return { type: "virtual" };
        }
        if (store.manualModeAvailable()) {
            return { type: "manual" };
        }

        return null;
    }

    /** Selects the connected device, else the best fallback. Prefers suggestedDevice, a device that was just added or granted. */
    selectActivePort(suggestedDevice: ListedAddress | false | null | undefined = false): DeviceAddress | null {
        const connected = this.connectedDevice();
        if (connected) {
            console.log(`${this.logHead} Using connected device: ${connected.id}`);
            return connected;
        }

        // A manual target is in no device list. Keep the selection while it opens, is open, or a
        // reboot waits for it, else a device event moves the reconnect to another device.
        const connectionStore = useConnectionStore();
        if (
            connectionStore.connectingTo?.type === "manual" ||
            connectionStore.connectedTo?.type === "manual" ||
            getConnectionState().rebootTarget?.address?.type === "manual"
        ) {
            return useDevicesStore().selected;
        }

        const selected = this.fallbackAddress(suggestedDevice);

        const store = useDevicesStore();
        const changed = !sameAddress(store.selected, selected);
        store.select(selected);

        // One plug-in gives a burst of events. Log the selection only when it changes.
        if (changed) {
            console.log(`${this.logHead} Automatically selected device is`, selected, "- suggested:", suggestedDevice);
        }

        return selected;
    }

    handleDeviceAdded(device: SerialDevice, deviceType: ListedType) {
        console.log(`${this.logHead} ${deviceType} device added:`, device);

        const updatePromise = this.updateDeviceList(deviceType);

        const suggested = listedAddress(deviceType, device.path);
        void updatePromise.then(() => {
            const selected = this.selectActivePort(suggested);

            if (sameAddress(selected, suggested)) {
                // A DFU device continues a flash; another device may start the auto-connect.
                const kind = suggested.type === "usb" ? "usb" : "serial";
                EventBus.$emit(`device-handler:auto-select-${kind}-device`, suggested.id);
            }
        });
    }

    /** Reads the device list of one type from its transport and stores it. */
    async updateDeviceList(protocol: ListedType): Promise<SerialDevice[]> {
        let ports: SerialDevice[] = [];

        try {
            if (getPlatformOptions()[protocol]) {
                ports = protocol === "usb" ? await dfuProtocol.getDevices() : await serial.getDevices(protocol);
            }

            const orderedPorts = this.sortPorts(ports);

            const store = useDevicesStore();
            const previousPorts = store.lists[protocol];
            store.setDevices(protocol, orderedPorts);

            // A burst of device events refreshes the same list many times. Log it only on a change.
            if (!samePaths(orderedPorts, previousPorts)) {
                console.log(`${this.logHead} Found ${LIST_LABELS[protocol]} port(s)`, orderedPorts);
            }

            return orderedPorts;
        } catch (error) {
            console.error(`${this.logHead} Error updating ${protocol} devices:`, error);
            return [];
        }
    }
}

// Plain, not reactive: what components display lives in the device store.
export default new Discovery();
