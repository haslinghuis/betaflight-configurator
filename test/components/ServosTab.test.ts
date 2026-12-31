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
import ServosTab from "../../src/components/tabs/ServosTab.vue";
import { useFlightControllerStore } from "../../src/stores/fc";
import * as timers from "../../src/js/timers";
import MSP from "../../src/js/msp";
import MSPCodes from "../../src/js/msp/MSPCodes";
import { MspError } from "../../src/js/msp/mspErrors";
import { mspHelper } from "../../src/js/msp/MSPHelper";
import { MIXER_IDS } from "../../src/js/utils/servoMixerModel";

const saveToEepromMock = vi.hoisted(() => vi.fn());

vi.mock("../../src/js/timers", () => ({
    addInterval: vi.fn(),
    removeInterval: vi.fn(),
    addTimeout: vi.fn(),
    removeTimeout: vi.fn(),
}));
vi.mock("../../src/js/msp", () => ({ default: { promise: vi.fn(), send_message: vi.fn() } }));
vi.mock("../../src/js/msp/MSPHelper", () => ({
    mspHelper: { sendServoConfigurations: vi.fn(), sendServoMixRules: vi.fn() },
}));
vi.mock("../../src/composables/useReboot", () => ({ useReboot: () => ({ saveToEeprom: saveToEepromMock }) }));
vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));
vi.mock("i18next-vue", () => ({
    useTranslation: () => ({
        t: (key: string, params?: object) => (params ? `${key} ${JSON.stringify(params)}` : key),
    }),
}));
vi.mock("../../src/js/gui_log", () => ({ gui_log: vi.fn() }));

const SERVO = { min: 1000, middle: 1500, max: 2000, rate: 100, indexOfChannelToForward: 255, reversedInputSources: 0 };

/** The `<script setup>` bindings the tests drive; script setup exposes nothing to the type of `vm`. */
interface ServosVm {
    servoData: number[];
    servoConfigs: { min: number; middle: number; max: number; rate: number; indexOfChannelToForward: number }[];
    configHasChanged: boolean;
    mixerDirty: boolean;
    liveMode: boolean;
    servoMixBoxItems: { value: number; label: string; disabled?: boolean }[];
    servoConfigRows: { label: string }[];
    servoMixRules: { rate: number }[];
    onMixRuleChange: () => void;
    saveServoConfig: () => Promise<void>;
    onServoChange: () => void;
}

function mountTab() {
    return shallowMount(ServosTab, {
        global: {
            renderStubDefaultSlot: true,
            mocks: { $t: (key: string, params?: object) => (params ? `${key} ${JSON.stringify(params)}` : key) },
        },
    });
}

let fcStore: ReturnType<typeof useFlightControllerStore>;

