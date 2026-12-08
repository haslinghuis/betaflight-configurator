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
import { serial, type SerialProtocolName } from "./serial";
import { getConnectionState } from "./connection_state";
import defaultDfu, { UsbDfuProtocol } from "./protocols/usbdfu";
import CapacitorDfuTransport from "./protocols/CapacitorDfuTransport";
import TauriDfuTransport from "./protocols/TauriDfuTransport";
import { isExpertModeEnabled } from "./utils/isExpertModeEnabled";
import {
    checkCompatibility,
    checkBluetoothSupport,
    checkSerialSupport,
    checkUsbSupport,
    isAndroid,
    isTauri,
    usesNativeDfu,
} from "./utils/checkCompatibility";
import { useDevicesStore, type DeviceEntry, type DeviceType } from "../stores/devices";
import { useConnectionStore } from "../stores/connection";
import { isListedAddress, listedAddress, sameAddress, type DeviceAddress, type ListedAddress } from "./device_address";

export { DEFAULT_BAUDS, type DeviceType } from "../stores/devices";

// Create the platform-appropriate DFU protocol instance.
// On Android, use the native Capacitor transport. In the Tauri app on Linux and
// macOS, whose webviews have no WebUSB, use the native Tauri transport. Everywhere
// else, use the default WEBUSBDFU singleton (WebUSB).
function createDfuProtocol() {
    if (isAndroid()) {
        return new UsbDfuProtocol(new CapacitorDfuTransport());
    }
    if (usesNativeDfu()) {
        return new UsbDfuProtocol(new TauriDfuTransport());
    }
    return defaultDfu;
}

const dfuProtocol = createDfuProtocol();

/** A listed port, as the serial facade and the DFU protocol report it. */
export type PortDevice = DeviceEntry;

/** From describeDevice(): the USB ids let a rebooted device be matched under a new path. */
export interface DeviceDescriptor {
    path: string;
    vendorId: unknown;
    productId: unknown;
}

/**
 * The device list an event from the serial facade belongs in. The facade tags every forwarded
 * device with the slot it came from; Tauri registers WebSocket in a slot of its own, which is
 * still a network link.
 */
function deviceTypeForSlot(slot: SerialProtocolName | undefined): DeviceType | undefined {
    return slot ? SLOT_TYPES[slot] : undefined;
}

const SLOT_TYPES: Partial<Record<SerialProtocolName, DeviceType>> = {
    serial: "serial",
    bluetooth: "bluetooth",
    tcp: "tcp",
    websocket: "tcp",
};

// The lists the serial facade fills; DFU devices come from the DFU protocol.
const SERIAL_FACADE_TYPES: readonly DeviceType[] = ["serial", "bluetooth", "tcp"];

// Names of the USB-serial bridges and MCUs a flight controller usually enumerates as.
const DEVICE_FILTER = ["AT32", "CP210", "SPR", "STM"];

function firstRecognised(type: DeviceType, ports: PortDevice[]): ListedAddress | undefined {
    const path = ports.find((device) => DEVICE_FILTER.some((filter) => device.displayName.includes(filter)))?.path;
    return path ? listedAddress(type, path) : undefined;
}

// Whether the selection names the listed device with this path.
function selectionIs(selection: DeviceAddress | null, path: string): boolean {
    return isListedAddress(selection) && selection.id === path;
}

// The serial facade and the DFU protocol announce devices as CustomEvents carrying the device.
function eventDetail<T>(event: Event): T {
    return (event as CustomEvent<T>).detail;
}

// How the log names each list.
const LIST_LABELS: Record<DeviceType, string> = { serial: "serial", usb: "DFU", bluetooth: "bluetooth", tcp: "bridge" };

/** True when both lists hold the same paths in the same order. */
function samePaths(a: PortDevice[], b: PortDevice[]) {
    return a.length === b.length && a.every((device, index) => device.path === b[index].path);
}

