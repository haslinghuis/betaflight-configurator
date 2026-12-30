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

import { computed } from "vue";
import { FEET_PER_MILE, FEET_TO_METERS, KNOTS_TO_KMH, KNOTS_TO_MPH, METERS_PER_MILE } from "../js/flight_plan_limits";
import { useDisplayUnits, type DisplayUnitSystem } from "./useDisplayUnits";

const { unitSystem, usesMetricLength, isMetric } = useDisplayUnits();

const altitudeUnit = computed(() => (usesMetricLength.value ? "m" : "ft"));
const speedUnit = computed(() => (isMetric.value ? "km/h" : "mph"));

export function altitudeToUnit(feet: number, system: DisplayUnitSystem): number {
    return system === "imperial" ? feet : feet * FEET_TO_METERS;
}

export function altitudeFromUnit(value: number, system: DisplayUnitSystem): number {
    return system === "imperial" ? value : value / FEET_TO_METERS;
}

export function speedToUnit(knots: number, system: DisplayUnitSystem): number {
    return knots * (system === "metric" ? KNOTS_TO_KMH : KNOTS_TO_MPH);
}

export function speedFromUnit(value: number, system: DisplayUnitSystem): number {
    return value / (system === "metric" ? KNOTS_TO_KMH : KNOTS_TO_MPH);
}

function altitudeToDisplay(feet: number): number {
    return altitudeToUnit(feet, unitSystem.value);
}

function altitudeFromDisplay(value: number): number {
    return altitudeFromUnit(value, unitSystem.value);
}

function speedToDisplay(knots: number): number {
    return speedToUnit(knots, unitSystem.value);
}

function speedFromDisplay(value: number): number {
    return speedFromUnit(value, unitSystem.value);
}

function formatAltitude(feet: number): string {
    return `${Math.round(altitudeToDisplay(feet))} ${altitudeUnit.value}`;
}

function formatSpeed(knots: number): string {
    return `${Number(speedToDisplay(knots).toFixed(1))} ${speedUnit.value}`;
}

function formatDistance(meters: number): string {
    if (!usesMetricLength.value) {
        const feet = meters / FEET_TO_METERS;
        return feet < FEET_PER_MILE ? `${Math.round(feet)} ft` : `${(meters / METERS_PER_MILE).toFixed(2)} mi`;
    }
    if (meters < 1000) return `${Math.round(meters)} m`;
    return `${(meters / 1000).toFixed(2)} km`;
}

/**
 * A duration in minutes as it is shown. One read from a vehicle keeps its resolution of 0.1 s in storage;
 * at most two decimals of a minute are shown.
 */
export function roundMinutes(minutes: number): number {
    return Number(minutes.toFixed(2));
}

export function useFlightPlanUnits() {
    return {
        unitSystem,
        altitudeUnit,
        speedUnit,
        altitudeToDisplay,
        altitudeFromDisplay,
        speedToDisplay,
        speedFromDisplay,
        formatAltitude,
        formatSpeed,
        formatDistance,
    };
}
