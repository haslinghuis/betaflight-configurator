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

import { afterEach, describe, expect, it, vi } from "vitest";
import {
    EYE_HEIGHT_M,
    TERRAIN_BEARINGS,
    TERRAIN_RADIUS_M,
    TERRAIN_RINGS,
    analyseTerrain,
    fetchTerrain,
    type TerrainProfile,
} from "../../src/js/terrain/terrain";

const LAUNCH = 100;

/** Distance of each sample along a ray, in metres, as the service spaces them. */
function sampleDistances(): number[] {
    return Array.from({ length: TERRAIN_RINGS }, (_, i) => ((i + 1) * TERRAIN_RADIUS_M) / TERRAIN_RINGS);
}

/** A profile with every ray flat at the launch elevation, except the given overrides. */
function profile(overrides: Record<number, number[]> = {}): TerrainProfile {
    const rays = Array.from(
        { length: TERRAIN_BEARINGS },
        (_, i) => overrides[i] ?? Array.from({ length: TERRAIN_RINGS }, () => LAUNCH),
    );
    return { launch: LAUNCH, distances: sampleDistances(), rays };
}

/** A ray at the launch elevation with one sample raised by `rise` metres. */
function rayWith(index: number, rise: number): number[] {
    return Array.from({ length: TERRAIN_RINGS }, (_, i) => (i === index ? LAUNCH + rise : LAUNCH));
}

describe("fetchTerrain", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    const rays = () =>
        Array.from({ length: TERRAIN_BEARINGS }, (_, i) =>
            Array.from({ length: TERRAIN_RINGS }, (_, j) => i * TERRAIN_RINGS + j),
        );

    function stubService(body: unknown, status = 200) {
        const fetchMock = vi.fn(async (_input: RequestInfo | URL) => new Response(JSON.stringify(body), { status }));
        vi.stubGlobal("fetch", fetchMock);
        return fetchMock;
    }

    it("asks the preflight service once for the whole profile", async () => {
        const fetchMock = stubService({
            launch: 12.5,
            bearings: [],
            distances: sampleDistances(),
            rays: rays(),
            attribution: "Copernicus DEM GLO-90",
        });

        const result = await fetchTerrain(52, 5);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(String(fetchMock.mock.calls[0][0])).toBe(
            "https://preflight.betaflight.com/v1/terrain?lat=52.00000&lon=5.00000",
        );
        expect(result).toEqual({
            launch: 12.5,
            distances: sampleDistances(),
            rays: rays(),
            attribution: "Copernicus DEM GLO-90",
        });
    });

    it("rejects a profile of the wrong shape", async () => {
        stubService({ launch: 1, distances: sampleDistances(), rays: rays().slice(1), attribution: "" });
        await expect(fetchTerrain(52, 5)).rejects.toThrow("Unexpected response");

        const broken = rays();
        broken[3][4] = Number.NaN;
        stubService({ launch: 1, distances: sampleDistances(), rays: broken, attribution: "" });
        await expect(fetchTerrain(52, 5)).rejects.toThrow("Unexpected response");
    });

    it("rejects a profile that stops short of the radius it is judged to", async () => {
        const short = sampleDistances().map((distance) => distance / 2);
        stubService({ launch: 1, distances: short, rays: rays(), attribution: "" });
        await expect(fetchTerrain(52, 5)).rejects.toThrow("Unexpected response");
    });

    it("reports the service's error", async () => {
        stubService({ error: "Elevation unavailable." }, 503);
        await expect(fetchTerrain(52, 5)).rejects.toThrow("Elevation unavailable.");
    });
});

describe("analyseTerrain", () => {
    const distances = sampleDistances();

    it("sees every direction over flat ground", () => {
        const analysis = analyseTerrain(profile(), 120);
        expect(analysis.rays.every((ray) => !ray.blocked)).toBe(true);
        expect(analysis.rays[0].visibleRange).toBe(TERRAIN_RADIUS_M);
        expect(analysis.highest.highestRise).toBe(0);
        expect(analysis.minReturnAltitude).toBe(30);
    });

    it("loses sight behind a ridge, not in front of it", () => {
        // A 60 m ridge at the 3rd sample (500 m) on the east ray, flight height 120 m.
        const analysis = analyseTerrain(profile({ 4: rayWith(2, 60) }), 120);
        const east = analysis.rays[4];
        expect(east.bearing).toBe(90);
        expect(east.blocked).toBe(true);
        // The sight line to an aircraft at sample i passes the ridge at height
        // EYE + (120 - EYE) * 500 / d_i, which drops below 60 m once d_i > ~1000 m.
        const limit = (500 * (120 - EYE_HEIGHT_M)) / (60 - EYE_HEIGHT_M);
        const expected = distances.filter((d) => d <= limit).at(-1);
        expect(east.visibleRange).toBe(expected);
        expect(analysis.rays.filter((ray) => ray.blocked)).toHaveLength(1);
    });

    it("stops the range at terrain higher than the flight height", () => {
        const analysis = analyseTerrain(profile({ 8: rayWith(0, 150) }), 120);
        expect(analysis.rays[8].visibleRange).toBe(0);
        expect(analysis.highest).toMatchObject({ bearing: 180, highestRise: 150, highestDistance: distances[0] });
        expect(analysis.minReturnAltitude).toBe(180);
    });

    it("rounds the return altitude up to 10 m above the highest terrain plus margin", () => {
        expect(analyseTerrain(profile({ 2: rayWith(5, 41) }), 120).minReturnAltitude).toBe(80);
    });

    it("ignores terrain below the launch point for the return altitude", () => {
        const analysis = analyseTerrain(profile({ 0: rayWith(3, -50) }), 120);
        expect(analysis.minReturnAltitude).toBe(30);
    });
});
