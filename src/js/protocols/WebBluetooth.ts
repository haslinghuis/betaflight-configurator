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

import { i18n } from "../localization";
import { gui_log } from "../gui_log";
import { bluetoothDevices, pickCharacteristics, type BluetoothDeviceProfile } from "./devices";
import type { SerialConnectOptions, SerialPayload } from "../serial";
import { SerialTransport, NO_CAPABILITIES, type TransportCapabilities } from "./SerialTransport";

/** A setup that fails within this time after a close is tried again (see connect()). */
const REOPEN_WINDOW_MS = 5000;
/** The delay before each new try. */
const REOPEN_RETRY_DELAY_MS = 500;
/** The maximum number of setups in one open, the first included. */
const MAX_SETUP_TRIES = 3;

/** The W3C `BluetoothRemoteGATTCharacteristic`, as far as this transport uses it. */
interface BleCharacteristic extends EventTarget {
    readonly uuid: string;
    readonly properties: {
        readonly write?: boolean;
        readonly writeWithoutResponse?: boolean;
        readonly notify?: boolean;
        readonly indicate?: boolean;
    };
    /** The last value read or notified; unset before the first. */
    readonly value?: DataView;
    writeValue(value: Uint8Array<ArrayBuffer>): Promise<void>;
    startNotifications(): Promise<unknown>;
    stopNotifications(): Promise<unknown>;
}

/** The W3C `BluetoothRemoteGATTService`, as far as this transport uses it. */
interface BleService {
    readonly uuid: string;
    getCharacteristics(): Promise<BleCharacteristic[]>;
}

/** The W3C `BluetoothRemoteGATTServer`, as far as this transport uses it. */
interface BleServer {
    getPrimaryServices(): Promise<BleService[]>;
}

/** The W3C `BluetoothDevice`, as far as this transport uses it. */
export interface BleDevice extends EventTarget {
    /** The browser's persistent identifier for the device. */
    readonly id: string;
    /** Absent when the device advertises no name. */
    readonly name?: string;
    readonly gatt?: {
        readonly connected: boolean;
        connect(): Promise<BleServer>;
        disconnect(): void;
    };
}

/** `navigator.bluetooth`. Its connect and disconnect events have the device as their target. */
interface BluetoothApi extends EventTarget {
    getAvailability(): Promise<boolean>;
    requestDevice(options: { acceptAllDevices: boolean; optionalServices: string[] }): Promise<BleDevice>;
}

/** A device as this transport lists it. Bluetooth has no USB vendor id, so it reads "unknown". */
export interface WebBluetoothPort {
    path: string;
    displayName: string;
    vendorId: "unknown";
    productId: string;
    port: BleDevice;
}

type SendCallback = (result: { error: unknown; bytesSent: number }) => void;

export interface WebBluetoothSendResult {
    bytesSent: number;
}

/*  Certain flags needs to be enabled in the browser to use BT
 *
 *  app.commandLine.appendSwitch('enable-web-bluetooth', "true");
 *  app.commandLine.appendSwitch('disable-hid-blocklist')
 *  app.commandLine.appendSwitch('enable-experimental-web-platform-features');
 *
 */

class WebBluetooth extends SerialTransport {
    readonly capabilities: TransportCapabilities = {
        ...NO_CAPABILITIES,
        permissionPrompt: true,
    };

    openRequested: boolean;
    openCanceled: boolean;
    /** Counts the opens. An open whose number is not the last one was replaced. */
    private openGeneration = 0;
    closeRequested: boolean;
    transmitting: boolean;
    // Never written by this transport; kept for parity with the other protocols.
    connectionInfo: null;
    lastWrite: null;
    devices: WebBluetoothPort[];
    device: BleDevice | null;
    logHead: string;
    bluetooth: BluetoothApi | undefined;
    bt11_crc_corruption_logged: boolean;
    /** Serialises writes; send() chains each write onto it. */
    writeQueue: Promise<void> = Promise.resolve();
    server: BleServer | undefined;
    services: BleService[] | undefined;
    service: BleService | undefined;
    deviceDescription: BluetoothDeviceProfile | null | undefined;
    writeCharacteristic: BleCharacteristic | null;
    readCharacteristic: BleCharacteristic | null;
    available?: boolean;

