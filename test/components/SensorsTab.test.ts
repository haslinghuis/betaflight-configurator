import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, shallowMount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { ref } from "vue";
import UButton from "@nuxt/ui/components/Button.vue";
import SensorsTab from "../../src/components/tabs/SensorsTab.vue";
import AlignmentAngles from "../../src/components/elements/AlignmentAngles.vue";
import SensorSetupSteps from "../../src/components/tabs/sensors/SensorSetupSteps.vue";
import UiBox from "../../src/components/elements/UiBox.vue";
import { useSensorCalibrationStore, fcCalibrationKey } from "../../src/stores/sensorCalibration";
import * as timers from "../../src/js/timers";
import { useFlightControllerStore } from "../../src/stores/fc";
import { ipCoordinates } from "../../src/js/utils/ipGeolocation";
import MSP from "../../src/js/msp";
import MSPCodes from "../../src/js/msp/MSPCodes";
import { gui_log } from "../../src/js/gui_log";
import { isMspCliSupported, send as cliSend } from "../../src/composables/useMspCliSession";
import { characterizeTumble } from "../../src/js/utils/magCharacterizationCompute";

const data = vi.hoisted(() => ({
    loadSensorsConfig: vi.fn(),
    loadBoardAlignment: vi.fn(),
    sendSensorsConfig: vi.fn(),
    loadGpsData: vi.fn(),
    startAccCalibration: vi.fn(),
    loadBoardInfo: vi.fn(),
    requestAttitude: vi.fn(),
    requestAltitude: vi.fn(),
    requestAttitudeQuaternion: vi.fn(),
}));
const gates = vi.hoisted(() => [] as { value: unknown }[][]);
const writeFeaturePort = vi.hoisted(() => vi.fn());
const saveToEeprom = vi.hoisted(() => vi.fn());
const reboot = vi.hoisted(() => vi.fn());

vi.mock("../../src/js/timers", () => ({
    addInterval: vi.fn(),
    removeInterval: vi.fn(),
    pauseInterval: vi.fn(),
    resumeInterval: vi.fn(),
    addTimeout: vi.fn(),
    removeTimeout: vi.fn(),
}));
vi.mock("../../src/composables/sensors/useSensorsData", () => ({
    useSensorsData: (...args: { value: unknown }[]) => {
        gates.push(args);
        return data;
    },
}));
vi.mock("../../src/js/msp", () => ({ default: { promise: vi.fn(), send_message: vi.fn() } }));
vi.mock("../../src/js/sensor_types", () => ({ sensorTypes: vi.fn(async () => null) }));
vi.mock("../../src/js/model", () => ({
    default: class {
        resize() {}
        rotateTo() {}
        dispose() {}
    },
}));
vi.mock("../../libraries/flightIndicators", () => ({
    flightIndicator: () => ({ setRoll() {}, setPitch() {}, setHeading() {}, setAltitude() {} }),
}));
vi.mock("../../src/composables/ports/useFeaturePort", () => ({
    useFeaturePort: () => ({
        available: ref(false),
        writable: ref(false),
        options: ref([]),
        selectedIdentifier: ref(null),
        conflict: ref(null),
        selection: ref(null),
        load: async () => {},
        write: writeFeaturePort,
    }),
}));
vi.mock("../../src/composables/useDronecanDevice", () => ({
    useDronecanDevice: () => ({
        supported: ref(false),
        enabled: ref(false),
        deviceOptions: ref([]),
        selectedDevice: ref(null),
        load: async () => {},
        write: async () => {},
    }),
}));
vi.mock("../../src/composables/useReboot", () => ({ useReboot: () => ({ saveToEeprom, reboot }) }));
vi.mock("../../src/js/tab_adapters", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/js/tab_adapters")>()),
    tabSwitchCleanup: (callback: () => void) => callback(),
}));
vi.mock("../../src/js/utils/ipGeolocation", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/js/utils/ipGeolocation")>()),
    ipCoordinates: vi.fn(),
}));
vi.mock("../../src/js/localization", () => ({
    i18n: {
        // Keep the key as the text; append placeholder values so labels that carry data can be asserted.
        getMessage: (key: string, params?: Record<string, unknown>) =>
            params ? `${key}:${JSON.stringify(params)}` : key,
    },
}));
vi.mock("../../src/js/gui_log", () => ({ gui_log: vi.fn() }));
const dialogOpen = vi.hoisted(() => vi.fn());
vi.mock("../../src/js/utils/magCharacterizationCompute", async (importOriginal) => {
    const original = await importOriginal<typeof import("../../src/js/utils/magCharacterizationCompute")>();
    return { ...original, characterizeTumble: vi.fn(original.characterizeTumble) };
});
vi.mock("../../src/composables/useMspCliSession", async (importOriginal) => {
    const original = await importOriginal<typeof import("../../src/composables/useMspCliSession")>();
    return { ...original, isMspCliSupported: vi.fn(original.isMspCliSupported), send: vi.fn(original.send) };
});
vi.mock("../../src/composables/useDialog", () => ({ useDialog: () => ({ open: dialogOpen, close: vi.fn() }) }));

