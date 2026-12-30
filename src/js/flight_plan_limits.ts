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

/*
 * A flight plan's units, limits and kinds of waypoint. The Flight Plan tab keeps feet, knots and minutes; the firmware
 * stores centimetres, cm/s and deciseconds; the user sees feet or metres, and mph or km/h.
 */

export const FEET_TO_CM = 30.48;
export const FEET_TO_METERS = 0.3048;
export const KNOTS_TO_KMH = 1.852;
export const KNOTS_TO_MPH = 1.150779448;
export const KNOTS_TO_CMS = 51.4444;
export const MINUTES_TO_DECISECONDS = 600;
export const METERS_TO_NAUTICAL_MILES = 1 / 1852;
export const FEET_PER_MILE = 5280;
export const METERS_PER_MILE = 1609.344;

/** The firmware stores a waypoint's speed, duration and vertical rate as uint16_t. */
export const UINT16_MAX = 0xffff;

/**
 * The lowest altitude a waypoint can have, in feet AMSL: below the lowest land on Earth. The flight
 * controller stores negative altitudes, and land below sea level is flown over too.
 */
export const MIN_ALTITUDE_FT = -1500;
export const MAX_ALTITUDE_FT = 50000;
export const MAX_SPEED_KTS = 500;
/** A duration is stored in deciseconds: about 109 minutes. */
export const MAX_DURATION_MIN = UINT16_MAX / MINUTES_TO_DECISECONDS;
/** What a new waypoint starts with, in the stored units. */
export const DEFAULT_ALTITUDE_FT = 400;
export const DEFAULT_SPEED_KTS = 10;

/**
 * Waypoint types that change how the next leg is flown and fly none themselves: they have no position
 * (flight_plan_nav.c drains them onto the next positional waypoint).
 */
const MODIFIER_TYPES: ReadonlySet<string> = new Set(["alt_change", "delay", "yaw_rate"]);
export const isModifierWaypointType = (type: string | undefined): boolean =>
    type !== undefined && MODIFIER_TYPES.has(type);

/**
 * The kinds of waypoint and of hold pattern, each with the key of its name, in the order they are offered.
 * The firmware's CLI names them the same in capitals.
 */
export const WAYPOINT_TYPE_KEYS: Readonly<Record<string, string | undefined>> = {
    flyover: "flightPlanTypeFlyover",
    flyby: "flightPlanTypeFlyby",
    hold: "flightPlanTypeHold",
    land: "flightPlanTypeLand",
    takeoff: "flightPlanTypeTakeoff",
    alt_change: "flightPlanTypeAltChange",
    delay: "flightPlanTypeDelay",
    yaw_rate: "flightPlanTypeYawRate",
    rtl: "flightPlanTypeRtl",
};
export const WAYPOINT_PATTERN_KEYS: Readonly<Record<string, string | undefined>> = {
    none: "flightPlanPatternNone",
    figure8: "flightPlanPatternFigure8",
    orbit: "flightPlanPatternOrbit",
};

/** Unit symbols of a duration. Like the app's other unit symbols (ft, m, kn), they are not translated. */
export const MINUTES_UNIT = "min";
export const HOURS_UNIT = "h";

/** A position is stored and sent with 7 decimals of a degree, and shown with as many. */
export const COORDINATE_DECIMALS = 7;
/** For a number field that holds a latitude or longitude: without it the field keeps 3 decimals. */
export const COORDINATE_FORMAT = { maximumFractionDigits: COORDINATE_DECIMALS, useGrouping: false };
