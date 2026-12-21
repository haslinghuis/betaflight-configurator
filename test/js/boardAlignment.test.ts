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

import { describe, expect, it } from "vitest";
import {
    boardMatrixOf,
    detectBoardAlignment,
    matrixToEuler,
    MSP_RAW_IMU_ACC_SCALE,
    parseAccCalibration,
    sameBoardRotation,
    withoutAccCalibration,
    snapBoardAlignment,
    snapTo45,
} from "../../src/js/utils/boardAlignment";
import { eulerToMatrix, mat3mul, mat3mulVec, mat3transpose, type Mat3 } from "../../src/js/utils/magAlignment";
import type { EulerAngles } from "../../src/js/utils/boardAlignment";

const DEG_TO_RAD = Math.PI / 180;

/** Assert two 3×3 matrices agree elementwise to `precision` decimal places. */
function expectMatrixClose(got: Mat3, expected: Mat3, precision: number): void {
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
            expect(got[i][j]).toBeCloseTo(expected[i][j], precision);
        }
    }
}

// --- Synthetic sample generation ---
//
// Convention used here (must match the algorithm):
//   - Betaflight body frame: X=forward, Y=left, Z=up (right-handed, Y=LEFT convention).
//   - Drone nose faces AWAY from the user during calibration (+X = forward).
//   - At flat, accel in body frame = (0, 0, 1) (gravity-opposite, normalized).
//   - Nose down 45° (the instructed pitch gesture) = body rotates Ry(+45°).
//     Accel = Ry(+45°)^T · (0,0,1) = Ry(-45°) · (0,0,1) = (-sin45, 0, cos45).
//     The horizontal component is aft (−X), toward the raised tail.
//   - Roll right 45° (right wing = −Y side down) = body rotates Rx(+45°) in Y=LEFT frame.
//     Accel = Rx(+45°)^T · (0,0,1) = Rx(-45°) · (0,0,1) = (0, sin45, cos45).
//     The horizontal component is toward the raised left side (+Y).
//   - Yaw CW 45° = -45° around world-Z (right-hand rule, thumb up gives CCW).
//   - R_mount = rotation FC frame → world frame.
//   - accel_fc = R_mount^T · (rotated gravity vector).

function rotX(theta: number): Mat3 {
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    return [
        [1, 0, 0],
        [0, c, -s],
        [0, s, c],
    ];
}

function rotY(theta: number): Mat3 {
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    return [
        [c, 0, s],
        [0, 1, 0],
        [-s, 0, c],
    ];
}

interface Alignment {
    roll: number;
    pitch: number;
    yaw: number;
}

interface ReverseGestures {
    pitch?: boolean;
    roll?: boolean;
}

/**
 * Build the three synthetic accel samples for a given physical mount and current
 * configured alignment. Reproduces what the FC would report via MSP_RAW_IMU after
 * board-alignment correction.
 *
 * `reverse` lets a test simulate a user performing a gesture backwards:
 * `{ pitch: true }` = nose up instead of down, `{ roll: true }` = left side down.
 */
// The mount and currentAlignment are board_align_* angles: the rotation the firmware applies for
// them is boardMatrixOf() (alignBoard), so a mount of M is corrected exactly by setting M.
// boardMatrixOf itself is checked against a port of the firmware's buildRotationMatrix in
// characterizeTumble.test.ts, so these samples follow the firmware, not the wizard.
function makeSamples(
    mountRoll: number,
    mountPitch: number,
    mountYaw: number,
    currentAlignment: Alignment = { roll: 0, pitch: 0, yaw: 0 },
    noise = 0,
    reverse: ReverseGestures = {},
) {
    const rMount = boardMatrixOf({ roll: mountRoll, pitch: mountPitch, yaw: mountYaw });
    const rCurrent = boardMatrixOf(currentAlignment);

    // Raw FC accel = R_mount^T · accel_world
    // Post-alignment accel (what MSP_RAW_IMU returns) = R_current · raw_fc
    const post = (accelWorld: number[]) => mat3mulVec(rCurrent, mat3mulVec(mat3transpose(rMount), accelWorld));

    const noseDown = (reverse.pitch ? -45 : 45) * DEG_TO_RAD;
    const rollRight = (reverse.roll ? -45 : 45) * DEG_TO_RAD;

    // Gravity-opposite vector in drone body frame after each user gesture.
    // Betaflight uses Y=LEFT frame (X=fwd, Y=left, Z=up — right-handed).
    //   flat:        (0, 0, 1)
    //   nose down:   Ry(+45°) applied to body → world-up in body = Ry(-45°)·(0,0,1) = (-sin45, 0, cos45)
    //   roll right:  Right wing (−Y) down = Rx(+45°) applied to body → Rx(-45°)·(0,0,1) = (0, sin45, cos45)
    const accelFlatWorld = [0, 0, 1];
    const accelPitchWorld = mat3mulVec(rotY(-noseDown), [0, 0, 1]);
    const accelRollWorld = mat3mulVec(rotX(-rollRight), [0, 0, 1]);

    const jitter = () => (noise > 0 ? (Math.random() - 0.5) * 2 * noise : 0);
    const addNoise = (v: number[]) => [v[0] + jitter(), v[1] + jitter(), v[2] + jitter()];

    return {
        flatAccel: addNoise(post(accelFlatWorld)),
        pitchAccel: addNoise(post(accelPitchWorld)),
        rollAccel: addNoise(post(accelRollWorld)),
        // CW yaw integral about world-up = -45° in body frame, projected onto upAxis_FC.
        // Magnitude approximately preserved (post-alignment doesn't affect this projection's magnitude
        // since R_current rotates both gyro and upAxis together). Use a representative -45 here.
        yawIntegral: -45,
    };
}