function mountTab() {
    return shallowMount(SensorsTab, { global: { renderStubDefaultSlot: true, mocks: { $t: (key: string) => key } } });
}

type Wrapper = ReturnType<typeof mountTab>;

function clickButton(wrapper: Wrapper, label: string) {
    const button = wrapper.findAllComponents(UButton).find((b) => b.props("label") === label);
    if (!button) {
        throw new Error(`no ${label} button`);
    }
    button.vm.$emit("click", new MouseEvent("click"));
}

/** The registration of the named interval or timeout. */
function registered(spy: (...args: never[]) => unknown, name: string) {
    const call = vi.mocked(spy).mock.calls.find(([n]) => n === name) as unknown[] | undefined;
    if (!call) {
        throw new Error(`no ${name} registered`);
    }
    return call as [string, () => void, number, boolean?];
}

/** The callback the tab handed to a mocked request. */
function replyOf(request: ReturnType<typeof vi.fn>) {
    return request.mock.lastCall?.[0] as () => void;
}

/** Calibrating waits for an accepted board alignment; the FC in these tests applies 0/0/0. */
function acceptDefaultBoardAlignment() {
    useSensorCalibrationStore().confirmBoardAlignment(
        fcCalibrationKey(useFlightControllerStore().config.uid),
        { roll: 0, pitch: 0, yaw: 0 },
        null,
    );
}

describe("SensorsTab setup order", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        gates.length = 0;
        setActivePinia(createPinia());
        localStorage.clear();
        data.loadSensorsConfig.mockResolvedValue(undefined);
        data.loadGpsData.mockResolvedValue(undefined);
        const fcStore = useFlightControllerStore();
        fcStore.config.apiVersion = "1.48.0";
        fcStore.config.activeSensors = 0b101; // acc + mag
        fcStore.config.configurationProblems = 1; // PROBLEM_ACC_NEEDS_CALIBRATION
    });

    const box = (wrapper: Wrapper, title: string) =>
        wrapper.findAllComponents(UiBox).find((b) => b.props("title") === title)!;
    const calibrate = (wrapper: Wrapper) =>
        wrapper.findAllComponents(UButton).find((b) => b.props("label") === "sensorConfigCalibrate")!;

    it("locks and collapses the calibrations until the earlier steps are done", async () => {
        const wrapper = mountTab();
        await flushPromises();

        expect(calibrate(wrapper).props("disabled")).toBe(true);
        expect(wrapper.text()).toContain("sensorSetupAcceptBoardAlignmentFirst");
        expect(box(wrapper, "sensorConfigAccelerometer").props("open")).toBe(false);
        expect(box(wrapper, "sensorConfigMagnetometer").props("open")).toBe(false);

        clickButton(wrapper, "sensorSetupAcceptBoardAlignment");
        await flushPromises();

        // The accelerometer may calibrate now; the magnetometer waits for it.
        expect(calibrate(wrapper).props("disabled")).toBe(false);
        expect(box(wrapper, "sensorConfigAccelerometer").props("open")).toBe(true);
        expect(box(wrapper, "sensorConfigMagnetometer").props("open")).toBe(false);
        expect(wrapper.text()).toContain("sensorSetupCalibrateAccFirst");

        useFlightControllerStore().config.configurationProblems = 0;
        await flushPromises();
        expect(box(wrapper, "sensorConfigMagnetometer").props("open")).toBe(true);
        expect(wrapper.text()).not.toContain("sensorSetupCalibrateAccFirst");
    });

    it("opens the sections when the earlier steps were done before", async () => {
        acceptDefaultBoardAlignment();
        useFlightControllerStore().config.configurationProblems = 0;
        const wrapper = mountTab();
        await flushPromises();

        expect(box(wrapper, "sensorConfigAccelerometer").props("open")).toBe(true);
        expect(box(wrapper, "sensorConfigMagnetometer").props("open")).toBe(true);
    });

    it("starts over when a reset clears the accelerometer calibration", async () => {
        const fcStore = useFlightControllerStore();
        fcStore.config.configurationProblems = 0; // calibrated
        const wrapper = mountTab();
        await flushPromises();
        clickButton(wrapper, "sensorSetupAcceptBoardAlignment");
        await flushPromises();
        const board = () => wrapper.findComponent(SensorSetupSteps).props("steps")[0];
        expect(board()).toEqual({ id: "board", status: "done" });

        fcStore.config.configurationProblems = 1; // after a reset
        await flushPromises();

        expect(board()).toEqual({ id: "board", status: "default" });
        expect(wrapper.text()).toContain("sensorSetupAcceptBoardAlignmentFirst");
    });

    it("keeps an acceptance made before the first accelerometer calibration", async () => {
        const wrapper = mountTab(); // fresh board: uncalibrated
        await flushPromises();
        clickButton(wrapper, "sensorSetupAcceptBoardAlignment");
        await flushPromises();

        const board = () => wrapper.findComponent(SensorSetupSteps).props("steps")[0];
        expect(board()).toEqual({ id: "board", status: "done" });
        const calibrate = wrapper.findAllComponents(UButton).find((b) => b.props("label") === "sensorConfigCalibrate")!;
        expect(calibrate.props("disabled")).toBe(false);
    });

    it("keeps the accepted board alignment for the app session only", async () => {
        acceptDefaultBoardAlignment();
        const key = fcCalibrationKey(useFlightControllerStore().config.uid);
        expect(useSensorCalibrationStore().confirmedBoardAlignment(key)).toEqual({ roll: 0, pitch: 0, yaw: 0 });

        setActivePinia(createPinia()); // a new app session
        expect(useSensorCalibrationStore().confirmedBoardAlignment(key)).toBeNull();
        expect(localStorage).toHaveLength(0);
    });
});