    constructor() {
        super();

        this.openRequested = false;
        this.openCanceled = false;
        this.closeRequested = false;
        this.transmitting = false;
        this.connectionInfo = null;
        this.lastWrite = null;

        this.devices = [];
        this.device = null;

        this.logHead = "[BLUETOOTH]";

        this.bluetooth = (navigator as (Navigator & { bluetooth?: BluetoothApi }) | undefined)?.bluetooth;

        this.writeCharacteristic = null;
        this.readCharacteristic = null;

        this.bt11_crc_corruption_logged = false;

        if (!this.bluetooth) {
            console.error(`${this.logHead} Web Bluetooth API not supported`);
            return;
        }

        this.connect = this.connect.bind(this);
        // Bind the device/characteristic event handlers ONCE so add/removeEventListener
        // share one reference. A fresh `.bind(this)` at each call site produces a new
        // function every time, so removeEventListener never matches and a gattserver-
        // disconnected/disconnect/notification listener leaks on every reconnect.
        this.handleDisconnect = this.handleDisconnect.bind(this);
        this.handleNotification = this.handleNotification.bind(this);

        this.bluetooth.addEventListener("connect", (e) => this.handleNewDevice(e.target as BleDevice));
        this.bluetooth.addEventListener("disconnect", (e) => this.handleRemovedDevice(e.target as BleDevice));
        this.bluetooth.addEventListener("gattserverdisconnected", (e) =>
            this.handleRemovedDevice(e.target as BleDevice),
        );

        this._bootstrap();
    }

    // Kept out of the constructor body, which must not start async work (Sonar S7059).
    private _bootstrap(): void {
        // loadDevices() catches and logs its own failures.
        void this.loadDevices();
    }

    handleNewDevice(device: BleDevice): WebBluetoothPort {
        const added = this.createPort(device);
        this.devices.push(added);
        this.dispatchEvent(new CustomEvent<WebBluetoothPort>("addedDevice", { detail: added }));

        return added;
    }

    handleRemovedDevice(device: BleDevice): void {
        const removed = this.devices.find((port) => port.port === device);

        // The list does not hold this device. Both `disconnect` and `gattserverdisconnected`
        // can report the same device, so the second event finds nothing. There is no device to
        // report.
        if (!removed) {
            return;
        }

        this.devices = this.devices.filter((port) => port.port !== device);
        this.dispatchEvent(new CustomEvent<WebBluetoothPort>("removedDevice", { detail: removed }));
    }

    // Unsolicited disconnect (the device's gattserverdisconnected/disconnect event). Tear the
    // connection down so serial_backend returns to the landing tab. The guard skips the
    // re-entrant event our own gatt.disconnect() triggers. The device is intentionally NOT
    // removed from the list — BLE links drop transiently (reboot/boot bounce) and the paired
    // device can be reconnected by path, so removing it would only force needless re-discovery.
    handleDisconnect(): void {
        if (this.closeRequested) {
            return;
        }
        console.warn(`${this.logHead} Unsolicited GATT disconnect (device dropped the link) — tearing down`);
        void this.disconnect();
    }

    getConnectedDevice(): BleDevice | null {
        return this.device;
    }

    // Derive a stable path from the Web Bluetooth device.id. That id is the
    // browser's persistent per-device identifier, so the SAME device always
    // yields the SAME path across loadDevices()/refreshes — surviving an FC
    // reboot that rebuilds the device list. A bare counter (the old behaviour)
    // was an ordinal reassigned/reset on every rebuild, so a pinned path could
    // silently re-map to a different device. Mirrors CapacitorBle's
    // `bluetooth-${address}`; the `bluetooth` prefix keeps serial.js
    // selectProtocol routing to the BLE protocol.
    createPort(device: BleDevice): WebBluetoothPort {
        return {
            path: `bluetooth_${device.id}`,
            // A device may advertise no name. Fall back to its id, as CapacitorBle falls back to
            // the address, so the picker shows something and device_handler can match on it.
            displayName: device.name || device.id,
            vendorId: "unknown",
            productId: device.id,
            port: device,
        };
    }

    isBT11CorruptionPattern(expectedChecksum: number, computedChecksum: number): boolean {
        if (expectedChecksum !== 0xff || computedChecksum === 0xff) {
            return false;
        }

        if (!this.connected) {
            return false;
        }

        const deviceDescription = this.deviceDescription;
        if (!deviceDescription) {
            return false;
        }

        return deviceDescription?.susceptibleToCrcCorruption ?? false;
    }

