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
import MSP from "../../../../src/js/msp";
import MSPCodes from "../../../../src/js/msp/MSPCodes";
import { useNavigationStore } from "../../../../src/stores/navigation";
import { useFlightControllerStore } from "../../../../src/stores/fc";
import { useFailsafeData } from "../../../../src/composables/failsafe/useFailsafeData";

vi.mock("../../../../src/js/msp", () => ({ default: { promise: vi.fn() } }));

const LOAD_ORDER = [
    MSPCodes.MSP_RX_CONFIG,
    MSPCodes.MSP_FAILSAFE_CONFIG,
    MSPCodes.MSP_GPS_RESCUE,
    MSPCodes.MSP_RXFAIL_CONFIG,
    MSPCodes.MSP_FEATURE_CONFIG,
    MSPCodes.MSP_BOXNAMES,
    MSPCodes.MSP_BOXIDS,
    MSPCodes.MSP_RC,
    MSPCodes.MSP_RSSI_CONFIG,
    MSPCodes.MSP_MODE_RANGES,
];

const requested = () => vi.mocked(MSP.promise).mock.calls.map(([code]) => code);

describe("useFailsafeData", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        setActivePinia(createPinia());
        useFlightControllerStore().config.apiVersion = "1.41.0";
        vi.mocked(MSP.promise).mockResolvedValue(undefined);
    });

    it("loads in the order the tab depends on, including GPS Rescue from API 1.41", async () => {
        await useFailsafeData().loadFailsafeData();

        expect(requested()).toEqual(LOAD_ORDER);
    });

    it("loads the mixer with the servo configuration and requests features only once", async () => {
        useNavigationStore().allowedTabs = ["servos"];

        await useFailsafeData().loadFailsafeData();

        expect(requested()).toEqual([
            ...LOAD_ORDER.slice(0, -1),
            MSPCodes.MSP_MIXER_CONFIG,
            MSPCodes.MSP_SERVO_CONFIGURATIONS,
            MSPCodes.MSP_MODE_RANGES,
        ]);
    });

    it("skips GPS Rescue before API 1.41", async () => {
        useFlightControllerStore().config.apiVersion = "1.40.0";

        await useFailsafeData().loadFailsafeData();

        expect(requested()).toEqual(LOAD_ORDER.filter((code) => code !== MSPCodes.MSP_GPS_RESCUE));
    });

    it("stops at the first failed request", async () => {
        vi.mocked(MSP.promise).mockRejectedValueOnce(new Error("MSP timeout"));

        await expect(useFailsafeData().loadFailsafeData()).rejects.toThrow("MSP timeout");
        expect(MSP.promise).toHaveBeenCalledOnce();
    });
});