/**
 * Fills the device store from the device sources (the serial facade and the DFU protocol) and
 * owns the selection policy. The lists and the picker state live in the store; this class keeps
 * only what is fixed for the platform.
 *
 * "Reconnect in progress" is the connection state being in REBOOTING/RECONNECTING, read in
 * selectActivePort() via getConnectionState().isReconnecting; the previously-selected port stays
 * put as the reconnect target.
 */
class DeviceHandler {
    logHead = "[DEVICEHANDLER]";

    // Fixed for the platform, set once in the constructor.
    showBluetoothOption: boolean;
    showSerialOption: boolean;
    showUsbOption: boolean;
    showTcpOption: boolean;

    // Expose the DFU protocol instance for other modules
    dfuProtocol = dfuProtocol;

    constructor() {
        checkCompatibility();

        this.showBluetoothOption = checkBluetoothSupport();
        this.showSerialOption = checkSerialSupport();
        this.showUsbOption = checkUsbSupport();
        this.showTcpOption = isTauri();

        console.log(`${this.logHead} Bluetooth available: ${this.showBluetoothOption}`);
        console.log(`${this.logHead} Serial available: ${this.showSerialOption}`);
        console.log(`${this.logHead} DFU available: ${this.showUsbOption}`);
    }

    /**
     * Starts listening to the device sources and fills the lists. Runs after Pinia is active (the
     * handler is built at import time, before it), so every store access starts here.
     */
    initialize() {
        const store = useDevicesStore();

        // The development options change which fallbacks the selection may use.
        watch(
            () => [store.showVirtualMode, store.showManualMode, store.showAllSerialDevices],
            () => this.selectActivePort(),
        );

        // Use serial for all protocol events
        serial.addEventListener("addedDevice", (event) => {
            const detail = eventDetail<(PortDevice & { protocolType?: SerialProtocolName }) | undefined>(event);
            this.handleDeviceAdded(detail, deviceTypeForSlot(detail?.protocolType) ?? "serial");
        });

        serial.addEventListener("removedDevice", (event) => {
            this.removedSerialDevice(eventDetail(event));
        });

        // Keep USB listener separate as it's not part of the serial protocols
        dfuProtocol.addEventListener("addedDevice", (event) => this.addedUsbDevice(eventDetail(event)));
        dfuProtocol.addEventListener("removedDevice", (event) => this.removedUsbDevice(eventDetail(event)));

        // Initial device discovery using the serial facade
        void this.refreshAllDeviceLists();
    }

    // Refactored refreshAllDeviceLists to use updateDeviceList
    async refreshAllDeviceLists() {
        // Update all device lists in parallel
        return Promise.all([
            this.updateDeviceList("serial"),
            this.updateDeviceList("bluetooth"),
            this.updateDeviceList("usb"),
            this.updateDeviceList("tcp"),
        ]).then(() => {
            this.selectActivePort();
        });
    }

    removedSerialDevice(device: { path?: string } | string | null | undefined) {
        console.log(`${this.logHead} Device removal event received:`, device);

        // Get device path safely
        const devicePath = (typeof device === "string" ? device : device?.path) || null;

        if (!devicePath) {
            console.warn(`${this.logHead} Device removal event missing path information`, device);
            // Still update ports, but don't try to use the undefined path
            void this.updateDeviceList("serial").then(() => {
                this.selectActivePort();
            });
            return;
        }

        // A removal carries only the path, so look it up in the list that holds it.
        const store = useDevicesStore();
        const type = SERIAL_FACADE_TYPES.find((candidate) => store.isListed(candidate, devicePath));
        const updatePromise = type
            ? this.updateDeviceList(type)
            : Promise.all([
                  this.updateDeviceList("serial"),
                  this.updateDeviceList("bluetooth"),
                  this.updateDeviceList("tcp"),
              ]);

        const wasSelectedPort = selectionIs(store.selected, devicePath);

        void updatePromise.then(() => {
            if (wasSelectedPort) {
                this.selectActivePort();

                // Send event for UI components that might need to update
                EventBus.$emit("device-handler:device-removed", devicePath);
            }
        });
    }