    shouldBypassCrc(expectedChecksum: number, computedChecksum: number): boolean {
        // Special handling for specific BT-11/CC2541 checksum corruption
        // Only apply workaround for known problematic devices
        const isBT11Device = this.isBT11CorruptionPattern(expectedChecksum, computedChecksum);
        if (isBT11Device) {
            if (!this.bt11_crc_corruption_logged) {
                console.log(`${this.logHead} Detected BT-11/CC2541 CRC corruption (0xff), skipping CRC check`);
                this.bt11_crc_corruption_logged = true;
            }
            return true;
        }
        return false;
    }

    async loadDevices(): Promise<void> {
        try {
            const ports = await this.getDevices();

            // getDevices() returns the already-built port wrappers, so rebuild from
            // each wrapper's underlying Web Bluetooth device (port.port). Because the
            // path is derived from device.id, re-running loadDevices() is idempotent:
            // the same device keeps the same path across refreshes.
            this.devices = ports.map((wrapper) => this.createPort(wrapper.port));
        } catch (error) {
            console.error(`${this.logHead} Failed to load devices:`, error);
        }
    }

    async requestPermissionDevice(): Promise<WebBluetoothPort | null | undefined> {
        let newPermissionPort: WebBluetoothPort | null | undefined = null;

        const uuids: string[] = [];
        bluetoothDevices.forEach((device) => {
            uuids.push(device.serviceUuid);
        });

        const options = { acceptAllDevices: true, optionalServices: uuids };

        try {
            // Without Web Bluetooth this throws, and the catch below reports it.
            const userSelectedPort = await this.bluetooth!.requestDevice(options);
            newPermissionPort = this.devices.find((port) => port.port === userSelectedPort);
            newPermissionPort ??= this.handleNewDevice(userSelectedPort);
            console.info(`${this.logHead} User selected Bluetooth device from permissions:`, newPermissionPort.path);
        } catch (error) {
            console.error(`${this.logHead} User didn't select any Bluetooth device when requesting permission:`, error);
        }
        return newPermissionPort;
    }

    async getDevices(): Promise<WebBluetoothPort[]> /* NOSONAR: implements the async SerialProtocol interface */ {
        return this.devices;
    }

    getAvailability(): void {
        void this.bluetooth!.getAvailability().then((available) => {
            console.log(`${this.logHead} Bluetooth available:`, available);
            this.available = available;
            return available;
        });
    }

    async connect(path: string, options: SerialConnectOptions): Promise<boolean | void> {
        // A newer open replaces this one. This open then stops, and does not change the state of
        // the newer open or send an event that its caller would get.
        const generation = ++this.openGeneration;
        const replaced = () => generation !== this.openGeneration;

        if (this.closing && !(await this.waitForCloseBeforeOpen())) {
            return false;
        }
        if (replaced()) {
            return false;
        }

        this.openRequested = true;
        // A cancel of a replaced open does not apply to this open.
        this.openCanceled = false;
        this.closeRequested = false;

        // An unknown path throws here, and serial.connect() logs the rejection.
        const device = this.devices.find((listed) => listed.path === path)!.port;
        this.device = device;

        console.log(`${this.logHead} Opening connection with ID: ${path}, Baud: ${options.baudRate}`);

        // A close or a cancel (serial.cancelPendingOpen()) during the open changes this count.
        const closeRequests = this.closeRequestCount;
        const cancelled = () => this.openCanceled || this.closeRequestCount !== closeRequests;

        const setup = await this.setUpWithRetries(replaced, cancelled);

        if (replaced()) {
            return this.endReplacedOpen(device);
        }

        const connectionInfo = setup === true;
        if (!connectionInfo) {
            // Only the last failure goes to the log panel. The tries before it are in the console.
            gui_log(i18n.getMessage("bluetoothConnectionError", [String(setup)]));
            // Without a listener, the drop of a link that a failed setup left is not seen. Close it.
            this.abandonSetup();
        }
        if (cancelled()) {
            // Also a cancel that did not come through disconnect(), so that the open does not
            // complete with nobody listening.
            this.openCanceled = true;
        }

        if (connectionInfo && !this.openCanceled) {
            this.connected = true;
            this.connectionId = path;
            this.bitrate = options.baudRate ?? 0;
            this.bytesReceived = 0;
            this.bytesSent = 0;
            this.failed = 0;
            this.openRequested = false;

            this.device!.addEventListener("disconnect", this.handleDisconnect);
            this.addEventListener("receive", this.handleReceiveBytes);

            console.log(`${this.logHead} Connection opened with ID: ${this.connectionId}, Baud: ${options.baudRate}`);

            this.dispatchEvent(new CustomEvent<boolean>("connect", { detail: connectionInfo }));
        } else if (connectionInfo && this.openCanceled) {
            this.connectionId = path;

            console.log(`${this.logHead} Connection opened with ID: ${path}, but request was canceled, disconnecting`);
            // some bluetooth dongles/dongle drivers really doesn't like to be closed instantly, adding a small delay
            setTimeout(() => {
                if (replaced()) {
                    this.endReplacedOpen(device);
                    return;
                }
                this.openRequested = false;
                this.openCanceled = false;
                // disconnect() takes no callback, so this used to pass one that never ran and the
                // cancelled open never reported its result. Report it directly, as WebSerial does.
                void this.disconnect();
                this.dispatchEvent(new CustomEvent<boolean>("connect", { detail: false }));
            }, 150);
        } else if (this.openCanceled) {
            console.log(`${this.logHead} Connection didn't open and request was canceled`);
            this.openRequested = false;
            this.openCanceled = false;
            this.dispatchEvent(new CustomEvent<boolean>("connect", { detail: false }));
        } else {
            this.openRequested = false;
            console.log(`${this.logHead} Failed to open bluetooth port`);
            this.dispatchEvent(new CustomEvent<boolean>("connect", { detail: false }));
        }
    }

