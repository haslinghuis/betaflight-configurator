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

import { preflightApi } from "../PreflightApi";

/**
 * Terrain around the launch point: how high it rises, and where it blocks line of sight.
 *
 * Source:    the preflight service's /v1/terrain, which samples Copernicus GLO-90 (90 m resolution).
 *            It is a surface model, so it partly includes forest canopy and buildings, but not
 *            masts or wires.
 *
 * The terrain is sampled along rays from the launch point. Earth curvature is ignored: it lowers
 * the terrain by about 0.3 m at 2 km.
 */

/** Number of rays, evenly spaced from north. */
export const TERRAIN_BEARINGS = 16;
/** Length of each ray, in metres. */
export const TERRAIN_RADIUS_M = 2_000;
/** Samples along each ray, evenly spaced out to the radius. */
export const TERRAIN_RINGS = 12;
/** Height of the pilot's eyes (or ground station antenna) above the launch point, in metres. */
export const EYE_HEIGHT_M = 1.7;
/**
 * Margin above the highest terrain for the GPS Rescue return altitude, in metres. The terrain
 * model misses masts and wires and averages peaks over a 90 m cell.
 */
export const TERRAIN_CLEARANCE_M = 30;

export interface TerrainProfile {
    /** Terrain elevation at the launch point, in metres above mean sea level. */
    launch: number;
    /** Distance of each sample along a ray, in metres. */
    distances: number[];
    /** Terrain elevation in metres AMSL, per ray (clockwise from north), per distance. */
    rays: number[][];
    /** Credit for the elevation data. */
    attribution?: string;
}

export interface TerrainRay {
    /** Degrees clockwise from north. */
    bearing: number;
    /** Highest terrain along the ray, in metres above the launch point. */
    highestRise: number;
    /** Distance of the highest terrain, in metres. */
    highestDistance: number;
    /**
     * How far the aircraft stays in line of sight along this ray, in metres; equal to the ray
     * length when it is never blocked.
     */
    visibleRange: number;
    /** Whether terrain blocks line of sight anywhere along the ray. */
    blocked: boolean;
}

export interface TerrainAnalysis {
    rays: TerrainRay[];
    /** The ray with the highest terrain. */
    highest: TerrainRay;
    /** Lowest GPS Rescue return altitude that clears the terrain, in metres above launch. */
    minReturnAltitude: number;
}

/** Bearing of each ray, in degrees clockwise from north. */
export function rayBearings(): number[] {
    return Array.from({ length: TERRAIN_BEARINGS }, (_, i) => (i * 360) / TERRAIN_BEARINGS);
}

/**
 * Fetch the terrain around a location from the preflight service.
 * @param reload  bypass the HTTP cache, e.g. for a retry.
 */
export async function fetchTerrain(lat: number, lon: number, reload = false): Promise<TerrainProfile> {
    const report = await preflightApi.terrain(lat, lon, reload);
    const valid = (values: unknown, length: number) =>
        Array.isArray(values) && values.length === length && values.every((value) => Number.isFinite(value));
    if (
        !Number.isFinite(report?.launch) ||
        !valid(report.distances, TERRAIN_RINGS) ||
        Math.abs(report.distances[TERRAIN_RINGS - 1] - TERRAIN_RADIUS_M) > 1 ||
        !Array.isArray(report.rays) ||
        report.rays.length !== TERRAIN_BEARINGS ||
        !report.rays.every((ray) => valid(ray, TERRAIN_RINGS))
    ) {
        throw new TypeError("Unexpected response from the terrain server");
    }
    return { launch: report.launch, distances: report.distances, rays: report.rays, attribution: report.attribution };
}

/**
 * How far along a ray an aircraft at `flightHeight` metres above launch stays in line of sight
 * from the pilot. The sight line to the aircraft at each sample must pass above every sample
 * before it, and the aircraft must be above the terrain under it. Once blocked, the sight line
 * to any farther point at the same height is flatter, so it stays blocked.
 */
function visibleRange(rises: number[], distances: number[], flightHeight: number): number {
    for (let i = 0; i < rises.length; i++) {
        if (rises[i] >= flightHeight) {
            return i === 0 ? 0 : distances[i - 1];
        }
        const slope = (flightHeight - EYE_HEIGHT_M) / distances[i];
        for (let j = 0; j < i; j++) {
            if (rises[j] >= EYE_HEIGHT_M + slope * distances[j]) {
                return i === 0 ? 0 : distances[i - 1];
            }
        }
    }
    return distances.at(-1) ?? 0;
}

/**
 * Analyse the terrain for an aircraft flying `flightHeight` metres above the launch point.
 */
export function analyseTerrain(profile: TerrainProfile, flightHeight: number): TerrainAnalysis {
    const bearings = rayBearings();
    const rays = profile.rays.map((elevations, i): TerrainRay => {
        const rises = elevations.map((elevation) => elevation - profile.launch);
        let highestIndex = 0;
        rises.forEach((rise, j) => {
            if (rise > rises[highestIndex]) {
                highestIndex = j;
            }
        });
        const range = visibleRange(rises, profile.distances, flightHeight);
        return {
            bearing: bearings[i],
            highestRise: rises[highestIndex],
            highestDistance: profile.distances[highestIndex],
            visibleRange: range,
            blocked: range < (profile.distances.at(-1) ?? 0),
        };
    });
    const highest = rays.reduce((best, ray) => (ray.highestRise > best.highestRise ? ray : best), rays[0]);
    // Round up to 10 m, a setting a pilot would actually enter.
    const minReturnAltitude = Math.ceil((Math.max(0, highest.highestRise) + TERRAIN_CLEARANCE_M) / 10) * 10;
    return { rays, highest, minReturnAltitude };
}