    addedUsbDevice(device: PortDevice | null | undefined) {
        const suggested = device?.path ? listedAddress("usb", device.path) : false;
        void this.updateDeviceList("usb").then(() => {
            const selected = this.selectActivePort(suggested);
            if (suggested && sameAddress(selected, suggested)) {
                // Send event when the port handler auto selects a new USB device
                EventBus.$emit("device-handler:auto-select-usb-device", suggested.id);
            }
        });
    }

    removedUsbDevice(device: { path?: string } | string | null | undefined) {
        console.log(`${this.logHead} USB device removal event received:`, device);

        const devicePath = (typeof device === "string" ? device : device?.path) || null;

        if (!devicePath) {
            console.warn(`${this.logHead} USB device removal event missing path information`, device);
            void this.updateDeviceList("usb").then(() => {
                this.selectActivePort();
            });
            return;
        }

        const wasSelectedPort = selectionIs(useDevicesStore().selected, devicePath);

        void this.updateDeviceList("usb").then(() => {
            this.selectActivePort();

            if (wasSelectedPort) {
                EventBus.$emit("device-handler:device-removed", devicePath);
            }
        });
    }

    /**
     * Request permission for a device of the specified type
     * @param {string} deviceType - Type of device ('serial', 'bluetooth', 'usb')
     */
    async requestDevicePermission(protocol: "serial" | "bluetooth" | "usb") {
        try {
            const port = await (protocol === "usb"
                ? dfuProtocol.requestPermission()
                : serial.requestPermissionDevice(useDevicesStore().showAllSerialDevices, protocol));

            if (port) {
                console.log(`${this.logHead} Permission granted for ${protocol} device:`, port);

                await this.updateDeviceList(protocol);

                this.selectActivePort(listedAddress(protocol, port.path));
            } else {
                console.log(`${this.logHead} Permission request cancelled or failed for ${protocol} device`);
            }
        } catch (error) {
            console.error(`${this.logHead} Error requesting permission for ${protocol} device:`, error);
        }
    }

    sortPorts(ports: PortDevice[]) {
        return ports.sort(function (a, b) {
            const locale = typeof window !== "undefined" && window.navigator ? window.navigator.language : "en";

            return a.path.localeCompare(b.path, locale, {
                numeric: true,
                sensitivity: "base",
            });
        });
    }

    /**
     * Describe a listed device well enough to recognise it after a reboot. A re-enumerating
     * device usually comes back under a NEW path (the browser mints a fresh SerialPort object),
     * so the USB ids travel with it.
     * @param address - the selection
     * @returns null unless the address is a listed serial or Bluetooth device
     */
    describeDevice(address: DeviceAddress | null | undefined): DeviceDescriptor | null {
        if (!isListedAddress(address) || (address.type !== "serial" && address.type !== "bluetooth")) {
            return null;
        }
        const device = useDevicesStore().findDevice(address);

        return device ? { path: device.path, vendorId: device.vendorId, productId: device.productId } : null;
    }

