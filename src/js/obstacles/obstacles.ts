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
 * Ground obstacles near a location, from OpenStreetMap through the preflight service's
 * /v1/obstacles. OpenStreetMap data is ODbL; the UI shows the credit the service returns.
 */

import type { ObstacleKind } from "../PreflightApi";

export type { ObstacleKind } from "../PreflightApi";

export interface Obstacle {
    /** OSM element, e.g. "way/123" */
    id: string;
    kind: ObstacleKind;
    name: string | null;
    /** Distance from the search location to the nearest point of the obstacle, in metres. */
    distance: number;
    /** Height above ground in metres, when tagged. */
    height: number | null;
    /** Power line voltage in volts, when tagged. */
    voltage: number | null;
}

const OBSTACLE_KINDS: readonly string[] = ["powerLine", "windTurbine", "mast", "aerialway"] satisfies ObstacleKind[];

/** Whether a kind from the service is one this app knows how to show. */
export function isObstacleKind(kind: unknown): kind is ObstacleKind {
    return typeof kind === "string" && OBSTACLE_KINDS.includes(kind);
}

/** Search radius around the launch point, in metres. */
export const OBSTACLE_RADIUS_M = 500;

/** Format a voltage: volts below 1 kV, otherwise kilovolts with at most one decimal. */
export function formatVoltage(volts: number): string {
    return volts < 1000 ? `${Math.round(volts)} V` : `${Number((volts / 1000).toFixed(1))} kV`;
}