    /**
     * Sets up the link. gatt.disconnect() returns before the OS drops the link. An open soon
     * after a close can use the old link, and its setup fails when that link drops. So a setup
     * that fails soon after a close is tried again after a delay.
     * @param replaced - true when a newer open replaced this open
     * @param cancelled - true when a close or a cancel came during this open
     * @returns true when the setup is complete and the link is up; otherwise the last failure
     */
    private async setUpWithRetries(replaced: () => boolean, cancelled: () => boolean): Promise<unknown> {
        let tries = 1;
        let setup = await this.setUpLink();

        while (
            setup !== true &&
            tries < MAX_SETUP_TRIES &&
            !replaced() &&
            !cancelled() &&
            this.closedWithin(REOPEN_WINDOW_MS)
        ) {
            console.log(`${this.logHead} Setup failed soon after the last close. Trying again.`);
            this.abandonSetup();
            // Each try waits for the try before it, so the awaits in this loop are sequential.
            await new Promise((resolve) => setTimeout(resolve, REOPEN_RETRY_DELAY_MS)); // NOSONAR typescript:S9382
            if (replaced() || cancelled() || !this.device) {
                break;
            }
            tries++;
            setup = await this.setUpLink(); // NOSONAR typescript:S9382
        }
        return setup;
    }

    /**
     * Ends an open that a newer open replaced. The shared state belongs to the newer open, so do
     * not change it. Drop the link of this open only when the newer open uses another device.
     * @param device - the device of the replaced open
     * @returns false, the result of the replaced open
     */
    private endReplacedOpen(device: BleDevice): false {
        console.log(`${this.logHead} A newer open replaced this open`);
        if (device !== this.device) {
            device.removeEventListener("gattserverdisconnected", this.handleDisconnect);
            if (device.gatt?.connected) {
                device.gatt.disconnect();
            }
        }
        return false;
    }

    /**
     * Connects to the GATT server and sets up the service, the characteristics and the
     * notifications of this.device.
     * @returns true when the setup is complete and the link is up; otherwise the failure
     */
    private async setUpLink(): Promise<unknown> {
        const device = this.device!;

        let failure: unknown = new Error("GATT link is down");
        let setupComplete = false;
        try {
            console.log(`${this.logHead} Connecting to GATT Server`);

            await this.gattConnect();

            gui_log(i18n.getMessage("bluetoothConnected", [device.name ?? ""]));

            await this.getServices();
            await this.getCharacteristics();
            await this.startNotifications();
            setupComplete = true;
        } catch (error) {
            console.error(`${this.logHead} Connection setup failed:`, error);
            failure = error;
        }

        // gatt can report connected while setup threw and left no usable characteristics,
        // so require setup to have completed. A drop during the setup shows here as a link that
        // is down. The drop listener is added only now: a drop of the old link during the setup
        // must fail the setup, not cancel the open.
        if (!setupComplete || !device.gatt?.connected) {
            return failure;
        }
        device.addEventListener("gattserverdisconnected", this.handleDisconnect);
        return true;
    }