describe("SensorsTab MSP wiring", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        gates.length = 0;
        setActivePinia(createPinia());
        localStorage.clear();
        data.loadSensorsConfig.mockResolvedValue(undefined);
        data.sendSensorsConfig.mockResolvedValue(undefined);
        data.loadGpsData.mockResolvedValue(undefined);
        saveToEeprom.mockResolvedValue(undefined);
        writeFeaturePort.mockResolvedValue(undefined);

        const fcStore = useFlightControllerStore();
        fcStore.config.apiVersion = "1.48.0";
        fcStore.config.activeSensors = 0b11; // acc + baro
        acceptDefaultBoardAlignment();
    });

    it("holds the rest of the load back until the config has loaded", async () => {
        let release!: () => void;
        data.loadSensorsConfig.mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    release = resolve;
                }),
        );
        mountTab();
        await flushPromises();
        expect(data.loadSensorsConfig).toHaveBeenCalledOnce();
        expect(timers.addInterval).not.toHaveBeenCalled();

        release();
        await flushPromises();
        expect(timers.addInterval).toHaveBeenCalled();
    });

    it("gates the config load and save on API 1.46 and 1.47, in that order", async () => {
        const fcStore = useFlightControllerStore();
        fcStore.config.apiVersion = "1.46.0";
        mountTab();
        await flushPromises();

        expect(gates).toHaveLength(1);
        expect(gates[0].map((gate) => Boolean(gate.value))).toEqual([true, false]);
    });

    it("looks for a GPS fix only once the GPS reply has landed", async () => {
        const fcStore = useFlightControllerStore();
        fcStore.config.activeSensors = 0b111; // acc + baro + mag, with no cached geo reference
        let reply!: () => void;
        data.loadGpsData.mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    reply = () => {
                        Object.assign(fcStore.gpsData, { fix: 1, latitude: 520000000, longitude: 50000000 });
                        resolve();
                    };
                }),
        );
        mountTab();
        await flushPromises();
        expect(data.loadGpsData).toHaveBeenCalledOnce();

        reply();
        await flushPromises();
        // the fix was used, so the tab never fell back to IP geolocation
        expect(ipCoordinates).not.toHaveBeenCalled();
    });

    it("polls the attitude every 33 ms, the altitude after each reply, and the quaternion on API 1.48", async () => {
        mountTab();
        await flushPromises();

        const [, tick, period, first] = registered(timers.addInterval, "sensors_attitude");
        expect([period, first]).toEqual([33, true]);

        tick();
        expect(data.requestAttitude).toHaveBeenCalledOnce();
        expect(data.requestAttitudeQuaternion).toHaveBeenCalledOnce();
        expect(data.requestAltitude).not.toHaveBeenCalled();

        replyOf(data.requestAttitude)();
        expect(data.requestAltitude).toHaveBeenCalledOnce();
    });

    it("calibrates the accelerometer, then re-reads the board info when the timeout fires", async () => {
        const wrapper = mountTab();
        await flushPromises();

        clickButton(wrapper, "sensorConfigCalibrate");
        expect(data.startAccCalibration).toHaveBeenCalledExactlyOnceWith(expect.any(Function));
        expect(timers.pauseInterval).toHaveBeenCalledWith("sensors_attitude");
        expect(data.loadBoardInfo).not.toHaveBeenCalled();

        const [, fire, timeout] = registered(timers.addTimeout, "acc_calib_reset");
        expect(timeout).toBe(2000);
        fire();
        expect(data.loadBoardInfo).toHaveBeenCalledExactlyOnceWith(expect.any(Function));
    });

    it("sends the config after writing it into the store, and waits for it before the port writes", async () => {
        const fcStore = useFlightControllerStore();
        const wrapper = mountTab();
        await flushPromises();
        let release!: () => void;
        let alignmentAtSend: unknown;
        data.sendSensorsConfig.mockImplementation(() => {
            alignmentAtSend = { ...fcStore.boardAlignment };
            return new Promise<void>((resolve) => {
                release = resolve;
            });
        });
        fcStore.boardAlignment.roll = 99; // overwritten from the tab's copy before the send

        clickButton(wrapper, "saveAndReboot");
        await flushPromises();
        expect(data.sendSensorsConfig).toHaveBeenCalledOnce();
        expect(alignmentAtSend).toMatchObject({ roll: 0 });
        expect(writeFeaturePort).not.toHaveBeenCalled();

        release();
        await flushPromises();
        expect(writeFeaturePort).toHaveBeenCalled();
        expect(saveToEeprom).toHaveBeenCalledOnce();
        expect(reboot).toHaveBeenCalledOnce();
    });
});