describe("matrixToEuler / eulerToMatrix round-trip", () => {
    const cases = [
        [0, 0, 0],
        [0, 0, 90],
        [0, 0, -90],
        [0, 0, 180],
        [90, 0, 0],
        [-90, 0, 0],
        [180, 0, 0],
        [0, 45, 0],
        [0, -45, 0],
        [45, 0, 0],
        [0, 0, 45],
        [0, 0, -45],
    ];

    for (const [r, p, y] of cases) {
        it(`reconstructs (${r}, ${p}, ${y})`, () => {
            const m = eulerToMatrix(r, p, y);
            const e = matrixToEuler(m);
            // Compare via the matrix instead of raw angles (avoids gimbal-lock ambiguity).
            const m2 = eulerToMatrix(e.roll, e.pitch, e.yaw);
            expectMatrixClose(m2, m, 6);
        });
    }
});

describe("snapTo45", () => {
    it("snaps to nearest 45 multiple", () => {
        expect(snapTo45(0)).toBe(0);
        expect(snapTo45(22)).toBe(0);
        expect(snapTo45(23)).toBe(45);
        expect(snapTo45(67)).toBe(45);
        expect(snapTo45(68)).toBe(90);
        expect(snapTo45(-1)).toBe(0);
        expect(snapTo45(-22)).toBe(0);
        expect(snapTo45(-23)).toBe(-45);
    });

    it("normalizes to (-180, 180]", () => {
        expect(snapTo45(180)).toBe(180);
        expect(snapTo45(270)).toBe(-90);
        expect(snapTo45(-270)).toBe(90);
        expect(snapTo45(360)).toBe(0);
    });
});

/**
 * Drive detection for a physical `mount` (optionally with a pre-configured
 * `currentAlignment`) and assert the recovered alignment matches the mount.
 * Compares via matrix to sidestep 180/-180 and yaw-wrap ambiguity. Returns the
 * raw result so callers can add case-specific assertions.
 */
function expectDetectedAlignment(mount: Alignment, currentAlignment: Alignment = { roll: 0, pitch: 0, yaw: 0 }) {
    const samples = makeSamples(mount.roll, mount.pitch, mount.yaw, currentAlignment);
    const result = detectBoardAlignment({ ...samples, currentAlignment });
    expect(result.error).toBeUndefined();
    const expected = boardMatrixOf(mount);
    const got = boardMatrixOf({ roll: result.roll!, pitch: result.pitch!, yaw: result.yaw! });
    expectMatrixClose(got, expected, 4);
    return result;
}

describe("detectBoardAlignment - cardinal mounts", () => {
    // yaw values use Betaflight's CW-positive convention (same as wizard output).
    const cardinals = [
        { name: "identity", roll: 0, pitch: 0, yaw: 0 },
        { name: "CW 90°", roll: 0, pitch: 0, yaw: 90 },
        { name: "CW 180°", roll: 0, pitch: 0, yaw: 180 },
        { name: "CW 270°", roll: 0, pitch: 0, yaw: 270 },
        { name: "roll 180° (upside down)", roll: 180, pitch: 0, yaw: 0 },
        { name: "pitch 90°", roll: 0, pitch: 90, yaw: 0 },
        { name: "roll 90°", roll: 90, pitch: 0, yaw: 0 },
        { name: "pitch 45°", roll: 0, pitch: 45, yaw: 0 },
    ];

    for (const mount of cardinals) {
        it(`detects ${mount.name} from clean samples`, () => {
            expectDetectedAlignment(mount);
        });
    }
});

