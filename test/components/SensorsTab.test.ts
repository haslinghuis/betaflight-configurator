import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, shallowMount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { ref } from "vue";
import UButton from "@nuxt/ui/components/Button.vue";
import SensorsTab from "../../src/components/tabs/SensorsTab.vue";
import AlignmentAngles from "../../src/components/elements/AlignmentAngles.vue";
import * as timers from "../../src/js/timers";
import { useFlightControllerStore } from "../../src/stores/fc";
import { useConnectionStore } from "../../src/stores/connection";
import { ipCoordinates } from "../../src/js/utils/ipGeolocation";
import MSP from "../../src/js/msp";
import MSPCodes from "../../src/js/msp/MSPCodes";
import { gui_log } from "../../src/js/gui_log";
import { boardMatrixOf } from "../../src/js/utils/boardAlignment";

const data = vi.hoisted(() => ({
    loadSensorsConfig: vi.fn(),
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
const revertFeaturePort = vi.hoisted(() => vi.fn());
const revertDronecan = vi.hoisted(() => vi.fn());
const saveToEeprom = vi.hoisted(() => vi.fn());
const reboot = vi.hoisted(() => vi.fn());
const cliSend = vi.hoisted(() => vi.fn());
const confirmPortConflicts = vi.hoisted(() => vi.fn());
const characterizeTumble = vi.hoisted(() => vi.fn());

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
        revert: revertFeaturePort,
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
        revert: revertDronecan,
    }),
}));
vi.mock("../../src/composables/useReboot", () => ({ useReboot: () => ({ saveToEeprom, reboot }) }));
vi.mock("../../src/composables/useMspCliSession", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/composables/useMspCliSession")>()),
    send: cliSend,
    isMspCliSupported: () => true,
}));
vi.mock("../../src/composables/ports/usePortConflicts", () => ({
    usePortConflicts: () => ({ confirmPortConflicts, collectConflicts: () => [] }),
}));
vi.mock("../../src/js/tab_adapters", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/js/tab_adapters")>()),
    tabSwitchCleanup: (callback: () => void) => callback(),
}));
vi.mock("../../src/js/utils/magCharacterizationCompute", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/js/utils/magCharacterizationCompute")>()),
    characterizeTumble,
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

describe("SensorsTab MSP wiring", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        gates.length = 0;
        setActivePinia(createPinia());
        useConnectionStore().connectedTo = "/dev/ttyACM0";
        localStorage.clear();
        data.loadSensorsConfig.mockResolvedValue(undefined);
        data.sendSensorsConfig.mockResolvedValue(undefined);
        data.loadGpsData.mockResolvedValue(undefined);
        saveToEeprom.mockResolvedValue(undefined);
        writeFeaturePort.mockResolvedValue(undefined);
        confirmPortConflicts.mockResolvedValue(true);

        const fcStore = useFlightControllerStore();
        fcStore.config.apiVersion = "1.48.0";
        fcStore.config.activeSensors = 0b11; // acc + baro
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

    it("restores the store and the FC's settings when the save fails", async () => {
        const fcStore = useFlightControllerStore();
        const wrapper = mountTab();
        await flushPromises();
        const sentYaw: number[] = [];
        data.sendSensorsConfig.mockImplementation(async () => {
            sentYaw.push(fcStore.boardAlignment.yaw);
        });
        const boardAngles = wrapper
            .findAllComponents(AlignmentAngles)
            .find((c) => c.props("labelPrefix") === "configurationBoardAlignment");
        boardAngles!.vm.$emit("update:yaw", 90);
        writeFeaturePort.mockRejectedValue(new Error("port refused"));

        clickButton(wrapper, "saveAndReboot");
        await flushPromises();

        // the edit went out, then the booted value went back
        expect(sentYaw).toEqual([90, 0]);
        expect(saveToEeprom).not.toHaveBeenCalled();
        expect(reboot).not.toHaveBeenCalled();
        expect(fcStore.boardAlignment).toMatchObject({ roll: 0, pitch: 0, yaw: 0 });
        expect(fcStore.alignmentNeedsReboot).toBe(false);
    });
});