describe("SensorsTab board alignment wizard", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        setActivePinia(createPinia());
        localStorage.clear();
        data.loadSensorsConfig.mockResolvedValue(undefined);
        data.loadGpsData.mockResolvedValue(undefined);

        const fcStore = useFlightControllerStore();
        fcStore.config.apiVersion = "1.48.0";
        fcStore.config.activeSensors = 0b11;
        Object.assign(fcStore.boardAlignment, { roll: 0, pitch: 0, yaw: 90 });
    });

    it("starts from the alignment re-read from the FC, not from unsaved edits or a failed save's attempt", async () => {
        const fcStore = useFlightControllerStore();
        const wrapper = mountTab();
        await flushPromises();

        const angles = wrapper.findAllComponents(AlignmentAngles)[0];
        angles.vm.$emit("update:roll", 45);
        angles.vm.$emit("update:pitch", 180);
        angles.vm.$emit("update:yaw", 270);
        await flushPromises();

        // a save that failed after writing the store leaves the attempted values there
        Object.assign(fcStore.boardAlignment, { roll: 45, pitch: 180, yaw: 270 });
        data.loadBoardAlignment.mockImplementation(async () => {
            Object.assign(fcStore.boardAlignment, { roll: 0, pitch: 0, yaw: 90 });
        });

        clickButton(wrapper, "boardAlignmentWizard-Launch");
        await flushPromises();

        expect(data.loadBoardAlignment).toHaveBeenCalledOnce();
        expect(dialogOpen).toHaveBeenCalledOnce();
        expect(dialogOpen.mock.calls[0][1]).toEqual({
            currentAlignment: { roll: 0, pitch: 0, yaw: 90 },
            pendingAlignment: { roll: 45, pitch: 180, yaw: 270 },
            accCalibration: null,
        });
    });

    it("passes the FC's accelerometer calibration so the wizard can undo it", async () => {
        vi.mocked(isMspCliSupported).mockReturnValue(true);
        vi.mocked(cliSend).mockResolvedValue(["acc_calibration = 12,-34,-4096,1"]);
        const wrapper = mountTab();
        await flushPromises();

        clickButton(wrapper, "boardAlignmentWizard-Launch");
        await flushPromises();

        expect(cliSend).toHaveBeenCalledWith("get acc_calibration");
        expect(dialogOpen.mock.calls[0][1]).toMatchObject({ accCalibration: [12, -34, -4096] });
    });

    it("accepts the saved board alignment, which lets the later steps turn done", async () => {
        const wrapper = mountTab();
        await flushPromises();
        const steps = () => wrapper.findComponent(SensorSetupSteps).props("steps") as { id: string; status: string }[];
        expect(steps()[0]).toEqual({ id: "board", status: "set" });

        clickButton(wrapper, "sensorSetupAcceptBoardAlignment");
        await flushPromises();

        // Accepting commits the step to the FC first.
        expect(saveToEeprom).toHaveBeenCalledOnce();
        expect(steps()[0]).toEqual({ id: "board", status: "done" });
        const accept = wrapper
            .findAllComponents(UButton)
            .find((b) => b.props("label") === "sensorSetupAcceptBoardAlignment");
        expect(accept).toBeUndefined();
    });

    it("does not accept when the save fails", async () => {
        saveToEeprom.mockRejectedValue(new Error("timeout"));
        vi.spyOn(console, "error").mockImplementation(() => {});
        const wrapper = mountTab();
        await flushPromises();

        clickButton(wrapper, "sensorSetupAcceptBoardAlignment");
        await flushPromises();

        expect(wrapper.findComponent(SensorSetupSteps).props("steps")[0]).toEqual({ id: "board", status: "set" });
    });

    it("offers no accept for an unsaved board alignment", async () => {
        const wrapper = mountTab();
        await flushPromises();
        wrapper.findAllComponents(AlignmentAngles)[0].vm.$emit("update:roll", 45);
        await flushPromises();

        const accept = wrapper
            .findAllComponents(UButton)
            .find((b) => b.props("label") === "sensorSetupAcceptBoardAlignment");
        expect(accept).toBeUndefined();
    });

    it("launches the wizard on an uncalibrated accelerometer", async () => {
        useFlightControllerStore().config.configurationProblems = 1; // PROBLEM_ACC_NEEDS_CALIBRATION
        const wrapper = mountTab();
        await flushPromises();

        const launch = wrapper
            .findAllComponents(UButton)
            .find((b) => b.props("label") === "boardAlignmentWizard-Launch");
        expect(launch?.props("disabled")).toBe(false);
    });

    it("does not launch the wizard when the alignment cannot be read from the FC", async () => {
        const wrapper = mountTab();
        await flushPromises();
        data.loadBoardAlignment.mockRejectedValue(new Error("timeout"));
        vi.spyOn(console, "error").mockImplementation(() => {});

        clickButton(wrapper, "boardAlignmentWizard-Launch");
        await flushPromises();

        expect(dialogOpen).not.toHaveBeenCalled();
        expect(gui_log).toHaveBeenCalledWith("boardAlignmentWizard-AlignmentReadFailed");
    });

    it("does not save while the alignment is being read", async () => {
        const wrapper = mountTab();
        await flushPromises();
        let release!: () => void;
        data.loadBoardAlignment.mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    release = resolve;
                }),
        );
        data.sendSensorsConfig.mockResolvedValue(undefined);
        saveToEeprom.mockResolvedValue(undefined);
        writeFeaturePort.mockResolvedValue(undefined);

        clickButton(wrapper, "boardAlignmentWizard-Launch");
        clickButton(wrapper, "saveAndReboot");
        await flushPromises();
        expect(data.sendSensorsConfig).not.toHaveBeenCalled();

        release();
        await flushPromises();
        expect(data.sendSensorsConfig).not.toHaveBeenCalled();
    });

    it("does not read the alignment while a save is in progress", async () => {
        const wrapper = mountTab();
        await flushPromises();
        let release!: () => void;
        data.sendSensorsConfig.mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    release = resolve;
                }),
        );
        data.loadBoardAlignment.mockResolvedValue(undefined);
        saveToEeprom.mockResolvedValue(undefined);
        writeFeaturePort.mockResolvedValue(undefined);

        clickButton(wrapper, "saveAndReboot");
        await flushPromises();
        expect(data.sendSensorsConfig).toHaveBeenCalledOnce();

        clickButton(wrapper, "boardAlignmentWizard-Launch");
        await flushPromises();
        expect(data.loadBoardAlignment).not.toHaveBeenCalled();
        expect(dialogOpen).not.toHaveBeenCalled();

        release();
        await flushPromises();
    });

    it("does not launch the wizard during a full magnetometer Apply", async () => {
        const wrapper = mountTab();
        await flushPromises();
        const vm = wrapper.vm as unknown as { isSavingCal: boolean };
        vm.isSavingCal = true;

        clickButton(wrapper, "boardAlignmentWizard-Launch");
        await flushPromises();

        expect(data.loadBoardAlignment).not.toHaveBeenCalled();
        expect(dialogOpen).not.toHaveBeenCalled();
    });

    it("does not start a full magnetometer Apply while the alignment is being read", async () => {
        const wrapper = mountTab();
        await flushPromises();
        const vm = wrapper.vm as unknown as {
            fullCalResult: unknown;
            cal: { writeCalValues: unknown };
            applyFullCal: () => Promise<void>;
        };
        vm.fullCalResult = { preset: 1, offsets: { x: 1, y: 2, z: 3 } };
        vm.cal.writeCalValues = vi.fn().mockResolvedValue({ ok: true });
        data.loadBoardAlignment.mockReturnValue(new Promise<void>(() => {}));

        clickButton(wrapper, "boardAlignmentWizard-Launch");
        await vm.applyFullCal();

        expect(vm.cal.writeCalValues).not.toHaveBeenCalled();
        expect(gui_log).not.toHaveBeenCalledWith("magCalibrationFullApplied");
    });

    it("solves the full calibration for the board alignment the FC applies, not a failed save's attempt", async () => {
        const wrapper = mountTab();
        await flushPromises();
        const vm = wrapper.vm as unknown as {
            fullCalResult: { capturedUnder: { boardAlignment: unknown } } | null;
            cal: { samples: unknown[] };
            acceptFullCal: (geoRef: unknown) => Promise<void>;
        };
        // The FC applies yaw 90 (loaded above). A save that sent yaw 180 and then failed makes
        // the FC report yaw 180, which the wizard's re-read puts in the store.
        data.loadBoardAlignment.mockImplementation(async () => {
            Object.assign(useFlightControllerStore().boardAlignment, { roll: 0, pitch: 0, yaw: 180 });
        });
        clickButton(wrapper, "boardAlignmentWizard-Launch");
        await flushPromises();
        expect(data.loadBoardAlignment).toHaveBeenCalledOnce();
        vm.cal.samples = Array.from({ length: 40 }, () => ({ x: 0, y: 0, z: 0 }));
        vi.mocked(characterizeTumble).mockReturnValue({ ok: true } as ReturnType<typeof characterizeTumble>);

        await vm.acceptFullCal({ inclination: 60, declination: 0 });

        expect(vm.fullCalResult?.capturedUnder.boardAlignment).toEqual({ roll: 0, pitch: 0, yaw: 90 });
    });

    it("reports a failure instead of success when the full Apply's save is refused", async () => {
        const wrapper = mountTab();
        await flushPromises();
        const vm = wrapper.vm as unknown as {
            fullCalResult: unknown;
            launchingWizard: boolean;
            cal: { writeCalValues: unknown };
            applyFullCal: () => Promise<void>;
        };
        vm.fullCalResult = {
            preset: 1,
            offsets: { x: 1, y: 2, z: 3 },
            capturedUnder: { boardAlignment: { roll: 0, pitch: 0, yaw: 90 } },
        };
        // a wizard launch that lands while the offset write is pending makes saveConfig() refuse
        vm.cal.writeCalValues = vi.fn(async () => {
            vm.launchingWizard = true;
            return { ok: true };
        });

        await vm.applyFullCal();

        expect(gui_log).toHaveBeenCalledWith("magCalibrationSaveError");
        expect(gui_log).not.toHaveBeenCalledWith("magCalibrationFullApplied");
    });

    it("ignores a second click while the alignment is being read", async () => {
        const wrapper = mountTab();
        await flushPromises();
        let release!: () => void;
        data.loadBoardAlignment.mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    release = resolve;
                }),
        );

        clickButton(wrapper, "boardAlignmentWizard-Launch");
        clickButton(wrapper, "boardAlignmentWizard-Launch");
        release();
        await flushPromises();

        expect(data.loadBoardAlignment).toHaveBeenCalledOnce();
        expect(dialogOpen).toHaveBeenCalledOnce();
    });
});