describe("detectBoardAlignment - 45° cinewhoop mounts", () => {
    const cinewhoops = [
        { name: "CW 45°", roll: 0, pitch: 0, yaw: 45 },
        { name: "CW 135°", roll: 0, pitch: 0, yaw: 135 },
    ];

    for (const mount of cinewhoops) {
        it(`detects ${mount.name}`, () => {
            expectDetectedAlignment(mount);
        });
    }
});

describe("detectBoardAlignment - firmware sign convention", () => {
    // The angles the wizard proposes must be the ones the firmware needs: building the firmware's
    // board rotation from them must level the readings. The roll and pitch signs used to be
    // inverted (only yaw was negated), which tests built on the wizard's own convention missed.
    for (const mount of [
        { roll: 90, pitch: 0, yaw: 0 },
        { roll: 0, pitch: 45, yaw: 0 },
        { roll: -45, pitch: 0, yaw: 90 },
    ]) {
        it(`returns roll ${mount.roll}, pitch ${mount.pitch}, yaw ${mount.yaw} unchanged`, () => {
            const samples = makeSamples(mount.roll, mount.pitch, mount.yaw);
            const result = detectBoardAlignment({ ...samples, currentAlignment: null });
            expect(result.error).toBeUndefined();
            expect([result.roll, result.pitch, result.yaw]).toEqual([mount.roll, mount.pitch, mount.yaw]);
        });
    }
});

describe("vertical mounts (pitch ±90)", () => {
    it("decodes gimbal lock at either pitch sign", () => {
        // roll and yaw are coupled at pitch ±90; the decode must rebuild the same matrix.
        for (const pitch of [90, -90]) {
            for (const roll of [-135, -45, 45, 135]) {
                const m = eulerToMatrix(roll, pitch, 0);
                const e = matrixToEuler(m);
                expectMatrixClose(eulerToMatrix(e.roll, e.pitch, e.yaw), m, 9);
            }
        }
    });

    it("detects a vertical mount that is also rolled, at either pitch sign", () => {
        expectDetectedAlignment({ roll: 45, pitch: -90, yaw: 0 });
        expectDetectedAlignment({ roll: -135, pitch: 90, yaw: 0 });
    });

    it("snaps a slightly-off vertical mount to the nearest 45° mount, not per axis", () => {
        // Small measurement errors near pitch ±90 swing roll and yaw individually; only their
        // combination is well defined, so the snap has to compare whole rotations.
        for (const target of [
            { roll: 45, pitch: 90, yaw: 0 },
            { roll: 45, pitch: -90, yaw: 0 },
        ]) {
            // Deterministic ±2° tilts. The same mount must also read the same every time (yaw 0),
            // or a correct vertical setting would look changed to the wizard.
            for (let i = 0; i < 400; i++) {
                const tilt = eulerToMatrix(
                    2 * Math.sin(i * 12.9898),
                    2 * Math.sin(i * 78.233),
                    2 * Math.sin(i * 37.719),
                );
                const measured = mat3mul(boardMatrixOf(target), tilt);
                expect(snapBoardAlignment(measured)).toEqual(target);
            }
        }
    });
});

describe("sameBoardRotation", () => {
    it("treats different spellings of one rotation as the same alignment", () => {
        expect(sameBoardRotation({ roll: 0, pitch: 0, yaw: -90 }, { roll: 0, pitch: 0, yaw: 270 })).toBe(true);
        expect(sameBoardRotation({ roll: 45, pitch: 90, yaw: 0 }, { roll: 0, pitch: 90, yaw: 45 })).toBe(true);
        expect(sameBoardRotation({ roll: 0, pitch: 90, yaw: 0 }, { roll: 0, pitch: -90, yaw: 0 })).toBe(false);
    });
});

