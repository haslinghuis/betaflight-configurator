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

import { defineStore } from "pinia";
import { reactive } from "vue";
import type { EulerAngles } from "../js/utils/boardAlignment";
import { get as getConfig, set as setConfig } from "../js/ConfigStorage";

const ACCEPTED_BOARD_ALIGNMENT_KEY = "sensor_board_alignment_accepted";

export type CalibratedSensor = "acc" | "mag";

type CalibratedUnder = Record<CalibratedSensor, EulerAngles | null>;

interface AcceptedBoardAlignment {
    alignment: EulerAngles;
    /**
     * Whether the FC reported the accelerometer calibrated, last seen while this acceptance held.
     * null: no accelerometer, or not known.
     */
    accCalibrated: boolean | null;
}

/** Read the stored acceptances; an entry of bare angles predates accCalibrated. */
function loadAccepted(): Record<string, AcceptedBoardAlignment> {
    const stored = getConfig<Record<string, unknown>>(ACCEPTED_BOARD_ALIGNMENT_KEY)[ACCEPTED_BOARD_ALIGNMENT_KEY] ?? {};
    const accepted: Record<string, AcceptedBoardAlignment> = {};
    for (const [fcKey, entry] of Object.entries(stored)) {
        const value = entry as Partial<AcceptedBoardAlignment> & Partial<EulerAngles>;
        if (value?.alignment) {
            accepted[fcKey] = { alignment: value.alignment, accCalibrated: value.accCalibrated ?? null };
        } else if (typeof value?.roll === "number") {
            accepted[fcKey] = { alignment: value as EulerAngles, accCalibrated: null };
        }
    }
    return accepted;
}

/**
 * The board alignment each calibration ran under, per FC, for this app session. The FC does not
 * store it, and saving the Sensors tab reboots the FC and remounts the tab, so it lives here.
 *
 * Calibrations that predate the session are assumed to match the alignment the FC reports when
 * first seen (seed()). They are not persisted: a value carried across sessions would report stale
 * calibrations that were redone with another tool.
 *
 * The accepted board alignment is persisted. It records what the user checked against the craft,
 * which no other tool can redo behind the app's back, and it only counts while the FC applies the
 * same alignment.
 *
 * A configuration reset restores 0/0/0, which would still match an accepted 0/0/0, yet setup
 * starts over. A reset is caught from what the FC reports, so a reset from the CLI, a full chip
 * erase or another tool counts too: the accelerometer's calibrated flag (PROBLEM_ACC_NEEDS_
 * CALIBRATION) is only cleared by a reset, not by recalibrating. An acceptance seen with the
 * accelerometer calibrated is dropped once the FC reports it uncalibrated.
 */
export const useSensorCalibrationStore = defineStore("sensorCalibration", () => {
    const byFc = reactive<Record<string, CalibratedUnder>>({});
    const confirmedBoard = reactive<Record<string, AcceptedBoardAlignment>>(loadAccepted());

    function persistAccepted() {
        setConfig({ [ACCEPTED_BOARD_ALIGNMENT_KEY]: { ...confirmedBoard } });
    }

    function seed(fcKey: string, alignment: EulerAngles) {
        if (!byFc[fcKey]) {
            byFc[fcKey] = { acc: { ...alignment }, mag: { ...alignment } };
        }
    }

    function markCalibrated(fcKey: string, sensor: CalibratedSensor, alignment: EulerAngles) {
        byFc[fcKey] ??= { acc: null, mag: null };
        byFc[fcKey][sensor] = { ...alignment };
    }

    function calibratedUnder(fcKey: string, sensor: CalibratedSensor): EulerAngles | null {
        return byFc[fcKey]?.[sensor] ?? null;
    }

    /**
     * The user accepted this board alignment as matching the mount, or the wizard measured it.
     * `accCalibrated` is what the FC reports now (null without an accelerometer).
     */
    function confirmBoardAlignment(fcKey: string, alignment: EulerAngles, accCalibrated: boolean | null) {
        confirmedBoard[fcKey] = {
            alignment: { roll: alignment.roll, pitch: alignment.pitch, yaw: alignment.yaw },
            accCalibrated,
        };
        persistAccepted();
    }

    function confirmedBoardAlignment(fcKey: string): EulerAngles | null {
        return confirmedBoard[fcKey]?.alignment ?? null;
    }

    /** Feed the FC's accelerometer calibrated flag; drops the acceptance when it shows a reset. */
    function observeAccCalibration(fcKey: string, accCalibrated: boolean | null) {
        const entry = confirmedBoard[fcKey];
        if (!entry || accCalibrated === null || entry.accCalibrated === accCalibrated) {
            return;
        }
        if (entry.accCalibrated && !accCalibrated) {
            delete confirmedBoard[fcKey];
        } else {
            entry.accCalibrated = accCalibrated;
        }
        persistAccepted();
    }

    return {
        seed,
        markCalibrated,
        calibratedUnder,
        confirmBoardAlignment,
        confirmedBoardAlignment,
        observeAccCalibration,
    };
});

/** Identifies the FC by its MCU unique ID. */
export function fcCalibrationKey(uid: readonly number[]): string {
    return uid.map((word) => (word >>> 0).toString(16).padStart(8, "0")).join("");
}
