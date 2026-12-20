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
        confirmedBoardAlignment: ZERO,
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
    it("lists the steps in setup order, all done once accepted and calibrated", () => {
        expect(sensorSetupSteps(input()).map((s) => s.id)).toEqual(["board", "acc", "mag"]);
        expect(statuses(input())).toEqual({ board: "done", acc: "done", mag: "done" });
    });

    it("leaves out sensors the board lacks", () => {
        expect(sensorSetupSteps(input({ hasAcc: false, hasMag: false })).map((s) => s.id)).toEqual(["board"]);
    });

    it("shows an unaccepted board alignment as default or set, and keeps later steps from done", () => {
        expect(statuses(input({ confirmedBoardAlignment: null }))).toEqual({
            board: "default",
            acc: "waiting",
            mag: "waiting",
        });
        const yaw90 = { savedBoardAlignment: YAW90, formBoardAlignment: YAW90 };
        expect(
            statuses(
                input({
                    ...yaw90,
                    confirmedBoardAlignment: null,
                    accCalibratedUnder: YAW90,
                    magCalibratedUnder: YAW90,
                }),
            ),
        ).toEqual({
            board: "set",
            acc: "waiting",
            mag: "waiting",
        });
    });

    it("drops the acceptance when the saved alignment changes", () => {
        const s = statuses(input({ savedBoardAlignment: YAW90, formBoardAlignment: YAW90 }));
        expect(s.board).toBe("set");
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
                confirmedBoardAlignment: YAW90,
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
                confirmedBoardAlignment: YAW90,
                accCalibratedUnder: null,
                magCalibratedUnder: null,
            }),
        );
        expect(s).toEqual({ board: "done", acc: "done", mag: "done" });
    });
});

describe("useSensorCalibrationStore", () => {
    beforeEach(() => {
        localStorage.clear();
        setActivePinia(createPinia());
    });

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

    it("records the accepted board alignment per FC", () => {
        const store = useSensorCalibrationStore();
        const key = fcCalibrationKey([1, 2, 3]);
        expect(store.confirmedBoardAlignment(key)).toBeNull();
        store.confirmBoardAlignment(key, YAW90, null);
        expect(store.confirmedBoardAlignment(key)).toEqual(YAW90);
        expect(store.confirmedBoardAlignment(fcCalibrationKey([4, 5, 6]))).toBeNull();
    });

    describe("configuration reset", () => {
        const key = fcCalibrationKey([1, 2, 3]);

        it("drops an acceptance once a calibrated accelerometer reads uncalibrated", () => {
            const store = useSensorCalibrationStore();
            store.confirmBoardAlignment(key, ZERO, true);
            store.observeAccCalibration(key, true);
            expect(store.confirmedBoardAlignment(key)).toEqual(ZERO);

            store.observeAccCalibration(key, false);
            expect(store.confirmedBoardAlignment(key)).toBeNull();
            setActivePinia(createPinia());
            expect(useSensorCalibrationStore().confirmedBoardAlignment(key)).toBeNull();
        });

        it("keeps an acceptance made on an uncalibrated accelerometer, then watches for a reset", () => {
            const store = useSensorCalibrationStore();
            store.confirmBoardAlignment(key, ZERO, false);
            store.observeAccCalibration(key, false);
            expect(store.confirmedBoardAlignment(key)).toEqual(ZERO);

            store.observeAccCalibration(key, true); // first calibration
            setActivePinia(createPinia()); // across sessions
            const next = useSensorCalibrationStore();
            next.observeAccCalibration(key, false); // reset
            expect(next.confirmedBoardAlignment(key)).toBeNull();
        });

        it("keeps the acceptance through a backup restore, which carries the calibration", () => {
            const store = useSensorCalibrationStore();
            store.confirmBoardAlignment(key, YAW90, true);
            store.observeAccCalibration(key, true);
            expect(store.confirmedBoardAlignment(key)).toEqual(YAW90);
        });

        it("ignores an unknown calibration state", () => {
            const store = useSensorCalibrationStore();
            store.confirmBoardAlignment(key, ZERO, true);
            store.observeAccCalibration(key, null);
            expect(store.confirmedBoardAlignment(key)).toEqual(ZERO);
        });

        it("reads an acceptance stored as bare angles", () => {
            localStorage.setItem(
                "sensor_board_alignment_accepted",
                JSON.stringify({ sensor_board_alignment_accepted: { [key]: YAW90 } }),
            );
            const store = useSensorCalibrationStore();
            expect(store.confirmedBoardAlignment(key)).toEqual(YAW90);
            store.observeAccCalibration(key, false); // unknown at acceptance: not taken as a reset
            expect(store.confirmedBoardAlignment(key)).toEqual(YAW90);
        });
    });

    it("formats the UID as 24 hex digits", () => {
        expect(fcCalibrationKey([0xffffffff, 1, 0])).toBe("ffffffff0000000100000000");
    });
});
