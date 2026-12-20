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

import { sameBoardRotation, type EulerAngles } from "./boardAlignment";

/**
 * The Sensors tab's setup order. The firmware rotates accelerometer and magnetometer samples by the
 * board alignment before it computes their calibration (alignSensorViaRotation/Matrix -> alignBoard,
 * then accZero / magZero), so both calibrations hold values in the board frame of the alignment
 * active when they ran. Changing the board alignment afterwards leaves them in the wrong frame.
 */
export type SensorSetupStepId = "board" | "acc" | "mag";

/**
 * Each step turns `done` only when the step before it is `done`: a calibration is only as good as
 * the board alignment it was made under, and the magnetometer's tilt solve uses the attitude,
 * which the accelerometer drives.
 *
 * - `done`: confirmed (board alignment) or calibrated, with every earlier step done.
 * - `default`: board alignment 0/0/0, not yet accepted. Right for a board mounted arrow forward,
 *   but nothing tells the app it was checked.
 * - `set`: a non-default board alignment is saved, not yet accepted.
 * - `pending`: the board alignment form holds an unsaved change.
 * - `blocked`: cannot calibrate until the board alignment is saved.
 * - `needed`: the FC reports no calibration.
 * - `stale`: calibrated under a different board alignment than the FC now applies.
 * - `waiting`: calibrated, but an earlier step is not done.
 */
export type SensorSetupStepStatus = "done" | "default" | "set" | "pending" | "blocked" | "needed" | "stale" | "waiting";

export interface SensorSetupStep {
    id: SensorSetupStepId;
    status: SensorSetupStepStatus;
}

export interface SensorSetupInput {
    /** Board alignment the FC applies (last read or successfully saved). */
    savedBoardAlignment: EulerAngles;
    /** Board alignment in the form, possibly unsaved. */
    formBoardAlignment: EulerAngles;
    /** Board alignment the user accepted (or the wizard measured), or null if none. */
    confirmedBoardAlignment: EulerAngles | null;
    hasAcc: boolean;
    accNeedsCalibration: boolean;
    /** Board alignment the accelerometer was last calibrated under, or null if unknown. */
    accCalibratedUnder: EulerAngles | null;
    hasMag: boolean;
    magNeedsCalibration: boolean;
    /** Board alignment the magnetometer was last calibrated under, or null if unknown. */
    magCalibratedUnder: EulerAngles | null;
}

/** True when the form's board alignment is a different rotation from the one the FC applies. */
export function boardAlignmentUnsaved(input: Pick<SensorSetupInput, "savedBoardAlignment" | "formBoardAlignment">) {
    return !sameBoardRotation(input.savedBoardAlignment, input.formBoardAlignment);
}

function boardStatus(input: SensorSetupInput): SensorSetupStepStatus {
    if (boardAlignmentUnsaved(input)) {
        return "pending";
    }
    if (input.confirmedBoardAlignment && sameBoardRotation(input.confirmedBoardAlignment, input.savedBoardAlignment)) {
        return "done";
    }
    return sameBoardRotation(input.savedBoardAlignment, { roll: 0, pitch: 0, yaw: 0 }) ? "default" : "set";
}

function calibrationStatus(
    boardPending: boolean,
    previousDone: boolean,
    needsCalibration: boolean,
    calibratedUnder: EulerAngles | null,
    saved: EulerAngles,
): SensorSetupStepStatus {
    if (boardPending) {
        return "blocked";
    }
    if (needsCalibration) {
        return "needed";
    }
    if (calibratedUnder && !sameBoardRotation(calibratedUnder, saved)) {
        return "stale";
    }
    return previousDone ? "done" : "waiting";
}

/** The steps to show, in setup order. Sensors the board lacks are left out. */
export function sensorSetupSteps(input: SensorSetupInput): SensorSetupStep[] {
    const boardPending = boardAlignmentUnsaved(input);
    const steps: SensorSetupStep[] = [{ id: "board", status: boardStatus(input) }];
    const sensors = [
        { id: "acc" as const, has: input.hasAcc, needed: input.accNeedsCalibration, under: input.accCalibratedUnder },
        { id: "mag" as const, has: input.hasMag, needed: input.magNeedsCalibration, under: input.magCalibratedUnder },
    ];
    for (const sensor of sensors) {
        if (!sensor.has) {
            continue;
        }
        const previousDone = steps.at(-1)?.status === "done";
        steps.push({
            id: sensor.id,
            status: calibrationStatus(
                boardPending,
                previousDone,
                sensor.needed,
                sensor.under,
                input.savedBoardAlignment,
            ),
        });
    }
    return steps;
}