describe("SensorsTab legacy magnetometer calibration", () => {
    const CALIBRATING = 1 << 12; // ARMING_DISABLE_BIT_CALIBRATING

    beforeEach(() => {
        vi.resetAllMocks();
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
        gates.length = 0;
        setActivePinia(createPinia());
        useConnectionStore().connectedTo = "/dev/ttyACM0";
        localStorage.clear();
        data.loadSensorsConfig.mockResolvedValue(undefined);
        data.loadGpsData.mockResolvedValue(undefined);

        const fcStore = useFlightControllerStore();
        fcStore.config.apiVersion = "1.46.0"; // no guided calibration: plain Calibrate button
        fcStore.config.activeSensors = 0b100; // mag only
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

describe("SensorsTab full mag calibration Apply", () => {
    // What acceptFullCal() leaves behind: a CW180FLIP proposal solved under board yaw 90.
    const RESULT = {
        ok: true,
        preset: 7,
        label: "CW 180° flip",
        euler_zyx_deg: { roll: 180, pitch: 0, yaw: 0 },
        offsets: { x: 10, y: -20, z: 30 },
        ellipsoid: null,
        quality: { cost: 0, meanResidualDeg: 1, sampleCount: 400, frobNorm: 0 },
        capturedUnder: { alignment: 1, customAngles: null, boardAlignment: { roll: 0, pitch: 0, yaw: 90 } },
    };

    interface ApplyVm {
        fullCalResult: typeof RESULT | null;
        applyFullCal: () => Promise<void>;
    }

    let order: string[];

    beforeEach(() => {
        vi.resetAllMocks();
        gates.length = 0;
        setActivePinia(createPinia());
        useConnectionStore().connectedTo = "/dev/ttyACM0";
        localStorage.clear();
        order = [];
        data.loadSensorsConfig.mockResolvedValue(undefined);
        data.loadGpsData.mockResolvedValue(undefined);
        data.sendSensorsConfig.mockImplementation(async () => {
            order.push("send");
        });
        writeFeaturePort.mockResolvedValue(undefined);
        cliSend.mockImplementation(async (command: string) => {
            if (command.startsWith("set ")) {
                order.push(command);
                return [];
            }
            return ["mag_calibration = 1,2,3"]; // the offsets on the FC when the tab loads
        });
        saveToEeprom.mockImplementation(async () => {
            order.push("eeprom");
        });
        confirmPortConflicts.mockResolvedValue(true);

        const fcStore = useFlightControllerStore();
        fcStore.config.apiVersion = "1.47.0";
        fcStore.config.activeSensors = 0b111; // acc + baro + mag
        fcStore.boardAlignment.yaw = 90;
        fcStore.sensorAlignment.align_mag = 1;
    });

    async function mountWithResult() {
        const wrapper = mountTab();
        await flushPromises();
        const vm = wrapper.vm as unknown as ApplyVm;
        vm.fullCalResult = structuredClone(RESULT);
        return { wrapper, vm };
    }

    it("writes the offsets first inside the save, then the config and the persist", async () => {
        const { vm } = await mountWithResult();
        await vm.applyFullCal();
        await flushPromises();

        expect(order).toEqual(["set mag_calibration = 10,-20,30", "send", "eeprom"]);
        expect(useFlightControllerStore().sensorAlignment.align_mag).toBe(7);
        expect(reboot).toHaveBeenCalledOnce();
        expect(gui_log).toHaveBeenCalledWith("magCalibrationFullApplied");
    });

    it("writes nothing when the port-conflict prompt is cancelled, and restores the mag alignment form", async () => {
        confirmPortConflicts.mockResolvedValue(false);
        const { vm } = await mountWithResult();
        await vm.applyFullCal();
        await flushPromises();

        expect(order).toEqual([]);
        expect(gui_log).not.toHaveBeenCalledWith("magCalibrationFullApplied");
        // The proposed alignment is not left behind for a later Save to persist without offsets.
        expect((vm as unknown as { sensorAlignment: { align_mag: number } }).sensorAlignment.align_mag).toBe(1);
    });

    it("fails the save without persisting when the offset write fails", async () => {
        const { vm } = await mountWithResult();
        cliSend.mockImplementation(async (command: string) => {
            order.push(command);
            throw new Error("cli timeout");
        });
        await vm.applyFullCal();
        await flushPromises();

        // the write may still have reached the FC, so the old offsets are written back too
        expect(order).toEqual(["set mag_calibration = 10,-20,30", "send", "set mag_calibration = 1,2,3"]);
        // nothing else was written: the ports are untouched
        expect(writeFeaturePort).not.toHaveBeenCalled();
        expect(saveToEeprom).not.toHaveBeenCalled();
        expect(reboot).not.toHaveBeenCalled();
        const fcStore = useFlightControllerStore();
        expect(fcStore.sensorAlignment.align_mag).toBe(1);
        expect(fcStore.boardAlignment.yaw).toBe(90);
        const logs = vi.mocked(gui_log).mock.calls.map(([message]) => message);
        expect(logs.filter((message) => message === "magCalibrationSaveError")).toHaveLength(1);
        expect(logs).not.toContain("magCalibrationFullApplied");
        // the CLI is down, so the old offsets could not go back either
        expect(logs).toContain("magCalibrationFullNotUndone");
    });

    it("puts the FC's RAM back when the persist fails after writing the offsets", async () => {
        saveToEeprom.mockRejectedValue(new Error("eeprom timeout"));
        const fcStore = useFlightControllerStore();
        const sentAlignMag: number[] = [];
        data.sendSensorsConfig.mockImplementation(async () => {
            order.push("send");
            sentAlignMag.push(fcStore.sensorAlignment.align_mag);
        });
        const { vm } = await mountWithResult();
        await vm.applyFullCal();
        await flushPromises();

        // the proposed config and offsets went out, then the saved config and offsets went back
        expect(order).toEqual(["set mag_calibration = 10,-20,30", "send", "send", "set mag_calibration = 1,2,3"]);
        expect(sentAlignMag).toEqual([7, 1]);
        expect(reboot).not.toHaveBeenCalled();
        expect(gui_log).not.toHaveBeenCalledWith("magCalibrationFullNotUndone");
    });

    it("puts the config and the offsets back when a port write fails", async () => {
        writeFeaturePort.mockRejectedValue(new Error("port refused"));
        const { vm } = await mountWithResult();
        await vm.applyFullCal();
        await flushPromises();

        expect(order).toEqual(["set mag_calibration = 10,-20,30", "send", "send", "set mag_calibration = 1,2,3"]);
        expect(gui_log).not.toHaveBeenCalledWith("magCalibrationFullNotUndone");
    });

    it("puts the port and DroneCAN settings back when the save fails after them", async () => {
        saveToEeprom.mockRejectedValue(new Error("eeprom timeout"));
        const { vm } = await mountWithResult();
        await vm.applyFullCal();
        await flushPromises();

        // rangefinder and optical flow share the port mock
        expect(revertFeaturePort).toHaveBeenCalledTimes(2);
        expect(revertDronecan).toHaveBeenCalledOnce();
        expect(gui_log).not.toHaveBeenCalledWith("sensorsSaveNotUndone");
    });

    it("tells the user to reboot when a port setting cannot be put back", async () => {
        saveToEeprom.mockRejectedValue(new Error("eeprom timeout"));
        revertDronecan.mockRejectedValue(new Error("refused"));
        const { vm } = await mountWithResult();
        await vm.applyFullCal();
        await flushPromises();

        // one refusal does not keep the others
        expect(revertFeaturePort).toHaveBeenCalledTimes(2);
        expect(gui_log).toHaveBeenCalledWith("sensorsSaveNotUndone");
    });

    it("puts nothing back when the connection closes during the save", async () => {
        const fcStore = useFlightControllerStore();
        saveToEeprom.mockImplementation(async () => {
            // what the disconnect teardown does before the save sees its request cancelled
            useConnectionStore().connectedTo = false;
            fcStore.resetState();
            throw new Error("MSP cancelled");
        });
        const { vm } = await mountWithResult();
        await vm.applyFullCal();
        await flushPromises();

        expect(order).toEqual(["set mag_calibration = 10,-20,30", "send"]);
        // the store stays as the reset left it, for the next connection to read
        expect(fcStore.boardAlignment.yaw).toBe(0);
        expect(fcStore.sensorAlignment.align_mag).toBe(0);
        expect(fcStore.alignmentNeedsReboot).toBe(false);
        expect(gui_log).not.toHaveBeenCalledWith("sensorsAlignmentNeedsReboot");
        expect(gui_log).not.toHaveBeenCalledWith("magCalibrationFullNotUndone");
        expect(revertFeaturePort).not.toHaveBeenCalled();
        expect(revertDronecan).not.toHaveBeenCalled();
    });

    it("blocks calibration and the wizard until a reboot when the settings cannot be put back", async () => {
        saveToEeprom.mockRejectedValue(new Error("eeprom timeout"));
        const { vm } = await mountWithResult();
        data.sendSensorsConfig
            .mockImplementationOnce(async () => {
                order.push("send");
            })
            .mockRejectedValueOnce(new Error("link lost"));
        await vm.applyFullCal();
        await flushPromises();

        const fcStore = useFlightControllerStore();
        expect(fcStore.alignmentNeedsReboot).toBe(true);
        expect(gui_log).toHaveBeenCalledWith("sensorsAlignmentNeedsReboot");

        vi.mocked(gui_log).mockClear();
        const blocked = vm as unknown as { startFullCal: () => Promise<void>; openBoardAlignmentWizard: () => void };
        await blocked.startFullCal();
        blocked.openBoardAlignmentWizard();
        expect(vi.mocked(gui_log).mock.calls).toEqual([
            ["sensorsAlignmentNeedsReboot"],
            ["sensorsAlignmentNeedsReboot"],
        ]);

        // a reconnect, which follows every reboot, clears it
        fcStore.resetState();
        expect(fcStore.alignmentNeedsReboot).toBe(false);
    });

    it("blocks calibration and the wizard while the FC reports that it waits for a reboot", async () => {
        const { vm } = await mountWithResult();
        const fcStore = useFlightControllerStore();
        fcStore.config.configStateFlag = 1;
        vi.mocked(gui_log).mockClear();

        const blocked = vm as unknown as {
            startFullCal: () => Promise<void>;
            openBoardAlignmentWizard: () => void;
            calIsFull: boolean;
        };
        await blocked.startFullCal();
        blocked.openBoardAlignmentWizard();

        expect(blocked.calIsFull).toBe(false);
        expect(vi.mocked(gui_log).mock.calls).toEqual([["sensorsRebootRequired"], ["sensorsRebootRequired"]]);
    });

    it("does not start a save while a failed one is being taken back", async () => {
        saveToEeprom.mockRejectedValue(new Error("eeprom timeout"));
        const { wrapper, vm } = await mountWithResult();
        let resend!: () => void;
        data.sendSensorsConfig
            .mockImplementationOnce(async () => {
                order.push("send");
            })
            .mockImplementationOnce(
                () =>
                    new Promise<void>((resolve) => {
                        order.push("resend");
                        resend = resolve;
                    }),
            );
        const applying = vm.applyFullCal();
        await flushPromises();
        expect(order).toContain("resend");

        // e.g. "Save changes" in the unsaved-changes prompt
        clickButton(wrapper, "saveAndReboot");
        await flushPromises();
        expect(data.sendSensorsConfig).toHaveBeenCalledTimes(2);

        resend();
        await applying;
    });

    it("solves under the alignment recorded when collection started, not a save's", async () => {
        const fcStore = useFlightControllerStore();
        const { wrapper } = await mountWithResult();
        const vm = wrapper.vm as unknown as {
            startFullCal: () => Promise<void>;
            acceptFullCal: (geoRef: {
                declination: number;
                inclination: number;
                fieldStrength: number;
            }) => Promise<void>;
            cal: { samples: unknown[] };
            fullCalResult: typeof RESULT | null;
        };
        await vm.startFullCal();
        await flushPromises();

        // a save puts the form into the store before it reaches the FC
        fcStore.boardAlignment.yaw = 0;
        fcStore.sensorAlignment.align_mag = 5;
        const save = wrapper.findAllComponents(UButton).find((b) => b.props("label") === "saveAndReboot");
        expect(save?.props("disabled")).toBe(true);

        vm.cal.samples = Array.from({ length: 40 }, (_, i) => ({
            x: i,
            y: 0,
            z: 0,
            roll: 0,
            pitch: 0,
            heading: 0,
            timestamp: i,
        }));
        characterizeTumble.mockReturnValue({ ...RESULT, capturedUnder: undefined });
        await vm.acceptFullCal({ declination: 0, inclination: 60, fieldStrength: 50 });

        expect(characterizeTumble).toHaveBeenCalledOnce();
        expect(characterizeTumble.mock.calls[0][0].boardMatrix).toEqual(boardMatrixOf({ roll: 0, pitch: 0, yaw: 90 }));
        expect(vm.fullCalResult?.capturedUnder).toEqual(RESULT.capturedUnder);
    });

    it("does not start the full calibration while a save runs", async () => {
        let persist!: () => void;
        saveToEeprom.mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    persist = resolve;
                }),
        );
        const { wrapper } = await mountWithResult();
        const vm = wrapper.vm as unknown as { startFullCal: () => Promise<void>; calIsFull: boolean };
        clickButton(wrapper, "saveAndReboot");
        await flushPromises();

        await vm.startFullCal();
        expect(vm.calIsFull).toBe(false);

        persist();
        await flushPromises();
    });

    it("locks the board alignment while Apply runs", async () => {
        let persist!: () => void;
        saveToEeprom.mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    persist = resolve;
                }),
        );
        const { wrapper, vm } = await mountWithResult();
        const boardAngles = () =>
            wrapper
                .findAllComponents(AlignmentAngles)
                .find((c) => c.props("labelPrefix") === "configurationBoardAlignment")!;
        expect(boardAngles().props("disabled")).toBe(false);

        const applying = vm.applyFullCal();
        await flushPromises();
        expect(boardAngles().props("disabled")).toBe(true);

        persist();
        await applying;
        await flushPromises();
        expect(boardAngles().props("disabled")).toBe(false);
    });

    it("refuses when the board alignment differs from the one the result was solved under", async () => {
        const { wrapper, vm } = await mountWithResult();
        const boardAngles = wrapper
            .findAllComponents(AlignmentAngles)
            .find((c) => c.props("labelPrefix") === "configurationBoardAlignment");
        boardAngles!.vm.$emit("update:yaw", 0);
        await vm.applyFullCal();
        await flushPromises();

        expect(order).toEqual([]);
        expect(gui_log).toHaveBeenCalledWith('magCalibrationFullBoardAlignmentChanged:{"roll":0,"pitch":0,"yaw":90}');
    });
});
