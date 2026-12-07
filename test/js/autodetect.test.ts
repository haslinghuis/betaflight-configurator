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

const serial = vi.hoisted(() => ({
    connected: false,
    connectionId: false,
    connect: vi.fn(),
    disconnect: vi.fn(async () => true),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
}));

vi.mock("../../src/js/serial", () => ({ serial }));
vi.mock("../../src/js/gui_log", () => ({ gui_log: vi.fn() }));
vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));
vi.mock("../../src/js/BuildApi", () => ({
    default: class {
        loadTargets = async () => [{ target: "STM32F405" }];
    },
}));
vi.mock("../../src/js/msp", () => ({
    default: { clearListeners: vi.fn(), disconnect_cleanup: vi.fn(), listen: vi.fn(), promise: vi.fn() },
}));

const { default: AutoDetect } = await import("../../src/js/utils/AutoDetect");
const { createPinia, setActivePinia } = await import("pinia");
const { useDevicesStore } = await import("../../src/stores/devices");

beforeEach(() => {
    setActivePinia(createPinia());
    const devices = useDevicesStore();
    devices.setDevices("serial", [{ path: "serial_1", displayName: "STM32" }]);
    // A network target: WebSocket resolves connect() with no value.
    devices.portOverride = "ws://10.0.0.1:81";
    devices.select({ type: "manual" });
    serial.connect.mockReset();
    serial.disconnect.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("AutoDetect.verifyBoard", () => {
    it("keeps a connection whose transport reports success only through the connect event", async () => {
        // WebSocket resolves connect() with no value.
        serial.connect.mockResolvedValue(undefined);

        await AutoDetect.verifyBoard(() => true);

        expect(serial.disconnect).not.toHaveBeenCalled();
    });

    it("tears down once when a failure is reported both by the result and by the connect event", async () => {
        serial.connect.mockImplementation(async () => {
            AutoDetect.onConnect(false);
            return false;
        });

        await AutoDetect.verifyBoard(() => true);

        expect(serial.disconnect).toHaveBeenCalledTimes(1);
    });

    it("tears down a failure reported only through the connect event", async () => {
        serial.connect.mockResolvedValue(undefined);

        await AutoDetect.verifyBoard(() => true);
        AutoDetect.onConnect(false);

        expect(serial.disconnect).toHaveBeenCalledTimes(1);
    });

    it("tears down when connect throws", async () => {
        serial.connect.mockRejectedValue(new Error("boom"));

        await AutoDetect.verifyBoard(() => true);

        expect(serial.disconnect).toHaveBeenCalledTimes(1);
    });
});

describe("AutoDetect target selection", () => {
    beforeEach(() => {
        const devices = useDevicesStore();
        devices.setDevices("serial", []);
        serial.connect.mockResolvedValue(undefined);
    });

    it("probes a listed Bluetooth device when no serial port is listed", async () => {
        const devices = useDevicesStore();
        devices.setDevices("bluetooth", [{ path: "bluetooth_1", displayName: "HM-10" }]);
        devices.select({ type: "bluetooth", id: "bluetooth_1" });

        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).toHaveBeenCalledWith({ type: "bluetooth", id: "bluetooth_1" }, expect.anything());
    });

    it("probes a listed bridge when no serial port is listed", async () => {
        const devices = useDevicesStore();
        devices.setDevices("tcp", [{ path: "tcp://10.0.0.2:5761", displayName: "Bridge" }]);
        devices.select({ type: "tcp", id: "tcp://10.0.0.2:5761" });

        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).toHaveBeenCalledWith({ type: "tcp", id: "tcp://10.0.0.2:5761" }, expect.anything());
    });

    it("probes a manual target when no serial port is listed", async () => {
        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).toHaveBeenCalledWith({ type: "manual", target: "ws://10.0.0.1:81" }, expect.anything());
    });

    it("does not probe an empty manual target", async () => {
        useDevicesStore().portOverride = "  ";

        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).not.toHaveBeenCalled();
    });

    it("does not probe a selected device that is no longer listed", async () => {
        const devices = useDevicesStore();
        devices.setDevices("serial", [{ path: "serial_2", displayName: "Other" }]);
        devices.select({ type: "serial", id: "serial_1" });

        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).not.toHaveBeenCalled();
    });

    it("does not probe a DFU device", async () => {
        const devices = useDevicesStore();
        devices.setDevices("serial", [{ path: "serial_1", displayName: "STM32" }]);
        devices.setDevices("usb", [{ path: "usb_1", displayName: "DFU" }]);
        devices.select({ type: "usb", id: "usb_1" });

        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).not.toHaveBeenCalled();
    });

    it("does not probe when nothing is selected", async () => {
        const devices = useDevicesStore();
        devices.setDevices("serial", [{ path: "serial_1", displayName: "STM32" }]);
        devices.select(null);

        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).not.toHaveBeenCalled();
    });
});
