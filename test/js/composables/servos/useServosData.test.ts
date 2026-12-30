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
import { defineComponent } from "vue";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import MSP, { type MspResponse } from "../../../../src/js/msp";
import MSPCodes from "../../../../src/js/msp/MSPCodes";
import * as timers from "../../../../src/js/timers";
import { useFlightControllerStore } from "../../../../src/stores/fc";
import { useServosData } from "../../../../src/composables/servos/useServosData";

vi.mock("../../../../src/js/msp", () => ({ default: { promise: vi.fn(), send_message: vi.fn() } }));
vi.mock("../../../../src/js/timers", () => ({ addInterval: vi.fn(), removeInterval: vi.fn() }));

type ServosData = ReturnType<typeof useServosData>;

const LOAD_ORDER = [
    MSPCodes.MSP_MIXER_CONFIG,
    MSPCodes.MSP_FEATURE_CONFIG,
    MSPCodes.MSP_SERVO_CONFIGURATIONS,
    MSPCodes.MSP_SERVO_MIX_RULES,
    MSPCodes.MSP_RC,
    MSPCodes.MSP_BOXNAMES,
];

function mountData() {
    let data!: ServosData;
    const wrapper = mount(
        defineComponent({
            setup() {
                data = useServosData();
                return () => null;
            },
        }),
    );
    return { wrapper, data };
}

describe("useServosData", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        vi.resetAllMocks();
        vi.mocked(MSP.promise).mockResolvedValue(undefined);
    });

    it("loads mixer and features, servo configs, mix rules, RC and box names in that order", async () => {
        await mountData().data.loadServoConfigs();

        expect(vi.mocked(MSP.promise).mock.calls.map(([code]) => code)).toEqual(LOAD_ORDER);
    });

    it("marks the mix rules unknown when the FC answers the request with an error", async () => {
        const fcStore = useFlightControllerStore();
        fcStore.servoRules = [{ target: 3, input: 0, rate: 100, speed: 0, min: 0, max: 100, box: 0 }];
        fcStore.servoRulesParseOk = true;
        vi.mocked(MSP.promise).mockImplementation(async (code) =>
            code === MSPCodes.MSP_SERVO_MIX_RULES ? ({ unsupported: 1 } as MspResponse) : undefined,
        );

        await mountData().data.loadServoConfigs();

        expect(fcStore.servoRules).toEqual([]);
        expect(fcStore.servoRulesParseOk).toBe(false);
    });

    it("stops at the first failed request", async () => {
        vi.mocked(MSP.promise).mockRejectedValueOnce(new Error("MSP timeout"));

        await expect(mountData().data.loadServoConfigs()).rejects.toThrow("MSP timeout");

        expect(MSP.promise).toHaveBeenCalledOnce();
    });

    it("polls servos every 50 ms (to the caller's callback) and status every 250 ms, and removes both on unmount", () => {
        const onServoData = vi.fn();
        const { wrapper, data } = mountData();

        data.startPolling(onServoData);
        const [[servoName, servoTick, ...servoTiming], [statusName, statusTick, ...statusTiming]] = vi.mocked(
            timers.addInterval,
        ).mock.calls;
        expect([servoTiming, statusTiming]).toEqual([
            [50, false],
            [250, true],
        ]);

        servoTick();
        statusTick();
        expect(MSP.send_message).toHaveBeenNthCalledWith(1, MSPCodes.MSP_SERVO, false, false, onServoData);
        expect(MSP.send_message).toHaveBeenNthCalledWith(2, MSPCodes.MSP_STATUS);

        wrapper.unmount();
        expect(
            vi
                .mocked(timers.removeInterval)
                .mock.calls.map(([name]) => name)
                .sort(),
        ).toEqual([servoName, statusName].sort());
    });
});