describe("Servos MSP wiring", () => {
    let wrapper: ReturnType<typeof mountTab>;
    const vm = () => wrapper.vm as unknown as ServosVm;

    beforeEach(async () => {
        vi.resetAllMocks();
        setActivePinia(createPinia());
        fcStore = useFlightControllerStore();
        fcStore.resetState();
        fcStore.config.apiVersion = "1.47.0";
        fcStore.servoConfig = [{ ...SERVO }, { ...SERVO }];
        vi.mocked(MSP.promise).mockResolvedValue(undefined);
        vi.mocked(mspHelper.sendServoConfigurations).mockResolvedValue(undefined);
        wrapper = mountTab();
        await flushPromises();
    });

    afterEach(() => {
        wrapper.unmount();
    });

    it("starts servo polling after the load and copies each reply into the bars", async () => {
        const servoTick = vi.mocked(timers.addInterval).mock.calls.find(([name]) => name === "servo_data_pull")![1];

        servoTick();
        const [code, , , onServoData] = vi.mocked(MSP.send_message).mock.calls.at(-1)!;
        expect(code).toBe(MSPCodes.MSP_SERVO);
        fcStore.servoData = [1100, 1900];
        (onServoData as () => void)();
        await flushPromises();

        expect(vm().servoData).toEqual([1100, 1900]);
    });

    it("sends the clamped edits and clears the dirty flag after a save", async () => {
        vm().servoConfigs[0].min = 100;
        expect(vm().configHasChanged).toBe(true);

        await vm().saveServoConfig();

        expect(mspHelper.sendServoConfigurations).toHaveBeenCalledOnce();
        expect(fcStore.servoConfig[0].min).toBe(500);
        expect(vm().configHasChanged).toBe(false);
    });

    it("previews an edit in live mode without persisting it", async () => {
        vm().liveMode = true;
        vm().servoConfigs[1].max = 1800;
        vm().onServoChange();
        const preview = vi.mocked(timers.addTimeout).mock.calls.find(([name]) => name === "servos_update")![1];

        preview();
        await flushPromises();

        expect(mspHelper.sendServoConfigurations).toHaveBeenCalledOnce();
        expect(fcStore.servoConfig[1].max).toBe(1800);
        expect(vm().configHasChanged).toBe(true);
    });

    it("uses the Modes tab names and disables modes missing from the FC", () => {
        fcStore.auxConfig = ["ARM", "SERVO1"];

        expect(vm().servoMixBoxItems).toEqual([
            { value: 0, label: "servosMixerBoxAlways" },
            { value: 1, label: "SERVO1", disabled: false },
            { value: 2, label: "SERVO2", disabled: true },
            { value: 3, label: "SERVO3", disabled: true },
        ]);
    });

    it("distinguishes unused rows by their CLI servo numbers", () => {
        expect(vm().servoConfigRows.map((row) => row.label)).toEqual([
            'servosOutputUnusedCliServo {"index":0}',
            'servosOutputUnusedCliServo {"index":1}',
        ]);
    });

    it("passes just the output number to the forwarding label for a driven row", async () => {
        fcStore.mixerConfig.mixer = MIXER_IDS.GIMBAL;
        await flushPromises();

        expect(wrapper.get('input[type="checkbox"]').attributes("aria-label")).toBe(
            'servosForwardChannel {"channel":1,"servo":1}',
        );
    });

    describe("saving custom mixer rules", () => {
        beforeEach(async () => {
            wrapper.unmount();
            fcStore.mixerConfig.mixer = MIXER_IDS.CUSTOM_AIRPLANE;
            fcStore.servoRules = [{ target: 3, input: 0, rate: 100, speed: 0, min: 0, max: 100, box: 0 }];
            wrapper = mountTab();
            await flushPromises();
        });

        it("sends the edited rules", async () => {
            vm().servoMixRules[0].rate = 50;
            vm().onMixRuleChange();

            await vm().saveServoConfig();

            expect(mspHelper.sendServoMixRules).toHaveBeenCalledOnce();
            expect(fcStore.servoRules[0].rate).toBe(50);
        });

        it("locks the servo settings while the rule writes are pending", async () => {
            let finish!: () => void;
            vi.mocked(mspHelper.sendServoMixRules).mockReturnValueOnce(
                new Promise<void>((resolve) => (finish = resolve)),
            );
            vm().servoConfigs[0].min = 1100;
            vm().onMixRuleChange();

            const saving = vm().saveServoConfig();
            await flushPromises();

            expect(mspHelper.sendServoMixRules).toHaveBeenCalledOnce();
            for (const selector of [
                "input-number-stub",
                "select-stub",
                "switch-stub",
                "[data-rule-add]",
                "[data-rule-delete]",
            ]) {
                const controls = wrapper.findAll(selector);
                expect(controls.length).toBeGreaterThan(0);
                expect(controls.every((control) => control.attributes("disabled") === "true")).toBe(true);
            }
            const forwarding = wrapper.findAll<HTMLInputElement>('input[type="checkbox"]');
            expect(forwarding.length).toBeGreaterThan(0);
            expect(forwarding.every((control) => control.element.disabled)).toBe(true);
            expect(vm().configHasChanged).toBe(true);

            finish();
            await saving;
            expect(forwarding.every((control) => !control.element.disabled)).toBe(true);
            expect(vm().configHasChanged).toBe(false);
        });

        it("unlocks the settings and keeps both edits dirty if the rule write fails", async () => {
            vi.mocked(mspHelper.sendServoMixRules).mockRejectedValueOnce(new Error("MSP timeout"));
            const log = vi.spyOn(console, "error").mockImplementation(() => {});
            vm().servoConfigs[0].min = 1100;
            vm().servoMixRules[0].rate = 50;
            vm().onMixRuleChange();

            await vm().saveServoConfig();

            log.mockRestore();
            expect(wrapper.get<HTMLInputElement>('input[type="checkbox"]').element.disabled).toBe(false);
            expect(vm().configHasChanged).toBe(true);
            expect(vm().mixerDirty).toBe(true);
        });

        it("saves servo edits without sending unchanged rules", async () => {
            vm().servoConfigs[0].min = 1100;

            await vm().saveServoConfig();

            expect(mspHelper.sendServoConfigurations).toHaveBeenCalledOnce();
            expect(mspHelper.sendServoMixRules).not.toHaveBeenCalled();
        });

        it.each([0, 101, -101])("refuses rate %i before sending any configuration", async (rate) => {
            vm().servoMixRules[0].rate = rate;
            vm().onMixRuleChange();

            await vm().saveServoConfig();

            expect(mspHelper.sendServoConfigurations).not.toHaveBeenCalled();
            expect(mspHelper.sendServoMixRules).not.toHaveBeenCalled();
        });
    });

    describe("deleting a custom mixer rule", () => {
        const rule = { target: 3, input: 0, rate: 100, speed: 0, min: 0, max: 100, box: 0 };
        const remove = (idx: number) =>
            (vm() as unknown as { removeServoMixRule: (i: number) => Promise<void> }).removeServoMixRule(idx);

        beforeEach(async () => {
            wrapper.unmount();
            fcStore.mixerConfig.mixer = MIXER_IDS.CUSTOM_AIRPLANE;
            fcStore.servoRules = [{ ...rule }, { ...rule, target: 4 }];
            wrapper = shallowMount(ServosTab, {
                attachTo: document.body,
                global: { renderStubDefaultSlot: true, mocks: { $t: (key: string) => key } },
            });
            await flushPromises();
        });

        // The stubs aren't focusable, so read which element focus() was called on.
        function focusedTarget(focus: ReturnType<typeof vi.spyOn>) {
            const el = focus.mock.contexts.at(-1) as HTMLElement;
            return el.hasAttribute("data-rule-add") ? "add" : el.getAttribute("data-rule-delete");
        }

        it("moves focus to the rule above when the last one is deleted, then to Add rule", async () => {
            const focus = vi.spyOn(HTMLElement.prototype, "focus");

            await remove(1);
            expect(focusedTarget(focus)).toBe("0");

            await remove(0);
            expect(focusedTarget(focus)).toBe("add");
        });

        it("moves focus to the rule that took the deleted one's place", async () => {
            const focus = vi.spyOn(HTMLElement.prototype, "focus");

            await remove(0);

            expect(focusedTarget(focus)).toBe("0");
        });
    });

    it("shows the empty list message after reading an empty custom mixer", async () => {
        fcStore.mixerConfig.mixer = MIXER_IDS.CUSTOM_AIRPLANE;
        await flushPromises();

        expect(wrapper.text()).toContain("servosMixerNoRules");
        expect(wrapper.text()).toContain("0 / 16");
        expect(wrapper.text()).not.toContain("servosMixerLoadFailed");
    });

    describe("when the servo mixer rules couldn't be read", () => {
        async function remountWithMixer(mixer: number) {
            wrapper.unmount();
            fcStore.mixerConfig.mixer = mixer;
            fcStore.servoRulesParseOk = false;
            wrapper = mountTab();
            await flushPromises();
            vm().servoConfigs[0].min = 1100;
        }

        it("still saves servo edits on a preset mixer, which doesn't use the rules", async () => {
            await remountWithMixer(MIXER_IDS.FLYING_WING);

            await vm().saveServoConfig();

            expect(mspHelper.sendServoConfigurations).toHaveBeenCalledOnce();
        });

        it("blocks Save on a custom mixer, so the unknown rules aren't overwritten", async () => {
            await remountWithMixer(MIXER_IDS.CUSTOM_AIRPLANE);
            expect(wrapper.text()).toContain("servosMixerLoadFailed");
            expect(wrapper.text()).not.toContain("servosMixerNoRules");
            expect(wrapper.text()).not.toContain("0 / 16");

            await vm().saveServoConfig();

            expect(mspHelper.sendServoConfigurations).not.toHaveBeenCalled();
        });
    });

    it("does not change the other fields during a live preview", async () => {
        vm().liveMode = true;
        vm().servoConfigs[1].max = 1400;
        vm().onServoChange();
        const preview = vi.mocked(timers.addTimeout).mock.calls.find(([name]) => name === "servos_update")![1];

        preview();
        await flushPromises();

        expect(fcStore.servoConfig[1]).toMatchObject({ min: 1000, middle: 1400, max: 1400 });
        expect(vm().servoConfigs[1]).toMatchObject({ min: 1000, middle: 1500, max: 1400 });
    });

    it("clamps middle into min..max and keeps min <= max before sending", async () => {
        vm().servoConfigs[0].min = 1000;
        vm().servoConfigs[0].middle = 900;
        vm().servoConfigs[0].max = 2000;

        vm().servoConfigs[1].min = 1800;
        vm().servoConfigs[1].middle = 1500;
        vm().servoConfigs[1].max = 1200;

        await vm().saveServoConfig();

        expect(fcStore.servoConfig[0]).toMatchObject({ min: 1000, middle: 1000, max: 2000 });
        expect(vm().servoConfigs[0]).toMatchObject({ min: 1000, middle: 1000, max: 2000 });
        expect(fcStore.servoConfig[1]).toMatchObject({ min: 1800, middle: 1800, max: 1800 });
        expect(vm().servoConfigs[1]).toMatchObject({ min: 1800, middle: 1800, max: 1800 });
    });

    it("keeps the tab dirty and skips EEPROM persistence when sendServoConfigurations rejects", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.mocked(mspHelper.sendServoConfigurations).mockRejectedValueOnce(
            new MspError("FC rejected servo 1 configuration", MSPCodes.MSP_SET_SERVO_CONFIGURATION),
        );
        vm().servoConfigs[0].middle = 1400;

        await vm().saveServoConfig();

        expect(saveToEepromMock).not.toHaveBeenCalled();
        expect(vm().configHasChanged).toBe(true);
    });

    it("disables servo row inputs while a save is pending", async () => {
        let release!: () => void;
        vi.mocked(mspHelper.sendServoConfigurations).mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    release = resolve;
                }),
        );

        const saving = vm().saveServoConfig();
        await flushPromises();

        expect(wrapper.find('input[type="checkbox"]').attributes("disabled")).toBeDefined();

        release();
        await saving;
        await flushPromises();

        expect(wrapper.find('input[type="checkbox"]').attributes("disabled")).toBeUndefined();
    });
});
