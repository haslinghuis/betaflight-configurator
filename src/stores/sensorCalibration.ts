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

export type CalibratedSensor = "acc" | "mag";

type CalibratedUnder = Record<CalibratedSensor, EulerAngles | null>;

interface AcceptedBoardAlignment {
    alignment: EulerAngles;
    /** Whether the FC reported the accelerometer calibrated, last seen; null without one. */
    accCalibrated: boolean | null;
}

/**
 * The board alignment each calibration ran under, and the accepted board alignment, per FC, for
 * this app session. The FC does not store them, and saving the Sensors tab reboots the FC and
 * remounts the tab, so they live here.
 *
 * Calibrations that predate the session are assumed to match the alignment the FC reports when
 * first seen (seed()). They are not persisted: a value carried across sessions would report stale
 * calibrations that were redone with another tool.
 *
 * The accepted board alignment is kept for the session too, and only counts while the FC applies
 * the same alignment. It is not persisted: it describes the FC, and a copy kept by the app cannot
 * follow a reset of the FC. Keeping it across sessions needs the FC to store it.
 *
 * Within the session, a reset is read from the FC: its accelerometer calibrated flag
 * (PROBLEM_ACC_NEEDS_CALIBRATION) is only cleared by a reset, not by recalibrating. An acceptance
 * seen with the accelerometer calibrated is dropped once the FC reports it uncalibrated. One made
 * before the first calibration is kept: dropping it whenever the accelerometer is uncalibrated
 * would lock its calibration, which waits for the accepted board alignment.
 */
export const useSensorCalibrationStore = defineStore("sensorCalibration", () => {
    const byFc = reactive<Record<string, CalibratedUnder>>({});
    const confirmedBoard = reactive<Record<string, AcceptedBoardAlignment>>({});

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
    }

    function confirmedBoardAlignment(fcKey: string): EulerAngles | null {
        return confirmedBoard[fcKey]?.alignment ?? null;
    }

    /** Feed the FC's accelerometer calibrated flag; drops the acceptance when it shows a reset. */
    function observeAccCalibration(fcKey: string, accCalibrated: boolean | null) {
        const entry = confirmedBoard[fcKey];
        if (!entry || accCalibrated === null) {
            return;
        }
        if (entry.accCalibrated && !accCalibrated) {
            delete confirmedBoard[fcKey];
        } else {
            entry.accCalibrated = accCalibrated;
        }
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
