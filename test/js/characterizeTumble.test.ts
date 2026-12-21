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

/**
 * characterizeTumble oracle:
 *  (a) recovers a planted alignment from a synthetic tilt-diverse tumble
 *  (b) refuses a planar (level-only) sample set via check3DCoverage gate
 *
 * Convention: matches magTiltAlign.js (FLU world: gravity=[0,0,-1], field=[cos I,0,-sin I]).
 * Uses seeded mulberry32 PRNG — never Math.random.
 */
import { describe, expect, it } from "vitest";
import {
    eulerToMatrix,
    mat3mul,
    mat3mulVec,
    mat3transpose,
    ALIGNMENT_MATRICES,
    type Mat3,
} from "../../src/js/utils/magAlignment";
import { boardMatrixOf } from "../../src/js/utils/boardAlignment";
import { characterizeTumble, type TumbleSample } from "../../src/js/utils/magCharacterizationCompute";

function mulberry32(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const DEG = Math.PI / 180;

function clamp(v: number, lo: number, hi: number): number {
    if (v < lo) {
        return lo;
    }
    if (v > hi) {
        return hi;
    }
    return v;
}

function det3(m: Mat3): number {
    return (
        m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
        m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
        m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
    );
}

function rotationAngleDeg(A: Mat3, B: Mat3): number {
    const M = mat3mul(mat3transpose(A), B);
    const tr = M[0][0] + M[1][1] + M[2][2];
    return Math.acos(clamp((tr - 1) / 2, -1, 1)) / DEG;
}

/**
 * Generate a tilt-diverse synthetic tumble in the SAME convention as magTiltAlign.js:
 * world: gravity down = [0,0,-1], field at inclination I = [cos I, 0, -sin I].
 * For each body orientation R_i we rotate into the body frame, recover roll/pitch
 * from the gravity vector (matching gravityInBody), and the sensor reads
 * raw = R_cur · (R_alignT · field_body) in current-alignment frame.
 */
function generateTumble(
    rng: () => number,
    { R_plant, inclDeg, numSamples = 400 }: { R_plant: Mat3; inclDeg: number; numSamples?: number },
): TumbleSample[] {
    const I = inclDeg * DEG;
    const gWorld = [0, 0, -1];
    const fWorld = [Math.cos(I), 0, -Math.sin(I)];
    const R_plantT = mat3transpose(R_plant);
    const samples: TumbleSample[] = [];

    for (let i = 0; i < numSamples; i++) {
        // Random body orientation with tilt diversity
        const roll = (rng() - 0.5) * 120;
        const pitch = (rng() - 0.5) * 120;
        const yaw = rng() * 360;

        const Ri = eulerToMatrix(roll, pitch, yaw);
        // Gravity and field in body frame
        const gBody = mat3mulVec(Ri, gWorld);
        let fBody = mat3mulVec(Ri, fWorld);
        // Small noise
        fBody = fBody.map((c: number) => c + (rng() - 0.5) * 0.02);

        // Recover the roll/pitch that gravityInBody would produce
        const p = Math.asin(clamp(gBody[0], -1, 1)) / DEG;
        const r = Math.atan2(-gBody[1], -gBody[2]) / DEG;

        // Field in sensor frame: R_plantT · fBody
        const fSensor = mat3mulVec(R_plantT, fBody);

        // In guided mode collection, the current alignment is applied (identity here),
        // so the streamed values = fSensor (currentMatrix = identity).
        samples.push({
            x: fSensor[0],
            y: fSensor[1],
            z: fSensor[2],
            roll: r,
            pitch: p,
        });
    }
    return samples;
}

describe("characterizeTumble — synthetic oracle", () => {
    const rng = mulberry32(42);

    // Plant a known mount: 30° yaw rotation about Z (CW30 preset)
    const R_plant = eulerToMatrix(0, 0, 30);

    it("recovers a planted mount rotation from a tilt-diverse tumble", () => {
        const samples = generateTumble(rng, {
            R_plant,
            inclDeg: 71,
            numSamples: 400,
        });

        const result = characterizeTumble({
            samples,
            currentMatrix: [
                [1, 0, 0],
                [0, 1, 0],
                [0, 0, 1],
            ],
            inclinationRad: 71 * DEG,
        });

        expect(result.ok).toBe(true);
        // Narrow the discriminated union so the success fields are readable without assertions.
        if (!result.ok) {
            throw new Error(`expected a successful characterization, got: ${result.error}`);
        }
        expect(result.preset).toBeGreaterThanOrEqual(1);
        expect(result.preset).toBeLessThanOrEqual(9);
        expect(result.offsets).toBeDefined();
        expect(Number.isFinite(result.offsets.x)).toBe(true);

        // Recovered alignment matrix
        const recovered =
            result.preset === 9
                ? eulerToMatrix(result.euler_zyx_deg.roll, result.euler_zyx_deg.pitch, result.euler_zyx_deg.yaw)
                : ALIGNMENT_MATRICES[result.preset];

        // det = +1 (proper rotation)
        expect(Math.abs(det3(recovered) - 1)).toBeLessThan(0.01);

        // Recovered alignment within a few degrees of R_plant
        const errDeg = rotationAngleDeg(recovered, R_plant);
        expect(errDeg).toBeLessThan(15);
    });

    it("accepts a full tumble whose hard-iron bias is larger than the field", () => {
        // An uncalibrated board: mag_calibration is zero, so the raw readings carry the whole bias.
        // Field ~480 counts, bias ~930: before the coverage gate measured from the fitted center,
        // this was refused as "too planar" and Finish calibration appeared to do nothing.
        const bias = { x: -90, y: 200, z: 900 };
        const samples = generateTumble(mulberry32(7), {
            R_plant: eulerToMatrix(0, 0, 0),
            inclDeg: 67,
            numSamples: 600,
        }).map((s) => ({ ...s, x: s.x * 480 + bias.x, y: s.y * 480 + bias.y, z: s.z * 480 + bias.z }));

        const result = characterizeTumble({
            samples,
            currentMatrix: [
                [1, 0, 0],
                [0, 1, 0],
                [0, 0, 1],
            ],
            inclinationRad: 67 * DEG,
        });

        if (!result.ok) {
            throw new Error(`expected the biased tumble to be characterized, got: ${result.error}`);
        }
        expect(result.preset).toBe(1);
        expect(Math.abs(result.offsets.x - bias.x)).toBeLessThan(15);
        expect(Math.abs(result.offsets.y - bias.y)).toBeLessThan(15);
        expect(Math.abs(result.offsets.z - bias.z)).toBeLessThan(15);
    });

    it("still refuses a level-only sample set with a large bias", () => {
        const I = 67 * DEG;
        const fWorld = [Math.cos(I), 0, -Math.sin(I)];
        const samples: TumbleSample[] = [];
        for (let i = 0; i < 200; i++) {
            const fBody = mat3mulVec(eulerToMatrix(0, 0, (i / 200) * 360), fWorld);
            samples.push({
                x: fBody[0] * 480 - 90,
                y: fBody[1] * 480 + 200,
                z: fBody[2] * 480 + 900,
                roll: 0,
                pitch: 0,
            });
        }

        const result = characterizeTumble({
            samples,
            currentMatrix: [
                [1, 0, 0],
                [0, 1, 0],
                [0, 0, 1],
            ],
            inclinationRad: I,
        });

        expect(result.ok).toBe(false);
    });

    it("refuses a planar (level-only) sample set", () => {
        const I = 71 * DEG;
        const fWorld = [Math.cos(I), 0, -Math.sin(I)];
        const R_plantT = mat3transpose(R_plant);
        const samples: TumbleSample[] = [];

        // Level poses: roll=0, pitch=0, varying yaw only
        for (let i = 0; i < 200; i++) {
            const yaw = (i / 200) * 360;
            const Ri = eulerToMatrix(0, 0, yaw);
            const fBody = mat3mulVec(Ri, fWorld);
            const fSensor = mat3mulVec(R_plantT, fBody);
            samples.push({
                x: fSensor[0],
                y: fSensor[1],
                z: fSensor[2],
                roll: 0,
                pitch: 0,
            });
        }

        const result = characterizeTumble({
            samples,
            currentMatrix: [
                [1, 0, 0],
                [0, 1, 0],
                [0, 0, 1],
            ],
            inclinationRad: I,
        });

        expect(result.ok).toBe(false);
        // Narrow to the failure branch so `error` is readable.
        if (result.ok) {
            throw new Error("expected the planar sample set to be refused");
        }
        expect(result.error).toBeDefined();
    });
});

/** Firmware buildRotationMatrix() (common/vector.c), angles in degrees. */
function firmwareBuildRotationMatrix(rollDeg: number, pitchDeg: number, yawDeg: number): Mat3 {
    const [sx, cx] = [Math.sin(rollDeg * DEG), Math.cos(rollDeg * DEG)];
    const [sy, cy] = [Math.sin(pitchDeg * DEG), Math.cos(pitchDeg * DEG)];
    const [sz, cz] = [Math.sin(yawDeg * DEG), Math.cos(yawDeg * DEG)];
    return [
        [cz * cy, -cy * sz, sy],
        [sz * cx + sx * cz * sy, cz * cx - sx * sz * sy, -sx * cy],
        [sx * sz - cz * cx * sy, sx * cz + sz * cx * sy, cy * cx],
    ];
}

describe("boardMatrixOf", () => {
    it("matches the firmware alignBoard() (transposed buildRotationMatrix)", () => {
        const rng = mulberry32(3);
        for (let i = 0; i < 20; i++) {
            const a = { roll: (rng() - 0.5) * 360, pitch: (rng() - 0.5) * 180, yaw: rng() * 360 };
            const expected = mat3transpose(firmwareBuildRotationMatrix(a.roll, a.pitch, a.yaw));
            const actual = boardMatrixOf(a);
            for (let r = 0; r < 3; r++) {
                for (let c = 0; c < 3; c++) {
                    expect(actual[r][c]).toBeCloseTo(expected[r][c], 9);
                }
            }
        }
    });

    it("treats board yaw 90 like the CW90 preset and a missing alignment as identity", () => {
        const b = boardMatrixOf({ roll: 0, pitch: 0, yaw: 90 });
        expect(rotationAngleDeg(b, ALIGNMENT_MATRICES[2])).toBeLessThan(1e-6);
        expect(rotationAngleDeg(boardMatrixOf(null), ALIGNMENT_MATRICES[1])).toBeLessThan(1e-6);
    });
});

describe("characterizeTumble — non-zero board alignment (#5951)", () => {
    const FIELD = 480;
    const BIAS_SENSOR = [-90, 200, 300];

    /**
     * Firmware model: MSP_RAW_IMU = B · R_cur · s (offsets already added back), where
     * s = (B · R_mag)ᵀ · field_body · FIELD + bias, i.e. the physical mount is B · R_mag.
     */
    function captureWithBoard(seed: number, B: Mat3, R_mag: Mat3, R_cur: Mat3, inclDeg: number): TumbleSample[] {
        const R_capture = mat3mul(B, R_cur);
        return generateTumble(mulberry32(seed), { R_plant: mat3mul(B, R_mag), inclDeg, numSamples: 600 }).map((s) => {
            const raw = [s.x * FIELD + BIAS_SENSOR[0], s.y * FIELD + BIAS_SENSOR[1], s.z * FIELD + BIAS_SENSOR[2]];
            const m = mat3mulVec(R_capture, raw);
            return { ...s, x: m[0], y: m[1], z: m[2] };
        });
    }

    const cases: Array<{ name: string; board: { roll: number; pitch: number; yaw: number }; R_cur: Mat3 }> = [
        {
            name: "board yaw 90, captured under CW0",
            board: { roll: 0, pitch: 0, yaw: 90 },
            R_cur: ALIGNMENT_MATRICES[1],
        },
        {
            name: "board yaw 90, captured under CW180FLIP",
            board: { roll: 0, pitch: 0, yaw: 90 },
            R_cur: ALIGNMENT_MATRICES[7],
        },
        {
            name: "board roll 30 / yaw 45, captured under CW90",
            board: { roll: 30, pitch: 0, yaw: 45 },
            R_cur: ALIGNMENT_MATRICES[2],
        },
    ];

    for (const { name, board, R_cur } of cases) {
        it(`recovers a CW180FLIP mag alignment and body-frame offsets: ${name}`, () => {
            const B = boardMatrixOf(board);
            const R_mag = ALIGNMENT_MATRICES[7];
            const samples = captureWithBoard(11, B, R_mag, R_cur, 67);

            const result = characterizeTumble({
                samples,
                currentMatrix: R_cur,
                boardMatrix: B,
                inclinationRad: 67 * DEG,
            });

            if (!result.ok) {
                throw new Error(`expected a successful characterization, got: ${result.error}`);
            }
            // The mag alignment alone: the firmware applies B on top of it.
            expect(result.preset).toBe(7);

            // magZero is subtracted after both alignments: B · R_mag · bias.
            const expected = mat3mulVec(mat3mul(B, R_mag), BIAS_SENSOR);
            expect(Math.abs(result.offsets.x - expected[0])).toBeLessThan(15);
            expect(Math.abs(result.offsets.y - expected[1])).toBeLessThan(15);
            expect(Math.abs(result.offsets.z - expected[2])).toBeLessThan(15);
        });
    }
});
