import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import BoardAlignmentWizardDialog from "../../src/components/dialogs/BoardAlignmentWizardDialog.vue";
import MSP from "../../src/js/msp";
import MSPCodes from "../../src/js/msp/MSPCodes";
import { useFlightControllerStore } from "../../src/stores/fc";

vi.mock("../../src/js/msp", () => ({ default: { send_message: vi.fn() } }));
vi.mock("../../src/js/model", () => ({
    default: class {
        resize() {}
        rotateTo() {}
        dispose() {}
    },
}));
vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));

const ButtonStub = {
    props: ["label", "disabled"],
    emits: ["click"],
    template: `<button :disabled="disabled" @click="$emit('click', $event)">{{ label }}</button>`,
};

function mountDialog(accCalibration: number[] | null = null) {
    return mount(BoardAlignmentWizardDialog, {
        props: { currentAlignment: { roll: 0, pitch: 0, yaw: 0 }, accCalibration },
        global: { stubs: { UButton: ButtonStub }, mocks: { $t: (key: string) => key } },
    });
}

function button(wrapper: ReturnType<typeof mountDialog>, label: string) {
    const found = wrapper.findAll("button").find((b) => b.text() === label);
    if (!found) {
        throw new Error(`no ${label} button`);
    }
    return found;
}

/** The MSP reply callback of the most recent send_message call. */
function lastReply() {
    const call = vi.mocked(MSP.send_message).mock.lastCall;
    return call?.[3] as () => void;
}

describe("BoardAlignmentWizardDialog IMU polling", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        vi.useFakeTimers();
        setActivePinia(createPinia());
        const fcStore = useFlightControllerStore();
        fcStore.config.activeSensors = 1; // accelerometer present
        fcStore.config.configurationProblems = 0;
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("starts polling the raw IMU on start and re-requests 50 ms after each reply", async () => {
        const wrapper = mountDialog();

        await button(wrapper, "boardAlignmentWizard-Start").trigger("click");
        expect(MSP.send_message).toHaveBeenCalledExactlyOnceWith(
            MSPCodes.MSP_RAW_IMU,
            false,
            false,
            expect.any(Function),
        );

        lastReply()();
        vi.advanceTimersByTime(49);
        expect(MSP.send_message).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(1);
        expect(MSP.send_message).toHaveBeenCalledTimes(2);
        expect(vi.mocked(MSP.send_message).mock.lastCall?.[0]).toBe(MSPCodes.MSP_RAW_IMU);

        wrapper.unmount();
    });

    it("feeds each IMU reply to the pose detector", async () => {
        const wrapper = mountDialog();
        await button(wrapper, "boardAlignmentWizard-Start").trigger("click");

        // The detector needs a full buffer of six samples; with the store's zeroed accel it then
        // reports the missing signal.
        for (let i = 0; i < 6; i++) {
            lastReply()();
            vi.advanceTimersByTime(50);
        }
        await wrapper.vm.$nextTick();

        expect(wrapper.find(".wizard-detail").text()).toContain("No accel signal");
        wrapper.unmount();
    });

    it("adds the FC's accelerometer calibration back to each reading", async () => {
        // The store reads zero; the FC subtracted an offset of 1 g on Z, so gravity is there.
        const wrapper = mountDialog([0, 0, -2048]);
        await button(wrapper, "boardAlignmentWizard-Start").trigger("click");
        for (let i = 0; i < 6; i++) {
            lastReply()();
            vi.advanceTimersByTime(50);
        }
        await wrapper.vm.$nextTick();

        expect(wrapper.find(".wizard-detail").text()).not.toContain("No accel signal");
        wrapper.unmount();
    });

    it("starts on an uncalibrated accelerometer", () => {
        useFlightControllerStore().config.configurationProblems = 1; // PROBLEM_ACC_NEEDS_CALIBRATION
        const wrapper = mountDialog();
        expect(button(wrapper, "boardAlignmentWizard-Start").attributes("disabled")).toBeUndefined();
        wrapper.unmount();
    });

    it("warns only when a calibration exists that it could not read", () => {
        const unread = mountDialog(null);
        expect(unread.text()).toContain("boardAlignmentWizard-AccCalibrationUnknown");
        unread.unmount();
        const read = mountDialog([0, 0, 0]);
        expect(read.text()).not.toContain("boardAlignmentWizard-AccCalibrationUnknown");
        read.unmount();
    });

    it.each([
        [
            "the wizard is cancelled",
            (wrapper: ReturnType<typeof mountDialog>) =>
                button(wrapper, "boardAlignmentWizard-Cancel").trigger("click"),
        ],
        ["the dialog unmounts", (wrapper: ReturnType<typeof mountDialog>) => wrapper.unmount()],
    ])("stops polling when %s", async (_label, close) => {
        const wrapper = mountDialog();
        await button(wrapper, "boardAlignmentWizard-Start").trigger("click");
        lastReply()();

        await close(wrapper);
        vi.advanceTimersByTime(1000);

        expect(MSP.send_message).toHaveBeenCalledTimes(1);
        wrapper.unmount();
    });
});

