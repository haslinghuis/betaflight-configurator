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

import type { WeatherCondition } from "./PreflightApi";

const SUN = "\u2600";
const CLOUD = "\u26C5";
const FOG = "\uD83C\uDF2B";
const RAIN = "\uD83C\uDF27";
const SNOW = "\u2744";
const SHOWERS = "\uD83C\uDF26";
const STORM = "\u26A1";

const UNKNOWN = { key: "preflightLevelUnknown", emoji: CLOUD };

/** Message key and emoji for each condition the preflight service reports. */
const CONDITIONS: Record<WeatherCondition, { key: string; emoji: string }> = {
    unknown: UNKNOWN,
    clearSky: { key: "preflightWmoClearSky", emoji: SUN },
    mainlyClear: { key: "preflightWmoMainlyClear", emoji: CLOUD },
    partlyCloudy: { key: "preflightWmoPartlyCloudy", emoji: CLOUD },
    overcast: { key: "preflightWmoOvercast", emoji: CLOUD },
    fog: { key: "preflightWmoFog", emoji: FOG },
    rimeFog: { key: "preflightWmoRimeFog", emoji: FOG },
    lightDrizzle: { key: "preflightWmoLightDrizzle", emoji: RAIN },
    moderateDrizzle: { key: "preflightWmoModerateDrizzle", emoji: RAIN },
    denseDrizzle: { key: "preflightWmoDenseDrizzle", emoji: RAIN },
    lightFreezingDrizzle: { key: "preflightWmoLightFreezingDrizzle", emoji: RAIN },
    denseFreezingDrizzle: { key: "preflightWmoDenseFreezingDrizzle", emoji: RAIN },
    slightRain: { key: "preflightWmoSlightRain", emoji: RAIN },
    moderateRain: { key: "preflightWmoModerateRain", emoji: RAIN },
    heavyRain: { key: "preflightWmoHeavyRain", emoji: RAIN },
    lightFreezingRain: { key: "preflightWmoLightFreezingRain", emoji: RAIN },
    heavyFreezingRain: { key: "preflightWmoHeavyFreezingRain", emoji: RAIN },
    slightSnow: { key: "preflightWmoSlightSnow", emoji: SNOW },
    moderateSnow: { key: "preflightWmoModerateSnow", emoji: SNOW },
    heavySnow: { key: "preflightWmoHeavySnow", emoji: SNOW },
    snowGrains: { key: "preflightWmoSnowGrains", emoji: SNOW },
    slightRainShowers: { key: "preflightWmoSlightRainShowers", emoji: SHOWERS },
    moderateRainShowers: { key: "preflightWmoModerateRainShowers", emoji: SHOWERS },
    violentRainShowers: { key: "preflightWmoViolentRainShowers", emoji: SHOWERS },
    slightSnowShowers: { key: "preflightWmoSlightSnowShowers", emoji: SNOW },
    heavySnowShowers: { key: "preflightWmoHeavySnowShowers", emoji: SNOW },
    thunderstorm: { key: "preflightWmoThunderstorm", emoji: STORM },
    thunderstormSlightHail: { key: "preflightWmoThunderstormSlightHail", emoji: STORM },
    thunderstormHeavyHail: { key: "preflightWmoThunderstormHeavyHail", emoji: STORM },
};

/** A condition from the service, or unknown for any value this app doesn't know yet. */
function lookup(condition: string | undefined): { key: string; emoji: string } {
    return condition !== undefined && Object.hasOwn(CONDITIONS, condition)
        ? CONDITIONS[condition as WeatherCondition]
        : UNKNOWN;
}

/** The message key describing a weather condition. */
export function conditionMessage(condition: string | undefined): string {
    return lookup(condition).key;
}

/** The emoji showing a weather condition. */
export function conditionEmoji(condition: string | undefined): string {
    return lookup(condition).emoji;
}
