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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, shallowMount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import Features from "../../src/js/Features";
import { MIXER_IDS } from "../../src/js/utils/servoMixerModel";
import { nextTick } from "vue";
import FailsafeTab from "../../src/components/tabs/FailsafeTab.vue";
import MSP from "../../src/js/msp";
import MSPCodes from "../../src/js/msp/MSPCodes";
import { useFlightControllerStore } from "../../src/stores/fc";

const saveAndReboot = vi.fn();

vi.mock("../../src/js/msp", () => ({ default: { promise: vi.fn() } }));
vi.mock("../../src/js/msp/MSPHelper", () => ({
    mspHelper: { crunch: () => [], sendRxFailConfig: (callback: () => void) => callback() },
}));
vi.mock("../../src/composables/useReboot", () => ({ useReboot: () => ({ saveAndReboot }) }));
vi.mock("../../src/js/localization", () => ({
    i18n: {
        getMessage: (key: string, params?: Record<string, unknown>) =>
            params ? `${key} ${Object.values(params).join(" ")}` : key,
    },
}));

function mountTab() {
    return shallowMount(FailsafeTab, {
        global: {
            renderStubDefaultSlot: true,
            mocks: { $t: (key: string) => key },
        },
    });
}

describe("Failsafe MSP wiring", () => {
    let wrapper: ReturnType<typeof mountTab>;

    beforeEach(() => {
        vi.resetAllMocks();
        setActivePinia(createPinia());
        useFlightControllerStore().config.apiVersion = "1.47.0";
        vi.mocked(MSP.promise).mockResolvedValue(undefined);
        saveAndReboot.mockResolvedValue(undefined);
    });

    afterEach(() => {
        wrapper.unmount();
    });

    it("loads the configuration on mount, then takes it as the clean baseline", async () => {
        wrapper = mountTab();
        await flushPromises();

        expect(vi.mocked(MSP.promise).mock.calls[0]).toEqual([MSPCodes.MSP_RX_CONFIG]);
        expect(vi.mocked(MSP.promise).mock.calls.at(-1)).toEqual([MSPCodes.MSP_MODE_RANGES]);
        expect((wrapper.vm as unknown as { configHasChanged: boolean }).configHasChanged).toBe(false);
    });

    it("resets the dirty baseline when the save goes through", async () => {
        wrapper = mountTab();
        await flushPromises();
        const fcStore = useFlightControllerStore();
        const vm = wrapper.vm as unknown as { configHasChanged: boolean; saveConfig: () => Promise<void> };

        fcStore.failsafeConfig.failsafe_delay += 1;
        await nextTick();
        expect(vm.configHasChanged).toBe(true);

        await vm.saveConfig();
        await nextTick();

        expect(saveAndReboot).toHaveBeenCalledOnce();
        expect(vm.configHasChanged).toBe(false);
    });
});

