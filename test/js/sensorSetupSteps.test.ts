import { describe, expect, it, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { sensorSetupSteps, boardAlignmentUnsaved, type SensorSetupInput } from "../../src/js/utils/sensorSetupSteps";
import { useSensorCalibrationStore, fcCalibrationKey } from "../../src/stores/sensorCalibration";

const ZERO = { roll: 0, pitch: 0, yaw: 0 };
const YAW90 = { roll: 0, pitch: 0, yaw: 90 };

function input(overrides: Partial<SensorSetupInput> = {}): SensorSetupInput {
    return {
        savedBoardAlignment: ZERO,
        formBoardAlignment: ZERO,
        hasAcc: true,
        accNeedsCalibration: false,
        accCalibratedUnder: ZERO,
        hasMag: true,
        magNeedsCalibration: false,
        magCalibratedUnder: ZERO,
        ...overrides,
    };
}

const statuses = (i: SensorSetupInput) => Object.fromEntries(sensorSetupSteps(i).map((s) => [s.id, s.status]));

describe("sensorSetupSteps", () => {
    it("lists the steps in setup order, all done once saved and calibrated", () => {
        expect(sensorSetupSteps(input()).map((s) => s.id)).toEqual(["board", "acc", "mag"]);
        expect(statuses(input())).toEqual({ board: "done", acc: "done", mag: "done" });
    });

    it("leaves out sensors the board lacks", () => {
        expect(sensorSetupSteps(input({ hasAcc: false, hasMag: false })).map((s) => s.id)).toEqual(["board"]);
    });

    it("keeps the magnetometer from done until the accelerometer is done", () => {
        expect(statuses(input({ accNeedsCalibration: true }))).toEqual({
            board: "done",
            acc: "needed",
            mag: "waiting",
        });
        // Without an accelerometer the magnetometer follows the board alignment.
        expect(statuses(input({ hasAcc: false }))).toEqual({ board: "done", mag: "done" });
    });

    it("blocks both calibrations while the board alignment is unsaved", () => {
        const s = statuses(input({ formBoardAlignment: YAW90, accNeedsCalibration: true }));
        expect(s).toEqual({ board: "pending", acc: "blocked", mag: "blocked" });
    });

    it("treats an equal rotation spelled differently as saved", () => {
        const i = input({
            savedBoardAlignment: { roll: 0, pitch: 0, yaw: -90 },
            formBoardAlignment: { roll: 0, pitch: 0, yaw: 270 },
        });
        expect(boardAlignmentUnsaved(i)).toBe(false);
    });

    it("reports a missing calibration", () => {
        expect(statuses(input({ accNeedsCalibration: true, magNeedsCalibration: true }))).toEqual({
            board: "done",
            acc: "needed",
            mag: "needed",
        });
    });

    it("reports calibrations made under another board alignment as stale", () => {
        const s = statuses(
            input({
                savedBoardAlignment: YAW90,
                formBoardAlignment: YAW90,
                accCalibratedUnder: YAW90,
            }),
        );
        expect(s).toEqual({ board: "done", acc: "done", mag: "stale" });
    });

    it("does not report stale when the calibration alignment is unknown", () => {
        const s = statuses(
            input({
                savedBoardAlignment: YAW90,
                formBoardAlignment: YAW90,
                accCalibratedUnder: null,
                magCalibratedUnder: null,
            }),
        );
        expect(s).toEqual({ board: "done", acc: "done", mag: "done" });
    });
});

describe("useSensorCalibrationStore", () => {
    beforeEach(() => setActivePinia(createPinia()));

    it("seeds once per FC and records later calibrations", () => {
        const store = useSensorCalibrationStore();
        const key = fcCalibrationKey([1, 2, 3]);
        store.seed(key, ZERO);
        store.seed(key, YAW90); // a remount after a save must not hide the earlier alignment
        expect(store.calibratedUnder(key, "mag")).toEqual(ZERO);

        store.markCalibrated(key, "acc", YAW90);
        expect(store.calibratedUnder(key, "acc")).toEqual(YAW90);
        expect(store.calibratedUnder(key, "mag")).toEqual(ZERO);
    });

    it("keeps FCs apart and reports unknown for an unseen FC", () => {
        const store = useSensorCalibrationStore();
        store.seed(fcCalibrationKey([1, 2, 3]), YAW90);
        expect(store.calibratedUnder(fcCalibrationKey([4, 5, 6]), "acc")).toBeNull();
    });

    it("formats the UID as 24 hex digits", () => {
        expect(fcCalibrationKey([0xffffffff, 1, 0])).toBe("ffffffff0000000100000000");
    });
});