    /**
     * The listed device matching a descriptor: the same path if it came back as itself, otherwise
     * the same make. Undefined while it is away.
     *
     * The make comparison needs both ids: SerialPortInfo carries usbVendorId/usbProductId for USB
     * ports only, so a platform-native port (a built-in COM port, a Bluetooth SPP one) has neither
     * and `undefined === undefined` would match it to any other port without ids.
     * @param {?{path: string, vendorId: *, productId: *}} target - from describeDevice()
     * @returns the device's address, or undefined while it is away
     */
    findDescribedDevice(target: DeviceDescriptor | null | undefined): ListedAddress | undefined {
        if (!target) {
            return undefined;
        }

        const { lists } = useDevicesStore();
        const devices: [DeviceType, PortDevice][] = [
            ...lists.serial.map((device): [DeviceType, PortDevice] => ["serial", device]),
            ...lists.bluetooth.map((device): [DeviceType, PortDevice] => ["bluetooth", device]),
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

    /**
     * @param address - an address, usually the selection
     * @returns true when the address is a listed device that its list still holds
     */
    isListedDevice(address: DeviceAddress | null | undefined): boolean {
        return isListedAddress(address) && !!useDevicesStore().findDevice(address);
    }

    /**
     * The device a live connection is on, as the transport reports it. A DFU connection overrides
     * the serial match, even when its device is not listed.
     */
    private connectedDevice(): ListedAddress | undefined {
        let device: ListedAddress | undefined;
        const store = useDevicesStore();

        // Match on the connectionId, which every transport sets to the device path on connect.
        // Do not compare device objects: getConnectedDevice() gives a native handle, not the
        // object in the device list. The connection type says which list the device is in.
        const protocol = serial.protocol;
        const connectionId = serial.connectionId;
        if (serial.connected && connectionId && protocol && protocol !== "virtual") {
            const transportAddress = listedAddress(protocol, connectionId);
            device = store.findDevice(transportAddress) ? transportAddress : undefined;
        }

        const dfuConnectionId = dfuProtocol.connectionId;
        if (dfuConnectionId) {
            const dfuAddress = listedAddress(dfuProtocol.connectionType, dfuConnectionId);
            device = store.findDevice(dfuAddress) ? dfuAddress : undefined;
        }

        return device;
    }

    /**
     * The device to pick when nothing is connected, in order of preference. Falls back to the
     * last rule's (empty) result, exactly as the sequential checks did.
     */
    private fallbackAddress(suggestedDevice: ListedAddress | false | null | undefined): DeviceAddress | null {
        const store = useDevicesStore();
        const { lists } = store;
        const recognised =
            // Mid-reboot, prefer the device that was rebooted. A plug-in raises a burst of events
            // and another device can be added while the FC is away; without this the selection
            // follows whichever event arrived last, and the reconnect aims at a device nobody
            // asked for. A preference, not a restriction: if the rebooted device is not back, the
            // rules below still apply, so a board that returns as something else is not locked out.
            this.findDescribedDevice(getConnectionState().rebootTarget?.device) ||
            // The code reads suggestedDevice from an addedDevice event. updateDeviceList() reads
            // the transport again after that. The device can be absent at this point. On Linux,
            // udev and ModemManager remove a CDC-ACM node and add it again while they examine it.
            // Auto-connect fails if the selection holds a path that the transport does not list.
            (suggestedDevice && this.isListedDevice(suggestedDevice) ? suggestedDevice : undefined) ||
            // Otherwise some USB, then serial, then Bluetooth port that the filter recognises.
            firstRecognised("usb", lists.usb) ||
            firstRecognised("serial", lists.serial) ||
            firstRecognised("bluetooth", lists.bluetooth);

        if (recognised) {
            return recognised;
        }

        // During a reconnect, keep the device from the last selection. Do not clear it. The
        // device is absent for a short time only. If it comes back with a new id, the addedDevice
        // event selects it again. Do not use virtual or manual here: the rebooting device is only
        // transiently absent, and a virtual/manual fallback would hijack the selection mid-reboot
        // and leave the configurator pointed at the wrong "device".
        if (getConnectionState().isReconnecting) {
            return store.selected;
        }

        // The Android app has no USB permission until Connect asks for it, and Connect only asks
        // when nothing is selected. A virtual or manual default would take that first press, so
        // leave both to an explicit pick in the device picker.
        if (isAndroid()) {
            return null;
        }

        // Expert-only fallbacks: only surface virtual/manual when expert mode is on.
        if (isExpertModeEnabled() && store.showVirtualMode) {
            return { type: "virtual" };
        }
        if (store.manualModeAvailable()) {
            return { type: "manual" };
        }

        return null;
    }

    /**
     * Points the selection at the connected device, or else at the best fallback.
     * @param suggestedDevice - a device that was just added or granted
     * @returns the selection, null when nothing is selected
     */
    selectActivePort(suggestedDevice: ListedAddress | false | null | undefined = false): DeviceAddress | null {
        // If there is a connection, return it
        const connected = this.connectedDevice();
        if (connected) {
            console.log(`${this.logHead} Using connected device: ${connected.id}`);
            return connected;
        }

        // A manual target is in no device list, so connectedDevice() cannot find it, and a reboot
        // cannot find it when it comes back. Keep the selection while its link is open and while
        // a reboot window waits for it, also between two failed retries (phase FAILED): else a
        // device event moves the selection to another device, and the reboot record or the
        // reconnect then goes to that device. The window has a deadline, so this ends.
        if (
            (serial.connected && useConnectionStore().connectedTo?.type === "manual") ||
            getConnectionState().rebootTarget?.address?.type === "manual"
        ) {
            return useDevicesStore().selected;
        }

        const selected = this.fallbackAddress(suggestedDevice);

        const store = useDevicesStore();
        const changed = !sameAddress(store.selected, selected);
        store.select(selected);

        // One plug-in gives a burst of device events. Each event runs this function and gets the
        // same result. Log the selection only when it changes.
        if (changed) {
            console.log(`${this.logHead} Automatically selected device is`, selected, "- suggested:", suggestedDevice);
        }

        return selected;
    }

    // Create a unified handler for device addition
    handleDeviceAdded(device: PortDevice | null | undefined, deviceType: DeviceType) {
        if (!device) {
            console.warn(`${this.logHead} Invalid ${deviceType} device added event`);
            return;
        }

        console.log(`${this.logHead} ${deviceType} device added:`, device);

        // Update the appropriate device list
        const updatePromise = this.updateDeviceList(deviceType);

        const suggested = listedAddress(deviceType, device.path);
        void updatePromise.then(() => {
            const selected = this.selectActivePort(suggested);

            if (sameAddress(selected, suggested)) {
                EventBus.$emit(`device-handler:auto-select-serial-device`, suggested.id);
            }
        });
    }

    /**
     * Update device list with common implementation
     * @param {string} deviceType - Type of device ('serial', 'bluetooth', 'usb')
     * @returns {Promise} - Promise that resolves after updating the ports list
     */
    async updateDeviceList(deviceType: DeviceType): Promise<PortDevice[]> {
        let ports: PortDevice[] = [];

        try {
            switch (deviceType) {
                case "bluetooth":
                    if (this.showBluetoothOption) {
                        ports = await serial.getDevices("bluetooth");
                    }
                    break;
                case "usb":
                    if (this.showUsbOption) {
                        ports = await dfuProtocol.getDevices();
                    }
                    break;
                case "serial":
                    if (this.showSerialOption) {
                        ports = await serial.getDevices("serial");
                    }
                    break;
                case "tcp":
                    if (this.showTcpOption) {
                        ports = await serial.getDevices("tcp");
                    }
                    break;
                default:
                    console.warn(`${this.logHead} Unknown device type: ${deviceType}`);
                    return [];
            }

            // Sort the ports
            const orderedPorts = this.sortPorts(ports);

            const store = useDevicesStore();
            const previousPorts = store.lists[deviceType];
            store.setDevices(deviceType, orderedPorts);

            // A burst of device events refreshes the same list many times. Log it only on a change.
            if (!samePaths(orderedPorts, previousPorts)) {
                console.log(`${this.logHead} Found ${LIST_LABELS[deviceType]} port(s)`, orderedPorts);
            }

            return orderedPorts;
        } catch (error) {
            console.error(`${this.logHead} Error updating ${deviceType} devices:`, error);
            return [];
        }
    }
}

// Plain, not reactive: what components display lives in the device store.
export default new DeviceHandler();