describe("SensorsTab legacy magnetometer calibration", () => {
    const CALIBRATING = 1 << 12; // ARMING_DISABLE_BIT_CALIBRATING

    beforeEach(() => {
        vi.resetAllMocks();
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
        gates.length = 0;
        setActivePinia(createPinia());
        localStorage.clear();
        data.loadSensorsConfig.mockResolvedValue(undefined);
        data.loadGpsData.mockResolvedValue(undefined);

        const fcStore = useFlightControllerStore();
        fcStore.config.apiVersion = "1.46.0"; // no guided calibration: plain Calibrate button
        fcStore.config.activeSensors = 0b100; // mag only
        acceptDefaultBoardAlignment();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    function calButton(wrapper: Wrapper) {
        const buttons = wrapper
            .findAllComponents(UButton)
            .filter(
                (b) =>
                    String(b.props("label")).startsWith("magCalibrationLegacy") ||
                    b.props("label") === "sensorConfigCalibrate",
            );
        expect(buttons).toHaveLength(1);
        return buttons[0];
    }

    /** Answer the latest MSP_STATUS_EX poll with the given arming-disable flags. */
    function replyStatus(flags: number) {
        const polls = vi.mocked(MSP.send_message).mock.calls.filter((args) => args[0] === MSPCodes.MSP_STATUS_EX);
        const call = polls[polls.length - 1];
        if (!call) {
            throw new Error("no MSP_STATUS_EX poll");
        }
        useFlightControllerStore().config.armingDisableFlags = flags;
        (call[3] as () => void)();
    }

    /** The status region must exist before any message appears, or screen readers miss the first one. */
    function statusRegion(wrapper: Wrapper) {
        const region = wrapper.find(".legacy-mag-cal-status");
        expect(region.exists()).toBe(true);
        expect(region.attributes("aria-live")).toBe("polite");
        return region;
    }

    it("shows the firmware countdown on the button and logs start and finish", async () => {
        const wrapper = mountTab();
        await flushPromises();
        expect(statusRegion(wrapper).text()).toBe("");

        calButton(wrapper).vm.$emit("click", new MouseEvent("click"));
        await flushPromises();
        expect(MSP.send_message).toHaveBeenCalledWith(MSPCodes.MSP_MAG_CALIBRATION, false, false);
        expect(gui_log).toHaveBeenCalledWith("initialSetupMagCalibStarted");
        expect(calButton(wrapper).props()).toMatchObject({
            label: "magCalibrationLegacyStarting",
            loading: true,
        });

        // Firmware raises the calibrating flag: the 30 s countdown starts.
        vi.advanceTimersByTime(1000);
        replyStatus(CALIBRATING);
        await flushPromises();
        expect(calButton(wrapper).props()).toMatchObject({
            label: 'magCalibrationLegacyCountdown:{"seconds":30}',
            loading: true,
        });
        vi.advanceTimersByTime(1000);
        await flushPromises();
        expect(calButton(wrapper).props("label")).toBe('magCalibrationLegacyCountdown:{"seconds":29}');
        expect(statusRegion(wrapper).text()).toContain("magCalibrationCollecting");

        // Firmware clears the flag: calibration is done and the button is usable again.
        vi.advanceTimersByTime(1000);
        replyStatus(0);
        await flushPromises();
        expect(gui_log).toHaveBeenCalledWith("initialSetupMagCalibEnded");
        expect(calButton(wrapper).props()).toMatchObject({ label: "sensorConfigCalibrate", loading: false });
        expect(statusRegion(wrapper).text()).toContain("magCalibrationUnguidedDone");
    });
    it("does not log a start or spin when the calibration command is not sent", async () => {
        vi.mocked(MSP.send_message).mockReturnValue(false);
        const wrapper = mountTab();
        await flushPromises();

        calButton(wrapper).vm.$emit("click", new MouseEvent("click"));
        await flushPromises();
        expect(gui_log).not.toHaveBeenCalledWith("initialSetupMagCalibStarted");
        expect(calButton(wrapper).props()).toMatchObject({ label: "sensorConfigCalibrate", loading: false });
        const alert = statusRegion(wrapper).find('[role="alert"]');
        expect(alert.exists()).toBe(true);
        expect(alert.text()).toContain("magCalibrationNotSent");
    });
});