describe("Failsafe channel badges", () => {
    let wrapper: ReturnType<typeof mountTab>;

    beforeEach(() => {
        vi.resetAllMocks();
        setActivePinia(createPinia());
        vi.mocked(MSP.promise).mockResolvedValue(undefined);

        const fcStore = useFlightControllerStore();
        fcStore.config.apiVersion = "1.47.0";
        fcStore.rc.active_channels = 8;
        fcStore.rxFailConfig = Array.from({ length: 8 }, () => ({ mode: 1, value: 1500 }));
        fcStore.auxConfig = ["ARM", "ANGLE"];
        fcStore.auxConfigIds = [0, 1];
        fcStore.modeRanges = [
            { id: 0, auxChannelIndex: 0, range: { start: 1700, end: 2100 } },
            { id: 1, auxChannelIndex: 1, range: { start: 1300, end: 1700 } },
            { id: 1, auxChannelIndex: 2, range: { start: 900, end: 900 } }, // unused slot
        ];
        fcStore.servoConfig = [
            { min: 1000, max: 2000, middle: 1500, rate: 100, indexOfChannelToForward: 6, reversedInputSources: 0 },
            { min: 1100, max: 1900, middle: 1500, rate: 100, indexOfChannelToForward: 255, reversedInputSources: 0 },
            { min: 1000, max: 2000, middle: 1500, rate: 100, indexOfChannelToForward: 2, reversedInputSources: 0 },
        ];
    });

    afterEach(() => {
        wrapper.unmount();
    });

    function labels() {
        const vm = wrapper.vm as unknown as { activeChannels: { assignments: { label: string }[] }[] };
        return vm.activeChannels.map((channel) => channel.assignments.map((badge) => badge.label));
    }

    it("uses the same output numbers as Servos for a flying wing and its forwarded channels", async () => {
        const fcStore = useFlightControllerStore();
        fcStore.mixerConfig.mixer = MIXER_IDS.FLYING_WING;
        fcStore.servoConfig.push({ ...fcStore.servoConfig[1], indexOfChannelToForward: 3 });
        wrapper = mountTab();
        await flushPromises();

        expect(labels()[3]).toEqual(["failsafeChannelServoBadge 1 1100 1900"]);
        expect(labels()[6]).toContain("failsafeChannelServoBadge 3 1000 2000");
        expect(labels()[2]).toEqual(["failsafeChannelServoBadge 4 1000 2000"]);
    });

    it("shows both physical outputs when the heli mixer and servo tilt share a forwarded target", async () => {
        const fcStore = useFlightControllerStore();
        fcStore.mixerConfig.mixer = MIXER_IDS.HELI_120_CCPM;
        const features = new Features({ apiVersion: fcStore.config.apiVersion });
        fcStore.features.features = features;
        wrapper = mountTab();
        await flushPromises();

        expect(labels()[6]).toEqual(["failsafeChannelServoBadge 1 1000 2000"]);
        fcStore.features.features.enable("SERVO_TILT");
        expect(labels()[6]).toEqual(["failsafeChannelServoBadge 1 1000 2000", "failsafeChannelServoBadge 5 1000 2000"]);
        expect(labels()[2]).toEqual(["failsafeChannelServoBadge 3 1000 2000"]);
    });

    it("places forwarded outputs after the servo tilt pair", async () => {
        const fcStore = useFlightControllerStore();
        const features = new Features({ apiVersion: fcStore.config.apiVersion });
        features.enable("SERVO_TILT");
        fcStore.features.features = features;
        wrapper = mountTab();
        await flushPromises();

        expect(labels()[6]).toContain("failsafeChannelServoBadge 1 1000 2000");
        expect(labels()[2]).toEqual(["failsafeChannelServoBadge 3 1000 2000"]);
    });

    it("labels aux channels with their mode ranges and forwarding servos", async () => {
        wrapper = mountTab();
        await flushPromises();

        expect(labels()).toEqual([
            [],
            [],
            ["failsafeChannelServoBadge 2 1000 2000"], // second forwarded output
            [],
            ["ARM 1700–2100"],
            ["ANGLE 1300–1700"],
            ["failsafeChannelServoBadge 1 1000 2000"], // servo 1 forwards AUX3
            [],
        ]);
    });
});

describe("Failsafe GPS Rescue return speed", () => {
    let wrapper: ReturnType<typeof mountTab>;

    beforeEach(() => {
        vi.resetAllMocks();
        setActivePinia(createPinia());
        vi.mocked(MSP.promise).mockResolvedValue(undefined);
    });

    afterEach(() => {
        wrapper.unmount();
    });

    async function mountAt(apiVersion: string) {
        useFlightControllerStore().config.apiVersion = apiVersion;
        wrapper = mountTab();
        await flushPromises();
        return wrapper.vm as unknown as {
            limits: { groundSpeed: { min: number; max: number } };
            gpsRescueGroundSpeed: number;
        };
    }

    it("allows 0 m/s up to API 1.48", async () => {
        const vm = await mountAt("1.48.0");

        expect(vm.limits.groundSpeed).toEqual({ min: 0, max: 30 });
    });

    it("requires at least 2 m/s from API 1.49, matching the firmware's 200 cm/s", async () => {
        const vm = await mountAt("1.49.0");

        expect(vm.limits.groundSpeed).toEqual({ min: 2, max: 30 });
    });

    it("stores the return speed in cm/s", async () => {
        const vm = await mountAt("1.49.0");

        vm.gpsRescueGroundSpeed = 2;

        expect(useFlightControllerStore().gpsRescue.groundSpeed).toBe(200);
    });
});
