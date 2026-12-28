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
import { ref, type DefineComponent } from "vue";
import UButton from "@nuxt/ui/components/Button.vue";
import USelect from "@nuxt/ui/components/Select.vue";
import SensorsTab from "../../src/components/tabs/SensorsTab.vue";
import AlignmentAngles from "../../src/components/elements/AlignmentAngles.vue";
import SettingRow from "../../src/components/elements/SettingRow.vue";
import * as timers from "../../src/js/timers";
import { useFlightControllerStore } from "../../src/stores/fc";
import { sensorTypes } from "../../src/js/sensor_types";
import { ipCoordinates } from "../../src/js/utils/ipGeolocation";
import MSP from "../../src/js/msp";
import MSPCodes from "../../src/js/msp/MSPCodes";
import { gui_log } from "../../src/js/gui_log";
import { isMspCliSupported, send as cliSend } from "../../src/composables/useMspCliSession";
import { characterizeTumble } from "../../src/js/utils/magCharacterizationCompute";
import { boardMatrixOf } from "../../src/js/utils/boardAlignment";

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
const portConflict = vi.hoisted(() => ({ current: null as { port: string; heldBy: string[] } | null }));
const portsUsable = vi.hoisted(() => ({ current: false }));
vi.mock("../../src/composables/ports/useFeaturePort", () => ({
    useFeaturePort: () => ({
        available: ref(portsUsable.current),
        writable: ref(portsUsable.current),
        options: ref([]),
        selectedIdentifier: ref(null),
        conflict: ref(portConflict.current),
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
// saveAndReboot stands in for the composable: the save, then the reboot.
vi.mock("../../src/composables/useReboot", () => ({
    useReboot: () => ({
        saveAndReboot: async () => {
            await saveToEeprom();
            reboot();
        },
    }),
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
const dialogClose = vi.hoisted(() => vi.fn());
const showYesNo = vi.hoisted(() => vi.fn());
vi.mock("../../src/js/utils/magCharacterizationCompute", async (importOriginal) => {
    const original = await importOriginal<typeof import("../../src/js/utils/magCharacterizationCompute")>();
    return { ...original, characterizeTumble: vi.fn(original.characterizeTumble) };
});
vi.mock("../../src/composables/useMspCliSession", async (importOriginal) => {
    const original = await importOriginal<typeof import("../../src/composables/useMspCliSession")>();
    return { ...original, isMspCliSupported: vi.fn(original.isMspCliSupported), send: vi.fn(original.send) };
});
vi.mock("../../src/composables/useDialog", () => ({
    useDialog: () => ({ open: dialogOpen, close: dialogClose, showYesNo }),
}));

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

/** The tab with a full calibration result solved under board yaw 90, ready for Apply. */
async function mountWithFullCalResult() {
    const wrapper = mountTab();
    await flushPromises();
    const vm = wrapper.vm as unknown as {
        fullCalResult: unknown;
        launchingWizard: boolean;
        sensorAlignment: { align_mag: number };
        cal: { writeCalValues: unknown };
        applyFullCal: () => Promise<void>;
    };
    vm.fullCalResult = {
        preset: 1,
        offsets: { x: 1, y: 2, z: 3 },
        capturedUnder: { boardAlignment: { roll: 0, pitch: 0, yaw: 90 } },
    };
    return { wrapper, vm };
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
        localStorage.clear();
        data.loadSensorsConfig.mockResolvedValue(undefined);
        data.sendSensorsConfig.mockResolvedValue(undefined);
        data.loadGpsData.mockResolvedValue(undefined);
        saveToEeprom.mockResolvedValue(undefined);
        writeFeaturePort.mockResolvedValue(undefined);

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

    // The wizard emits "apply" and then "close". A second close would close the dialog below it.
    it("closes one dialog when the wizard applies its result", async () => {
        const wrapper = mountTab();
        await flushPromises();
        clickButton(wrapper, "boardAlignmentWizard-Launch");
        await flushPromises();
        const { apply, close } = dialogOpen.mock.calls[0][2];

        void apply({ roll: 0, pitch: 0, yaw: 0 });
        close();
        await flushPromises();

        expect(dialogClose).toHaveBeenCalledOnce();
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

    it("does not open the wizard when the tab closes during the accelerometer read", async () => {
        const wrapper = mountTab();
        await flushPromises();
        vi.mocked(isMspCliSupported).mockReturnValue(true);
        let cancel!: (reason: Error) => void;
        vi.mocked(cliSend).mockImplementation(
            () =>
                new Promise((_, reject) => {
                    cancel = reject;
                }),
        );

        clickButton(wrapper, "boardAlignmentWizard-Launch");
        await flushPromises();
        wrapper.unmount();
        cancel(new Error("cancelled")); // a tab change cancels the pending request
        await flushPromises();

        expect(dialogOpen).not.toHaveBeenCalled();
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

    it("solves the full calibration with the board alignment the samples were captured under", async () => {
        const wrapper = mountTab();
        await flushPromises();
        const vm = wrapper.vm as unknown as {
            fullCalResult: { capturedUnder: { boardAlignment: unknown } } | null;
            cal: { samples: unknown[] };
            acceptFullCal: (geoRef: unknown) => Promise<void>;
        };
        vm.cal.samples = Array.from({ length: 40 }, () => ({ x: 0, y: 0, z: 0 }));
        vi.mocked(characterizeTumble).mockReturnValue({ ok: true } as ReturnType<typeof characterizeTumble>);

        await vm.acceptFullCal({ inclination: 60, declination: 0 });

        // The FC in this block applies board yaw 90. JSON drops the sign of zero.
        const yaw90 = { roll: 0, pitch: 0, yaw: 90 };
        const passed = vi.mocked(characterizeTumble).mock.lastCall?.[0].boardMatrix;
        expect(JSON.stringify(passed)).toBe(JSON.stringify(boardMatrixOf(yaw90)));
        expect(vm.fullCalResult?.capturedUnder.boardAlignment).toEqual(yaw90);
    });

    it("reports a failure instead of success when the full Apply's save is refused", async () => {
        const { vm } = await mountWithFullCalResult();
        // a wizard launch that lands while the offset write is pending makes saveConfig() refuse
        vm.cal.writeCalValues = vi.fn(async () => {
            vm.launchingWizard = true;
            return { ok: true };
        });

        await vm.applyFullCal();

        expect(gui_log).toHaveBeenCalledWith("magCalibrationSaveError");
        expect(gui_log).not.toHaveBeenCalledWith("magCalibrationFullApplied");
    });

    describe("full Apply with a port conflict", () => {
        beforeEach(() => {
            data.sendSensorsConfig.mockResolvedValue(undefined);
            saveToEeprom.mockResolvedValue(undefined);
            writeFeaturePort.mockResolvedValue(undefined);
            showYesNo.mockReset();
            portConflict.current = { port: "UART1", heldBy: ["GPS"] };
        });

        afterEach(() => {
            portConflict.current = null;
        });

        it("writes nothing when the user cancels the prompt", async () => {
            const { vm } = await mountWithFullCalResult();
            const alignMag = vm.sensorAlignment.align_mag;
            vm.cal.writeCalValues = vi.fn().mockResolvedValue({ ok: true });
            showYesNo.mockResolvedValue(false);

            await vm.applyFullCal();

            expect(showYesNo).toHaveBeenCalledOnce();
            expect(vm.cal.writeCalValues).not.toHaveBeenCalled();
            expect(data.sendSensorsConfig).not.toHaveBeenCalled();
            expect(vm.sensorAlignment.align_mag).toBe(alignMag);
        });

        it("asks once, before the offset write, and then saves", async () => {
            const { vm } = await mountWithFullCalResult();
            vm.cal.writeCalValues = vi.fn().mockResolvedValue({ ok: true });
            showYesNo.mockResolvedValue(true);

            await vm.applyFullCal();

            expect(showYesNo).toHaveBeenCalledOnce();
            expect(showYesNo).toHaveBeenCalledBefore(vi.mocked(vm.cal.writeCalValues as () => void));
            expect(data.sendSensorsConfig).toHaveBeenCalledOnce();
            expect(gui_log).toHaveBeenCalledWith("magCalibrationFullApplied");
        });
    });

    it("saves the solved alignments when the form changes during the offset write", async () => {
        data.sendSensorsConfig.mockResolvedValue(undefined);
        saveToEeprom.mockResolvedValue(undefined);
        writeFeaturePort.mockResolvedValue(undefined);
        const { wrapper, vm } = await mountWithFullCalResult();
        vm.cal.writeCalValues = vi.fn(async () => {
            wrapper.findAllComponents(AlignmentAngles)[0].vm.$emit("update:yaw", 180);
            vm.sensorAlignment.align_mag = 5;
            return { ok: true };
        });

        await vm.applyFullCal();

        expect(data.sendSensorsConfig).toHaveBeenCalledOnce();
        expect(useFlightControllerStore().boardAlignment).toMatchObject({ roll: 0, pitch: 0, yaw: 90 });
        expect(useFlightControllerStore().sensorAlignment.align_mag).toBe(1);
    });

    it("disables Save and Reboot while the full Apply writes the offsets", async () => {
        const { wrapper, vm } = await mountWithFullCalResult();
        vm.sensorAlignment.align_mag = 5; // an unsaved edit enables Save
        await flushPromises();
        let release!: () => void;
        vm.cal.writeCalValues = vi.fn(
            () =>
                new Promise((resolve) => {
                    release = () => resolve({ ok: false });
                }),
        );
        const save = () => wrapper.findAllComponents(UButton).find((b) => b.props("label") === "saveAndReboot")!;
        expect(save().props("disabled")).toBe(false);

        const apply = vm.applyFullCal();
        await flushPromises();
        expect(save().props("disabled")).toBe(true);

        release();
        await apply;
    });

    it("refuses another save while the full Apply writes the offsets, and then saves once", async () => {
        data.sendSensorsConfig.mockResolvedValue(undefined);
        saveToEeprom.mockResolvedValue(undefined);
        writeFeaturePort.mockResolvedValue(undefined);
        const { vm } = await mountWithFullCalResult();
        // The tab-change dialog calls the same function as the Save button, which is disabled here.
        const { saveConfig } = vm as unknown as { saveConfig: () => Promise<boolean> };
        let otherSave: boolean | undefined;
        vm.cal.writeCalValues = vi.fn(async () => {
            otherSave = await saveConfig();
            return { ok: true };
        });

        await vm.applyFullCal();

        expect(otherSave).toBe(false);
        expect(data.sendSensorsConfig).toHaveBeenCalledOnce();
        expect(useFlightControllerStore().sensorAlignment.align_mag).toBe(1);
        expect(gui_log).toHaveBeenCalledWith("magCalibrationFullApplied");
    });

    it("disables the port selectors while the full Apply runs", async () => {
        vi.mocked(sensorTypes).mockResolvedValueOnce({
            sonar: { elements: ["NONE", "TFMINI"] },
            opticalflow: { elements: ["NONE", "MT"] },
        } as unknown as Awaited<ReturnType<typeof sensorTypes>>);
        const { sensorConfig } = useFlightControllerStore();
        sensorConfig.sonar_hardware = 1;
        sensorConfig.opticalflow_hardware = 1;
        portsUsable.current = true;
        try {
            const { wrapper, vm } = await mountWithFullCalResult();
            const selectorsDisabled = () =>
                ["rangefinderSerialPort", "opticalflowSerialPort"].map((label) =>
                    wrapper
                        .findAllComponents(SettingRow)
                        .find((row) => row.props("label") === label)!
                        .findComponent(USelect as unknown as DefineComponent<{ disabled: boolean }>)
                        .props("disabled"),
                );
            let release!: () => void;
            vm.cal.writeCalValues = vi.fn(
                () =>
                    new Promise((resolve) => {
                        release = () => resolve({ ok: false });
                    }),
            );
            expect(selectorsDisabled()).toEqual([false, false]);

            const apply = vm.applyFullCal();
            await flushPromises();
            expect(selectorsDisabled()).toEqual([true, true]);

            release();
            await apply;
            await flushPromises();
            expect(selectorsDisabled()).toEqual([false, false]);
        } finally {
            portsUsable.current = false;
        }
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
