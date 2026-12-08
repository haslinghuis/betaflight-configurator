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

const { dfuConnect, dfuRequestPermission, stm32Connect, handler } = vi.hoisted(() => {
    const listed = ["serial_1", "/dev/ttyACM0", "COM8", "capacitor-usb-1"];
    return {
        dfuConnect: vi.fn(),
        dfuRequestPermission: vi.fn(async () => null),
        stm32Connect: vi.fn(),
        handler: {
            isListedDevice: (address: { type: string; id?: string } | null) =>
                address?.type === "serial" && listed.includes(address.id ?? ""),
        },
    };
});

vi.mock("../../src/composables/useDialog", () => ({ useDialog: () => ({}) }));
vi.mock("../../src/js/Analytics", () => ({ getTracking: () => null }));
vi.mock("../../src/js/protocols/webstm32", () => ({ default: { connect: stm32Connect } }));
vi.mock("../../src/js/device_handler", () => ({ default: handler }));
vi.mock("../../src/js/platform", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/js/platform")>()),
    getDfuProtocol: () => ({ connect: dfuConnect, requestPermission: dfuRequestPermission }),
}));

import { useFirmwareFlashing } from "../../src/composables/useFirmwareFlashing";
import { getConnectionManager, __resetConnectionManagerForTests } from "../../src/js/connection_manager";
import { useDevicesStore } from "../../src/stores/devices";
import type { ParsedHex } from "../../src/js/workers/hex_parser";
import type { DeviceAddress } from "../../src/js/device_address";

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

function flash(address: DeviceAddress | null) {
    useDevicesStore().select(address);
    const flashing = flasher();
    flashing.firmwareState.parsedHex = firmware;
    // A flash runs under the operation lease that the tab takes at the Flash click.
    flashing.startFlashing({ config: {}, lease: getConnectionManager().acquireOperation("firmware_flasher") });
}

describe("useFirmwareFlashing port routing", () => {
    beforeEach(() => {
        __resetConnectionManagerForTests();
        setActivePinia(createPinia());
        dfuConnect.mockReset();
        dfuRequestPermission.mockClear();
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
            expect(dfuRequestPermission).not.toHaveBeenCalled();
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

        expect(dfuRequestPermission).toHaveBeenCalled();
        expect(stm32Connect).not.toHaveBeenCalled();
    });

    describe("DFU exit", () => {
        const exitDfu = () => flasher().exitDfu();

        it("holds its own operation lease and passes it to the DFU protocol", async () => {
            dfuRequestPermission.mockResolvedValueOnce({ path: "usb_1" } as never);

            await exitDfu();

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

        it("ends its lease when the DFU request fails", async () => {
            dfuRequestPermission.mockRejectedValueOnce(new Error("blocked"));

            await exitDfu();

            expect(getConnectionManager().busy.value).toBe(false);
        });

        it("does not start while a flash holds the link", async () => {
            const flashLease = getConnectionManager().acquireOperation("firmware_flasher");
            const flashingMessage = vi.fn();

            await flasher(flashingMessage).exitDfu();

            expect(dfuRequestPermission).not.toHaveBeenCalled();
            expect(getConnectionManager().operation).toBe(flashLease);
            expect(flashingMessage).toHaveBeenCalledWith("tabSwitchWaitForOperation", "NEUTRAL");
        });
    });
});
