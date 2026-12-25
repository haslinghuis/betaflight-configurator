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

vi.mock("../../src/composables/useDialog", () => ({ useDialog: () => ({}) }));

import { useFirmwareFlashing } from "../../src/composables/useFirmwareFlashing";
import { useConnectionStore } from "../../src/stores/connection";

function listeners(flashOnConnect = false, beginFlash?: () => boolean) {
    const { setupFlashingEventListeners } = useFirmwareFlashing({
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
    const options = {
        getFlashOnConnect: () => flashOnConnect,
        onBoardChange: vi.fn(),
        clearBufferedFirmware: vi.fn(),
        startFlashing: vi.fn(),
        initiateFlashing: vi.fn(),
        beginFlash,
    };
    return { ...setupFlashingEventListeners(options), options };
}

describe("useFirmwareFlashing reboot to bootloader", () => {
    let connectionStore: ReturnType<typeof useConnectionStore>;

    beforeEach(async () => {
        setActivePinia(createPinia());
        connectionStore = useConnectionStore();
        connectionStore.bootloaderRebootMode = 0;
    });

    it("flashes the board once it re-appears in DFU after a pending reboot, under the same lease", async () => {
        const { getConnectionManager } = await import("../../src/stores/connectionInstances");
        const { detectedUsbDevice, options } = listeners();
        const flash = getConnectionManager().acquireOperation("firmware_flasher");
        connectionStore.bootloaderRebootMode = 1;

        detectedUsbDevice("usb_1");

        expect(options.startFlashing).toHaveBeenCalledTimes(1);
        expect(connectionStore.bootloaderRebootMode).toBe(0);
        // The DFU flash continues under the lease of the Flash click; the protocol ends it.
        expect(getConnectionManager().operation).toBe(flash);
        flash?.release();
    });

    it("takes the flash lease for a flash on connect", () => {
        const beginFlash = vi.fn(() => true);
        const { detectedUsbDevice, options } = listeners(true, beginFlash);

        detectedUsbDevice("usb_1");

        expect(beginFlash).toHaveBeenCalledTimes(1);
        expect(options.initiateFlashing).toHaveBeenCalledTimes(1);
    });

    it("does not flash on connect when the flash lease is refused", () => {
        const beginFlash = vi.fn(() => false);
        const { detectedUsbDevice, options } = listeners(true, beginFlash);

        detectedUsbDevice("usb_1");

        expect(options.initiateFlashing).not.toHaveBeenCalled();
    });

    it("ignores a USB device while locked with no reboot pending", async () => {
        const { getConnectionManager } = await import("../../src/stores/connectionInstances");
        const { detectedUsbDevice, options } = listeners(true);
        getConnectionManager().acquireOperation("AutoDetect");

        detectedUsbDevice("usb_1");

        expect(options.startFlashing).not.toHaveBeenCalled();
        expect(options.initiateFlashing).not.toHaveBeenCalled();
        expect(connectionStore.connectLock).toBe(true);
    });

    it("keeps the board selection while the board drops off the bus to reboot", async () => {
        const { onDeviceRemoved, options } = listeners();
        connectionStore.bootloaderRebootMode = 4;

        await onDeviceRemoved("serial_1");

        expect(options.onBoardChange).not.toHaveBeenCalled();
    });

    it("keeps the firmware loaded when the board is removed while a flash is under way", async () => {
        const { getConnectionManager } = await import("../../src/stores/connectionInstances");
        const { onDeviceRemoved, options } = listeners();
        // The flash lease is held from the Flash click through the backup and its "exit" reboot.
        const flash = getConnectionManager().acquireOperation("firmware_flasher", { flash: true });
        expect(flash).not.toBeNull();
        await onDeviceRemoved("serial_1");
        expect(options.clearBufferedFirmware).not.toHaveBeenCalled();
        flash?.release();
        await onDeviceRemoved("serial_1");
        expect(options.clearBufferedFirmware).toHaveBeenCalledOnce();
    });
});
