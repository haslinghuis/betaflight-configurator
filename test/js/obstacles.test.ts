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
import { formatVoltage } from "../../src/js/obstacles/obstacles";

describe("formatVoltage", () => {
    it.each([
        [400, "400 V"],
        [999, "999 V"],
        [1500, "1.5 kV"],
        [10000, "10 kV"],
        [380000, "380 kV"],
    ])("formats %i V as %s", (volts, text) => {
        expect(formatVoltage(volts)).toBe(text);
    });
});
