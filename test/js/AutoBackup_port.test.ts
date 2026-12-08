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

// The backup before a flash connects to the selected serial port. The desktop app lists serial
// ports under their OS path ("/dev/ttyACM0", "COM8"), not Web Serial's "serial_N", so a prefix
// check skipped them and never called back, which left Flash hanging.

const { handler, serialConnect, guiLog, capabilitiesOf } = vi.hoisted(() => {
    const listed = ["serial_1", "/dev/ttyACM0", "COM8"];
    return {
        handler: {
            isListedDevice: (address: { type: string; id?: string } | null) =>
                address?.type === "serial" && listed.includes(address.id ?? ""),
        },
        serialConnect: vi.fn(async () => true),
        guiLog: vi.fn(),
        capabilitiesOf: vi.fn(() => ({ backupSupported: true })),
    };
});

vi.mock("../../src/js/device_handler", () => ({ default: handler }));
vi.mock("../../src/js/serial", () => ({
    serial: {
        connect: serialConnect,
        capabilitiesOf,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
    },
}));
vi.mock("../../src/js/gui_log", () => ({ gui_log: guiLog }));
vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));
vi.mock("../../src/js/FileSystem", () => ({ default: {} }));

import { createPinia, setActivePinia } from "pinia";
import { useDevicesStore } from "../../src/stores/devices";
import AutoBackup from "../../src/js/utils/AutoBackup";

describe("AutoBackup.execute port routing", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        serialConnect.mockClear();
        guiLog.mockClear();
    });

    it.each(["serial_1", "/dev/ttyACM0", "COM8"])("connects to the listed serial port %s", (port) => {
        useDevicesStore().select({ type: "serial", id: port });
        const callback = vi.fn();

        AutoBackup.execute(callback);

        expect(serialConnect).toHaveBeenCalledWith({ type: "serial", id: port }, { baudRate: 115200 });
        expect(callback).not.toHaveBeenCalled();
    });

    it("skips the backup when the transport does not support it and lets the flash go ahead", () => {
        capabilitiesOf.mockReturnValueOnce({ backupSupported: false });
        useDevicesStore().select({ type: "serial", id: "capacitor-usb-1" });
        const callback = vi.fn();

        AutoBackup.execute(callback);

        expect(capabilitiesOf).toHaveBeenCalledWith({ type: "serial", id: "capacitor-usb-1" });
        expect(serialConnect).not.toHaveBeenCalled();
        expect(callback).toHaveBeenCalledWith(true);
    });

    it.each([
        ["a DFU device", { type: "usb", id: "usb_316B387E3331" }],
        ["an unlisted serial port", { type: "serial", id: "COM99" }],
        ["a manual target", { type: "manual" }],
        ["nothing", null],
    ] as const)("reports %s as not a serial port and calls back, so Flash does not hang", (_name, address) => {
        useDevicesStore().select(address);
        const callback = vi.fn();

        AutoBackup.execute(callback);

        expect(serialConnect).not.toHaveBeenCalled();
        expect(guiLog).toHaveBeenCalledWith("firmwareFlasherNoValidPort");
        expect(callback).toHaveBeenCalledWith(false);
    });

    it("tells the flash when the port does not open, so that the flash can end", () => {
        const callback = vi.fn();
        AutoBackup.callback = callback;

        // The event that serial.connect dispatches when the port does not open.
        AutoBackup.handleConnect(new CustomEvent("connect", { detail: false }));

        expect(callback).toHaveBeenCalledWith(false);
        expect(guiLog).toHaveBeenCalledWith("serialPortOpenFail");
    });
});
