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

const { setConfig } = vi.hoisted(() => ({ setConfig: vi.fn() }));

vi.mock("../../../src/js/ConfigStorage", () => ({
    set: setConfig,
    get: (key: string, fallback: unknown) => ({ [key]: fallback }),
}));

import { createPinia, setActivePinia } from "pinia";
import { useDevicesStore } from "../../../src/stores/devices";

import {
    DEFAULT_DEVELOPMENT_OPTIONS,
    ENABLED_DEVELOPMENT_OPTIONS,
    applyDevelopmentOptions,
    enableDevelopmentOptions,
    resetDevelopmentOptions,
} from "../../../src/js/utils/developmentOptions";

describe("developmentOptions", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        vi.clearAllMocks();
    });

    it("saves the options once and passes each one to the device store", () => {
        applyDevelopmentOptions({
            showVirtualMode: true,
            showManualMode: false,
            showAllSerialDevices: false,
            backupOnFlash: 2,
        });

        expect(setConfig).toHaveBeenCalledWith({
            showVirtualMode: true,
            showManualMode: false,
            showAllSerialDevices: false,
            backupOnFlash: 2,
        });
        expect(setConfig).toHaveBeenCalledTimes(1);
        const devices = useDevicesStore();
        expect(devices.showVirtualMode).toBe(true);
        expect(devices.showManualMode).toBe(false);
        expect(devices.showAllSerialDevices).toBe(false);
    });

    it("leaves the device store alone for options that are not given", () => {
        const devices = useDevicesStore();
        devices.$patch({ showVirtualMode: true, showAllSerialDevices: true });

        applyDevelopmentOptions({ showManualMode: true, backupOnFlash: 0 });

        expect(setConfig).toHaveBeenCalledWith({ showManualMode: true, backupOnFlash: 0 });
        expect(devices.showManualMode).toBe(true);
        expect(devices.showVirtualMode).toBe(true);
        expect(devices.showAllSerialDevices).toBe(true);
    });

    it("resets to the defaults and enables the development set", () => {
        resetDevelopmentOptions();
        expect(setConfig).toHaveBeenLastCalledWith(DEFAULT_DEVELOPMENT_OPTIONS);

        enableDevelopmentOptions();
        expect(setConfig).toHaveBeenLastCalledWith(ENABLED_DEVELOPMENT_OPTIONS);
    });
});