    /** Removes what a failed setup left, and drops its link if it is still up. */
    private abandonSetup(): void {
        this.device?.removeEventListener("gattserverdisconnected", this.handleDisconnect);
        this.readCharacteristic?.removeEventListener("characteristicvaluechanged", this.handleNotification);
        this.writeCharacteristic = null;
        this.readCharacteristic = null;
        this.deviceDescription = null;
        if (this.device?.gatt?.connected) {
            this.device.gatt.disconnect();
        }
    }

    async gattConnect(): Promise<void> {
        this.server = await this.device!.gatt?.connect();
    }

    async getServices(): Promise<BleService | undefined> {
        console.log(`${this.logHead} Get primary services`);

        // No server (a device without GATT) throws here, and connect() logs it as a failed setup.
        this.services = await this.server!.getPrimaryServices();

        this.service = this.services.find((service) => {
            this.deviceDescription = bluetoothDevices.find((device) => device.serviceUuid === service.uuid);
            return this.deviceDescription;
        });

        if (!this.deviceDescription) {
            throw new Error("Unsupported device");
        }

        gui_log(i18n.getMessage("bluetoothConnectionType", [this.deviceDescription.name]));

        console.log(`${this.logHead} Connected to service:`, this.service!.uuid);

        return this.service;
    }

    async getCharacteristics(): Promise<void> {
        // getServices() ran first and threw unless it found a service and its description.
        const description = this.deviceDescription!;
        const characteristics = await this.service!.getCharacteristics();
        const picked = pickCharacteristics(
            description,
            characteristics.map(({ uuid, properties }) => ({
                uuid,
                writable: Boolean(properties.write || properties.writeWithoutResponse),
                notifies: Boolean(properties.notify || properties.indicate),
            })),
        );

        if (!picked) {
            throw new Error(
                `No usable characteristics - expected to write ${description.writeCharacteristic} and read ${description.readCharacteristic}`,
            );
        }

        this.writeCharacteristic = characteristics.find((c) => c.uuid === picked.write)!;
        this.readCharacteristic = characteristics.find((c) => c.uuid === picked.read)!;
        this.readCharacteristic.addEventListener("characteristicvaluechanged", this.handleNotification);
    }

    handleNotification(event: Event): void {
        // Create a proper Uint8Array directly from the DataView buffer
        const dataView = (event.target as BleCharacteristic).value!;
        const buffer = new Uint8Array(
            dataView.buffer.slice(dataView.byteOffset, dataView.byteOffset + dataView.byteLength),
        );

        // Dispatch immediately instead of using setTimeout to avoid race conditions
        this.dispatchEvent(new CustomEvent<Uint8Array>("receive", { detail: buffer }));
    }

    startNotifications(): Promise<unknown> {
        if (!this.readCharacteristic) {
            throw new Error("No read characteristic");
        }

        if (!this.readCharacteristic.properties.notify && !this.readCharacteristic.properties.indicate) {
            throw new Error("Read characteristic unable to notify.");
        }

        return this.readCharacteristic.startNotifications();
    }

    disconnect(): Promise<boolean> {
        return this.trackClose(this.closeLink());
    }

    /** Closes the link. disconnect() keeps the close, so that the next open waits for it. */
    private async closeLink(): Promise<boolean> {
        // If a GATT connect is still in flight, signal cancellation so the
        // connect() coroutine tears down on completion instead of resurrecting a
        // closed session with a late `connect` event (mirrors TauriSerial). Do
        // this before any state mutation.
        if (this.openRequested && !this.connected) {
            console.log(`${this.logHead} Disconnect requested while a connect is in flight — cancelling the open`);
            this.openCanceled = true;
            // Cancellation was accepted — report success (mirrors TauriSerial), else
            // Serial.disconnect() coerces the undefined return to false.
            return true;
        }

        this.connected = false;
        this.transmitting = false;

        // if we are already closing, don't do it again — the in-progress teardown owns
        // the outcome; report success so Serial.disconnect() doesn't coerce to false.
        if (this.closeRequested) {
            return true;
        }
        // Mark closing now — before the gatt.disconnect() below — so the gattserverdisconnected
        // event it triggers is recognized by handleDisconnect as our own teardown, not an unplug.
        this.closeRequested = true;

        // disconnect() keeps this promise, so that the next connect() waits for the teardown.
        return this._performTeardown();
    }

