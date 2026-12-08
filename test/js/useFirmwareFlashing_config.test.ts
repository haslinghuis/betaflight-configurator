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

const { dfuConnect } = vi.hoisted(() => ({ dfuConnect: vi.fn() }));

vi.mock("../../src/composables/useDialog", () => ({ useDialog: () => ({}) }));
vi.mock("../../src/js/Analytics", () => ({ getTracking: () => null }));
vi.mock("../../src/js/device_handler", () => ({
    default: {
        isListedDevice: () => false,
    },
}));
vi.mock("../../src/js/platform", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/js/platform")>()),
    getDfuProtocol: () => ({ connect: dfuConnect }),
}));

import { useFirmwareFlashing } from "../../src/composables/useFirmwareFlashing";
import { getConnectionManager, __resetConnectionManagerForTests } from "../../src/js/connection_manager";
import { useDevicesStore } from "../../src/stores/devices";
import type { ParsedHex } from "../../src/js/workers/hex_parser";

const POINTER_ADDRESS = 0x08002800;
const AREA_START = 0x08010000;
const AREA_END = 0x08014000;

function le32(value: number): number[] {
    return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

// A firmware image whose custom defaults pointer names a free 16 KiB area.
function firmwareWithDefaultsArea(): ParsedHex {
    const data = [...le32(AREA_START), ...le32(AREA_END)];
    return {
        data: [{ address: POINTER_ADDRESS, bytes: data.length, data }],
        end_of_file: true,
        bytes_total: data.length,
        start_linear_address: 0,
    };
}

/** The operation lease that the tab takes at the Flash click. */
function flashLease() {
    return getConnectionManager().acquireOperation("firmware_flasher");
}

function flasher(firmware: ParsedHex) {
    const flashing = useFirmwareFlashing({
        flashingMessage: vi.fn(),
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
    flashing.firmwareState.parsedHex = firmware;
    return flashing;
}

describe("useFirmwareFlashing board config insertion", () => {
    beforeEach(() => {
        __resetConnectionManagerForTests();
        setActivePinia(createPinia());
        useDevicesStore().select({ type: "usb", id: "usb_1" });
        dfuConnect.mockReset();
    });

    it("writes a loaded board config into the custom defaults area", () => {
        const firmware = firmwareWithDefaultsArea();
        const clearBoardConfig = vi.fn();

        flasher(firmware).startFlashing({ config: "set x = 1", clearBoardConfig, lease: flashLease() });

        const text = "# Betaflight\nset x = 1\0";
        expect(firmware.data[1]).toEqual({
            address: AREA_START,
            bytes: text.length,
            data: [...text].map((c) => c.charCodeAt(0)),
        });
        expect(firmware.configInserted).toBe(true);
        expect(clearBoardConfig).not.toHaveBeenCalled();
        expect(dfuConnect).toHaveBeenCalledWith("usb_1", firmware, expect.anything());
    });

    it("leaves the image alone when no board config is loaded", () => {
        const firmware = firmwareWithDefaultsArea();
        const before = structuredClone(firmware);

        // FirmwareFlasherTab holds `{}` until a config is loaded.
        flasher(firmware).startFlashing({ config: {}, lease: flashLease() });

        expect(firmware).toEqual(before);
        expect(dfuConnect).toHaveBeenCalledWith("usb_1", firmware, expect.anything());
    });
});

describe("useFirmwareFlashing refused start", () => {
    beforeEach(() => {
        __resetConnectionManagerForTests();
        setActivePinia(createPinia());
        useDevicesStore().select({ type: "usb", id: "usb_1" });
        dfuConnect.mockReset();
    });

    it("does not start when another operation holds the link", () => {
        const probe = getConnectionManager().acquireOperation("AutoDetect");
        const resetFlashingState = vi.fn();
        vi.spyOn(console, "warn").mockImplementation(() => {});

        flasher(firmwareWithDefaultsArea()).startFlashing({ resetFlashingState, lease: null });

        expect(resetFlashingState).toHaveBeenCalledTimes(1);
        expect(dfuConnect).not.toHaveBeenCalled();
        expect(getConnectionManager().operation).toBe(probe);
    });

    it("does not start with a flash lease that has ended", () => {
        const lease = flashLease();
        lease?.release();
        vi.spyOn(console, "warn").mockImplementation(() => {});

        flasher(firmwareWithDefaultsArea()).startFlashing({ lease });

        expect(dfuConnect).not.toHaveBeenCalled();
    });

    it("ends the flash when no firmware is loaded", () => {
        const flashing = flasher(firmwareWithDefaultsArea());
        flashing.firmwareState.parsedHex = null;
        const resetFlashingState = vi.fn();

        flashing.startFlashing({ resetFlashingState, lease: flashLease() });

        expect(resetFlashingState).toHaveBeenCalledTimes(1);
        expect(getConnectionManager().busy.value).toBe(false);
    });

    it("keeps the lease for the protocol, which ends the flash", () => {
        flasher(firmwareWithDefaultsArea()).startFlashing({ lease: flashLease() });

        expect(dfuConnect).toHaveBeenCalledTimes(1);
        expect(getConnectionManager().busy.value).toBe(true);
        expect(dfuConnect.mock.calls[0][2].lease).toBe(getConnectionManager().operation);
    });

    it("does not run the workflow without its flash lease", async () => {
        const saveFirmware = vi.fn(async () => true);

        await flasher(firmwareWithDefaultsArea()).runFlashWorkflow({
            lease: null,
            firmwareType: "UF2",
            saveFirmware,
            initiateFlashing: vi.fn(async () => {}),
        });

        expect(saveFirmware).not.toHaveBeenCalled();
    });

    it.each([true, false])("ends the flash lease when a UF2 file is saved (saved=%s)", async (saved) => {
        const lease = flashLease();

        await flasher(firmwareWithDefaultsArea()).runFlashWorkflow({
            lease,
            firmwareType: "UF2",
            saveFirmware: vi.fn(async () => saved),
            initiateFlashing: vi.fn(async () => {}),
        });

        expect(lease?.released).toBe(true);
    });

    it("ends the flash lease when the UF2 save throws", async () => {
        const lease = flashLease();

        await expect(
            flasher(firmwareWithDefaultsArea()).runFlashWorkflow({
                lease,
                firmwareType: "UF2",
                saveFirmware: vi.fn(async () => {
                    throw new Error("disk full");
                }),
                initiateFlashing: vi.fn(async () => {}),
            }),
        ).rejects.toThrow("disk full");

        expect(lease?.released).toBe(true);
    });

    it("ends the flash lease when an ESP32 flash ends", async () => {
        const lease = flashLease();

        // No ESP32 image is loaded, so the flash fails at once.
        await flasher(firmwareWithDefaultsArea()).runFlashWorkflow({
            lease,
            firmwareType: "BIN",
            initiateFlashing: vi.fn(async () => {}),
        });

        expect(lease?.released).toBe(true);
    });
});