describe("detectBoardAlignment - delta from current alignment", () => {
    it("returns the same alignment when no change is needed", () => {
        // FC physically mounted CW 90° (display yaw=90). Post-alignment data looks like identity,
        // so M = identity. After composing with current alignment, result = current (no change).
        expectDetectedAlignment({ roll: 0, pitch: 0, yaw: 90 }, { roll: 0, pitch: 0, yaw: 90 });
    });

    it("composes the residual rotation with current alignment", () => {
        // FC physically mounted CW 180°, user has configured CW 90° (incomplete correction).
        // Wizard should output CW 180° (display yaw = 180).
        const result = expectDetectedAlignment({ roll: 0, pitch: 0, yaw: 180 }, { roll: 0, pitch: 0, yaw: 90 });
        expect(result.yaw).toBe(180);
    });

    it("composes a non-commuting roll mount with a yaw current alignment", () => {
        // Roll and yaw rotations do not commute, so the order in mat3mul(m, cur) matters: a
        // yaw-then-roll composition lands somewhere different from roll-then-yaw. FC physically
        // mounted roll 90°, user has configured CW yaw 90°. The wizard must recover the absolute
        // mount (roll 90°, yaw 0°); getting the composition order wrong would not.
        const result = expectDetectedAlignment({ roll: 90, pitch: 0, yaw: 0 }, { roll: 0, pitch: 0, yaw: 90 });
        expect(result.roll).toBe(90);
    });
});

describe("detectBoardAlignment - gesture direction", () => {
    const identity = { roll: 0, pitch: 0, yaw: 0 };

    it("reports high confidence and a raw agreement of ~1 for correct gestures", () => {
        const samples = makeSamples(0, 0, 0);
        const result = detectBoardAlignment({ ...samples, currentAlignment: identity });
        expect(result).toMatchObject({ roll: 0, pitch: 0, yaw: 0, confidence: "high" });
        expect(result.rightAgreement!).toBeCloseTo(1, 6);
    });

    it("errors instead of reporting yaw 180 when only the roll gesture is reversed", () => {
        // Left side down instead of right. The old code flipped both axes back into a
        // valid right-handed frame and returned yaw 180 at "high" confidence.
        const samples = makeSamples(0, 0, 0, identity, 0, { roll: true });
        const result = detectBoardAlignment({ ...samples, currentAlignment: identity });
        expect(result.error).toBe("gesture_direction_mismatch");
    });

    it("errors when only the pitch gesture is reversed", () => {
        const samples = makeSamples(0, 0, 0, identity, 0, { pitch: true });
        const result = detectBoardAlignment({ ...samples, currentAlignment: identity });
        expect(result.error).toBe("gesture_direction_mismatch");
    });

    it("cannot detect two consistently reversed gestures (documented limitation)", () => {
        // Nose up + left side down produces exactly the sample set a correctly performed
        // run on a board mounted CW 180° produces, so no algorithm can tell them apart
        // from accel alone. The yaw integral does not help: rotation about a known
        // up-axis carries no information about which horizontal direction is the nose.
        const reversed = makeSamples(0, 0, 0, identity, 0, { pitch: true, roll: true });
        const yawed180 = makeSamples(0, 0, 180);
        for (const key of ["flatAccel", "pitchAccel", "rollAccel"] as const) {
            for (let i = 0; i < 3; i++) {
                expect(reversed[key][i]).toBeCloseTo(yawed180[key][i], 6);
            }
        }

        const result = detectBoardAlignment({ ...reversed, currentAlignment: identity });
        expect(result.error).toBeUndefined();
        expect(result.yaw).toBe(180);
    });
});

describe("detectBoardAlignment - noise robustness", () => {
    it("still snaps to the correct alignment with moderate accelerometer noise", () => {
        // σ ≈ 0.03 g over a 45° tilt (≈ 0.7 g horizontal component) gives plenty of SNR.
        // We use a deterministic seed by stubbing Math.random.
        const origRandom = Math.random;
        let counter = 0;
        Math.random = () => {
            counter += 1;
            // Simple LCG-ish sequence for deterministic noise.
            return ((counter * 9301 + 49297) % 233280) / 233280;
        };
        try {
            // CW 90° mount (display yaw = 90) with 0.03g noise.
            const samples = makeSamples(0, 0, 90, { roll: 0, pitch: 0, yaw: 0 }, 0.03);
            const result = detectBoardAlignment({ ...samples, currentAlignment: { roll: 0, pitch: 0, yaw: 0 } });
            expect(result.error).toBeUndefined();
            expect(result.yaw).toBe(90);
            expect(result.roll).toBe(0);
            expect(result.pitch).toBe(0);
        } finally {
            Math.random = origRandom;
        }
    });
});

