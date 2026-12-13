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
import { conditionEmoji, conditionMessage } from "../../src/js/weatherConditions";

describe("weather conditions", () => {
    it("describes each known condition", () => {
        expect(conditionMessage("thunderstormHeavyHail")).toBe("preflightWmoThunderstormHeavyHail");
        expect(conditionEmoji("clearSky")).toBe("\u2600");
    });

    it("falls back to unknown for a condition the app doesn't know", () => {
        expect(conditionMessage("volcanicAsh")).toBe("preflightLevelUnknown");
        expect(conditionMessage("toString")).toBe("preflightLevelUnknown");
        expect(conditionMessage(undefined)).toBe("preflightLevelUnknown");
        expect(conditionEmoji("volcanicAsh")).toBe(conditionEmoji("unknown"));
    });
});
