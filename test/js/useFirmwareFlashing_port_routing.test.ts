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
import { createPinia, setActivePinia } from "pinia";

// Which flasher a selected port goes to. The desktop app lists serial ports under their OS
// path ("/dev/ttyACM0", "COM8"), not Web Serial's "serial_N", so a prefix check sent them to
// the DFU permission fallback and Flash did nothing.

const { dfuConnect, requestDevicePermission, stm32Connect, handler } = vi.hoisted(() => {
    const listed = ["serial_1", "/dev/ttyACM0", "COM8", "capacitor-usb-1"];
    // The flasher asks Discovery for DFU permission; Discovery returns the granted address.
    const requestDevicePermission = vi.fn(async (): Promise<{ type: "usb"; id: string } | null> => null);
    return {
        dfuConnect: vi.fn(),
        requestDevicePermission,
        stm32Connect: vi.fn(),
        handler: {
            isListedDevice: (address: { type: string; id?: string } | null) =>
                address?.type === "serial" && listed.includes(address.id ?? ""),
            requestDevicePermission,
        },
    };
});

vi.mock("../../src/composables/useDialog", () => ({ useDialog: () => ({}) }));
vi.mock("../../src/js/Analytics", () => ({ getTracking: () => null }));
vi.mock("../../src/js/protocols/webstm32", () => ({ default: { connect: stm32Connect } }));
vi.mock("../../src/js/discovery", () => ({ default: handler }));
vi.mock("../../src/js/platform", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/js/platform")>()),
    // addEventListener: the serial facade subscribes to the device events of the DFU protocol.
    getDfuProtocol: () => ({ connect: dfuConnect, addEventListener: vi.fn() }),
}));

import { useFirmwareFlashing } from "../../src/composables/useFirmwareFlashing";
import { useDevicesStore } from "../../src/stores/devices";
import type { ParsedHex } from "../../src/js/workers/hex_parser";
import type { DeviceAddress } from "../../src/js/device_address";
import { getConnectionManager } from "../../src/stores/connectionInstances";

const firmware: ParsedHex = {
    data: [{ address: 0x08000000, bytes: 4, data: [1, 2, 3, 4] }],
    end_of_file: true,
    bytes_total: 4,
    start_linear_address: 0,
};

function flasher(flashingMessage = vi.fn()) {
    return useFirmwareFlashing({
        flashingMessage,
        flashProgress: vi.fn(),
        FLASH_MESSAGE_TYPES: {
            NEUTRAL: "NEUTRAL",
            VALID: "VALID",
            INVALID: "INVALID",
            ACTION: "ACTION",
            ERASING: "ERASING",
            FLASHING: "FLASHING",
            VERIFYING: "VERIFYING",
        },
        $t: (key) => key,
    });
}

function flash(address: DeviceAddress | null, resetFlashingState = vi.fn()) {
    useDevicesStore().select(address);
    const flashing = flasher();
    flashing.firmwareState.parsedHex = firmware;
    // A flash runs under the operation lease that the tab takes at the Flash click.
    flashing.startFlashing({
        config: {},
        lease: getConnectionManager().acquireOperation("firmware_flasher"),
        resetFlashingState,
    });
}

/** Lets the promise chain of a DFU permission request settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("useFirmwareFlashing port routing", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        dfuConnect.mockReset();
        requestDevicePermission.mockReset();
        requestDevicePermission.mockResolvedValue(null);
        stm32Connect.mockReset();
    });

    it.each(["serial_1", "/dev/ttyACM0", "COM8", "capacitor-usb-1"])(
        "reboots a listed serial port %s into the bootloader",
        (port) => {
            flash({ type: "serial", id: port });

            expect(stm32Connect).toHaveBeenCalledWith(
                { type: "serial", id: port },
                115200,
                firmware,
                expect.anything(),
            );
            expect(dfuConnect).not.toHaveBeenCalled();
            expect(requestDevicePermission).not.toHaveBeenCalled();
        },
    );

    it("flashes a DFU port directly", () => {
        flash({ type: "usb", id: "usb_316B387E3331" });

        expect(dfuConnect).toHaveBeenCalledWith("usb_316B387E3331", firmware, expect.anything());
        expect(stm32Connect).not.toHaveBeenCalled();
    });

    it.each([
        ["nothing", null],
        ["an unlisted serial port", { type: "serial", id: "COM99" }],
        ["a manual target", { type: "manual" }],
    ] as const)("asks for a DFU device when %s is selected", (_name, address) => {
        flash(address);

        expect(requestDevicePermission).toHaveBeenCalledWith("usb");
        expect(stm32Connect).not.toHaveBeenCalled();
    });

    describe("DFU permission when no valid port is selected", () => {
        it("flashes the granted DFU device", async () => {
            requestDevicePermission.mockResolvedValueOnce({ type: "usb", id: "usb_1" });

            flash(null);
            await settle();

            expect(dfuConnect).toHaveBeenCalledWith("usb_1", firmware, expect.anything());
        });

        it.each([
            ["no DFU device is granted", () => {}],
            [
                "the DFU connect fails",
                () => {
                    requestDevicePermission.mockResolvedValueOnce({ type: "usb", id: "usb_1" });
                    dfuConnect.mockRejectedValueOnce(new Error("open failed"));
                },
            ],
        ])("ends its lease and resets the flash state once when %s", async (_name, setup) => {
            setup();
            const resetFlashingState = vi.fn();

            flash(null, resetFlashingState);
            await settle();

            expect(getConnectionManager().busy.value).toBe(false);
            expect(resetFlashingState).toHaveBeenCalledTimes(1);
        });
    });

    describe("DFU exit", () => {
        const exitDfu = () => flasher().exitDfu();

        it("holds its own operation lease and passes it to the DFU protocol", async () => {
            requestDevicePermission.mockResolvedValueOnce({ type: "usb", id: "usb_1" });

            await exitDfu();

            expect(dfuConnect.mock.calls[0][0]).toBe("usb_1");
            const lease = dfuConnect.mock.calls[0][2].lease;
            expect(lease.owner).toBe("dfu_exit");
            // The DFU protocol ends it when the exit ends (mocked here, so it is still held).
            expect(getConnectionManager().operation).toBe(lease);
            lease.release();
        });

        it("ends its lease when no DFU device is picked", async () => {
            await exitDfu();

            expect(dfuConnect).not.toHaveBeenCalled();
            expect(getConnectionManager().busy.value).toBe(false);
        });

        it("does not start while a flash holds the link", async () => {
            const flashLease = getConnectionManager().acquireOperation("firmware_flasher");
            const flashingMessage = vi.fn();

            await flasher(flashingMessage).exitDfu();

            expect(requestDevicePermission).not.toHaveBeenCalled();
            expect(getConnectionManager().operation).toBe(flashLease);
            expect(flashingMessage).toHaveBeenCalledWith("tabSwitchWaitForOperation", "NEUTRAL");
        });
    });
});