    async _performTeardown(): Promise<boolean> {
        const doCleanup = async (): Promise<void> => {
            this.removeEventListener("receive", this.handleReceiveBytes);

            if (this.device) {
                this.device.removeEventListener("disconnect", this.handleDisconnect);
                this.device.removeEventListener("gattserverdisconnected", this.handleDisconnect);

                // readCharacteristic may already be null from a prior teardown — guard
                // before calling, or null.removeEventListener throws and aborts cleanup.
                if (this.readCharacteristic) {
                    this.readCharacteristic.removeEventListener("characteristicvaluechanged", this.handleNotification);

                    // Stop notifications while the link is still up (an unplug/unsolicited
                    // drop skips this): Chrome keeps the notify session marked active, and
                    // on Linux/BlueZ the next connection's startNotifications() can then
                    // resolve without re-arming the CCCD — subscribed but never receiving.
                    if (this.device.gatt?.connected) {
                        try {
                            await this.readCharacteristic.stopNotifications();
                        } catch (error) {
                            console.warn(`${this.logHead} Failed to stop notifications during teardown:`, error);
                        }
                    }
                }

                if (this.device.gatt?.connected) {
                    this.device.gatt.disconnect();
                }

                this.writeCharacteristic = null;
                this.readCharacteristic = null;
                this.deviceDescription = null;
                this.device = null;
                this.bt11_crc_corruption_logged = false;
            }
        };

        try {
            await doCleanup();

            console.log(
                `${this.logHead} Connection with ID: ${this.connectionId} closed, Sent: ${this.bytesSent} bytes, Received: ${this.bytesReceived} bytes`,
            );

            this.connectionId = null;
            this.bitrate = 0;
            this.dispatchEvent(new CustomEvent<boolean>("disconnect", { detail: true }));
            // Report success explicitly — WebSerial/TauriSerial/VirtualSerial all return
            // true, and Serial.disconnect() coerces an undefined return to false.
            return true;
        } catch (error) {
            console.error(error);
            console.error(
                `${this.logHead} Failed to close connection with ID: ${this.connectionId} closed, Sent: ${this.bytesSent} bytes, Received: ${this.bytesReceived} bytes`,
            );
            this.dispatchEvent(new CustomEvent<boolean>("disconnect", { detail: false }));
            return false;
        } finally {
            // After the log lines, which report the counts of the link.
            this.bytesReceived = 0;
            this.bytesSent = 0;
            if (this.openCanceled) {
                this.openCanceled = false;
            }
        }
    }

    async send(data: SerialPayload, cb?: SendCallback): Promise<WebBluetoothSendResult> {
        if (!this.writeCharacteristic || typeof this.writeCharacteristic.writeValue !== "function") {
            if (cb) {
                cb({
                    error: "No write characteristic available or characteristic is invalid",
                    bytesSent: 0,
                });
            }
            console.error(`${this.logHead} No write characteristic available or characteristic is invalid`);
            return { bytesSent: 0 };
        }
        if (!this.device?.gatt?.connected) {
            if (cb) {
                cb({
                    error: "GATT Server is disconnected. Cannot perform GATT operations.",
                    bytesSent: 0,
                });
            }
            console.error(`${this.logHead} GATT Server is disconnected. Cannot perform GATT operations.`);
            return { bytesSent: 0 };
        }

        // There is no writable stream in the bluetooth API
        const dataBuffer = new Uint8Array(data);

        let bytesSent = 0;

        // Serialize writes to prevent concurrent access
        this.writeQueue = this.writeQueue
            .then(async () => {
                try {
                    // Checked above; a teardown during an earlier queued write nulls it, and the
                    // TypeError that follows lands in the catch below, as before.
                    await this.writeCharacteristic!.writeValue(dataBuffer);
                    this.bytesSent += data.byteLength;
                    bytesSent = data.byteLength;

                    if (cb) {
                        cb({
                            error: null,
                            bytesSent: data.byteLength,
                        });
                    }
                } catch (e) {
                    console.error(`${this.logHead} Failed to send data:`, e);
                    if (cb) {
                        cb({
                            error: e,
                            bytesSent: 0,
                        });
                    }
                    throw e; // re-throw to keep the queue in a rejected state
                }
            })
            .catch(() => {
                // swallow here so queue chain continues on next write
            });

        await this.writeQueue;
        return { bytesSent };
    }
}

export default WebBluetooth;