describe("detectBoardAlignment - input validation", () => {
    it("errors when flat sample has no gravity reading", () => {
        const result = detectBoardAlignment({
            flatAccel: [0, 0, 0],
            pitchAccel: [0.7, 0, 0.7],
            rollAccel: [0, 0.7, 0.7],
            yawIntegral: -45,
            currentAlignment: { roll: 0, pitch: 0, yaw: 0 },
        });
        expect(result.error).toBe("no_gravity");
    });

    it("errors when the pitch sample shows no horizontal tilt", () => {
        const result = detectBoardAlignment({
            flatAccel: [0, 0, 1],
            pitchAccel: [0, 0, 1],
            rollAccel: [0, 0.7, 0.7],
            yawIntegral: -45,
            currentAlignment: { roll: 0, pitch: 0, yaw: 0 },
        });
        expect(result.error).toBe("no_pitch_tilt");
    });

    it("errors when the roll sample shows no horizontal tilt", () => {
        const result = detectBoardAlignment({
            flatAccel: [0, 0, 1],
            pitchAccel: [-0.7, 0, 0.7],
            rollAccel: [0, 0, 1],
            yawIntegral: -45,
            currentAlignment: { roll: 0, pitch: 0, yaw: 0 },
        });
        expect(result.error).toBe("no_roll_tilt");
    });
});

describe("accelerometer calibration made under another board alignment", () => {
    // The firmware's accel calibration, run with the craft level: the mean reading after the board
    // alignment, minus 1 g on Z, in raw counts. MSP_RAW_IMU then reports reading - offset.
    // makeSamples() reports 1 g as 1, i.e. acc_1G = MSP_RAW_IMU_ACC_SCALE counts.
    function calibrateLevel(flatAccel: number[]): number[] {
        return [flatAccel[0], flatAccel[1], flatAccel[2] - 1].map((v) => Math.round(v * MSP_RAW_IMU_ACC_SCALE));
    }
    const reported = (sample: number[], offset: number[]) =>
        sample.map((v, i) => v - offset[i] / MSP_RAW_IMU_ACC_SCALE);

    for (const mount of [
        { roll: 180, pitch: 0, yaw: 0 },
        { roll: 90, pitch: 0, yaw: 0 },
        { roll: 0, pitch: 45, yaw: 90 },
    ]) {
        it(`detects roll ${mount.roll}, pitch ${mount.pitch}, yaw ${mount.yaw} once the offset is added back`, () => {
            const currentAlignment = { roll: 0, pitch: 0, yaw: 0 };
            const truth = makeSamples(mount.roll, mount.pitch, mount.yaw, currentAlignment);
            const offset = calibrateLevel(truth.flatAccel);
            const fromFc = {
                ...truth,
                flatAccel: reported(truth.flatAccel, offset),
                pitchAccel: reported(truth.pitchAccel, offset),
                rollAccel: reported(truth.rollAccel, offset),
            };

            // As reported, the level pose reads upright whatever the mount.
            expect(fromFc.flatAccel[2]).toBeCloseTo(1, 3);
            const skewed = detectBoardAlignment({ ...fromFc, currentAlignment });
            expect(skewed.error === undefined && sameBoardRotation(skewed as EulerAngles, mount)).toBe(false);

            const restored = {
                ...fromFc,
                flatAccel: withoutAccCalibration(fromFc.flatAccel, offset),
                pitchAccel: withoutAccCalibration(fromFc.pitchAccel, offset),
                rollAccel: withoutAccCalibration(fromFc.rollAccel, offset),
            };
            const result = detectBoardAlignment({ ...restored, currentAlignment });
            expect(result.error).toBeUndefined();
            expect(sameBoardRotation(result as EulerAngles, mount)).toBe(true);
        });
    }
});

describe("parseAccCalibration", () => {
    it("reads x, y, z from the CLI value", () => {
        expect(parseAccCalibration("12,-34,-4096,1")).toEqual([12, -34, -4096]);
        expect(parseAccCalibration(" 0, 0, 0, 0 ")).toEqual([0, 0, 0]);
    });

    it("rejects a missing or malformed value", () => {
        expect(parseAccCalibration(null)).toBeNull();
        expect(parseAccCalibration("1,2")).toBeNull();
        expect(parseAccCalibration("a,b,c,d")).toBeNull();
    });
});