describe("BoardAlignmentWizardDialog result", () => {
    const S = Math.SQRT1_2;
    // A board mounted straight (board_align 0/0/0): readings for flat, nose down, roll right.
    const LEVEL_POSES = { flatAccel: [0, 0, 1], pitchAccel: [-S, 0, S], rollAccel: [0, S, S], yawIntegralDeg: -45 };

    interface ResultVm {
        captured: Record<string, unknown>;
        runComputation: () => void;
        phase: string;
    }

    beforeEach(() => {
        vi.resetAllMocks();
        setActivePinia(createPinia());
        const fcStore = useFlightControllerStore();
        fcStore.config.activeSensors = 1;
        fcStore.config.configurationProblems = 0;
    });

    async function resultFor(pendingAlignment: { roll: number; pitch: number; yaw: number } | null) {
        const wrapper = mount(BoardAlignmentWizardDialog, {
            props: { currentAlignment: { roll: 0, pitch: 0, yaw: 0 }, pendingAlignment },
            global: { stubs: { UButton: ButtonStub }, mocks: { $t: (key: string) => key } },
        });
        const vm = wrapper.vm as unknown as ResultVm;
        Object.assign(vm.captured, LEVEL_POSES);
        vm.runComputation();
        await wrapper.vm.$nextTick();
        await wrapper.vm.$nextTick();
        const phase = vm.phase;
        wrapper.unmount();
        return phase;
    }

    it("reports no change when the detection matches the FC and the form", async () => {
        expect(await resultFor(null)).toBe("result_nochange");
        expect(await resultFor({ roll: 0, pitch: 0, yaw: 0 })).toBe("result_nochange");
        // another spelling of the same rotation
        expect(await resultFor({ roll: 0, pitch: 0, yaw: 360 })).toBe("result_nochange");
    });

    it("accepts a no-change result only when the user presses Accept", async () => {
        const wrapper = mount(BoardAlignmentWizardDialog, {
            props: { currentAlignment: { roll: 0, pitch: 0, yaw: 0 } },
            global: { stubs: { UButton: ButtonStub }, mocks: { $t: (key: string) => key } },
        });
        const vm = wrapper.vm as unknown as ResultVm;
        Object.assign(vm.captured, LEVEL_POSES);
        vm.runComputation();
        await wrapper.vm.$nextTick();
        await wrapper.vm.$nextTick();
        expect(wrapper.emitted("confirm")).toBeUndefined();

        await wrapper
            .findAll("button")
            .find((b) => b.text() === "sensorSetupAcceptBoardAlignment")!
            .trigger("click");
        expect(wrapper.emitted("confirm")).toEqual([[{ roll: 0, pitch: 0, yaw: 0 }]]);
        wrapper.unmount();
    });

    it("offers Apply when the form holds an unsaved value the detection contradicts", async () => {
        expect(await resultFor({ roll: 0, pitch: 0, yaw: 90 })).toBe("test");
    });
});
