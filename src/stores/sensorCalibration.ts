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
 */
export const useSensorCalibrationStore = defineStore("sensorCalibration", () => {
    const byFc = reactive<Record<string, CalibratedUnder>>({});
    const confirmedBoard = reactive<Record<string, EulerAngles>>(
        getConfig<Record<string, EulerAngles>>(ACCEPTED_BOARD_ALIGNMENT_KEY)[ACCEPTED_BOARD_ALIGNMENT_KEY] ?? {},
    );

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

    /** The user accepted this board alignment as matching the mount, or the wizard measured it. */
    function confirmBoardAlignment(fcKey: string, alignment: EulerAngles) {
        confirmedBoard[fcKey] = { roll: alignment.roll, pitch: alignment.pitch, yaw: alignment.yaw };
        setConfig({ [ACCEPTED_BOARD_ALIGNMENT_KEY]: { ...confirmedBoard } });
    }

    function confirmedBoardAlignment(fcKey: string): EulerAngles | null {
        return confirmedBoard[fcKey] ?? null;
    }

    return { seed, markCalibrated, calibratedUnder, confirmBoardAlignment, confirmedBoardAlignment };
});

/** Identifies the FC by its MCU unique ID. */
export function fcCalibrationKey(uid: readonly number[]): string {
    return uid.map((word) => (word >>> 0).toString(16).padStart(8, "0")).join("");
}
