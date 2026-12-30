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
    allowedTabsForBuildOptions,
    DEFAULT_ALLOWED_FC_TABS_WHEN_CONNECTED,
    DEFAULT_ALLOWED_TABS,
    DEFAULT_ALLOWED_TABS_WHEN_DISCONNECTED,
} from "../../src/stores/navigation";
import { VueTabComponents } from "../../src/js/vue_tab_registry";

describe("allowedTabsForBuildOptions", () => {
    it.each([
        ["both options", ["USE_FLIGHT_PLAN", "USE_TELEMETRY_MAVLINK"], true],
        ["the flight plan only", ["USE_FLIGHT_PLAN"], true],
        ["MAVLink telemetry only", ["USE_TELEMETRY_MAVLINK"], true],
        ["neither", ["USE_GPS"], false],
        ["only the MAVLink receiver protocol", ["USE_SERIALRX_MAVLINK"], false],
        ["only MAVLink ground station control", ["USE_MAVLINK_GCS_CONTROL"], false],
    ])("allows the flight plan tab as the build has it: %s", (_name, buildOptions, expected) => {
        expect(allowedTabsForBuildOptions(buildOptions).includes("flight_plan")).toBe(expected);
    });

    it("lists the flight plan tab once when both options are present", () => {
        const tabs = allowedTabsForBuildOptions(["USE_FLIGHT_PLAN", "USE_TELEMETRY_MAVLINK"]);
        expect(tabs.filter((tab) => tab === "flight_plan")).toHaveLength(1);
    });

    it("keeps the tabs every flight controller gets, and the other optional ones", () => {
        const tabs = allowedTabsForBuildOptions(["USE_GPS", "USE_WING"]);
        expect(tabs).toEqual(expect.arrayContaining([...DEFAULT_ALLOWED_TABS, "gps", "servos"]));
        expect(tabs).not.toContain("osd");
    });
});

describe("the removed MAVLink tab", () => {
    it("is in no tab list and has no component", () => {
        const lists = [
            ...DEFAULT_ALLOWED_TABS_WHEN_DISCONNECTED,
            ...DEFAULT_ALLOWED_FC_TABS_WHEN_CONNECTED,
            ...allowedTabsForBuildOptions(["USE_TELEMETRY_MAVLINK", "USE_SERIALRX_MAVLINK"]),
        ];
        expect(lists).not.toContain("mavlink");
        expect(Object.keys(VueTabComponents)).not.toContain("mavlink");
    });

    it("leaves the flight plan tab usable without a flight controller, for a MAVLink link alone", () => {
        expect(DEFAULT_ALLOWED_TABS_WHEN_DISCONNECTED).toContain("flight_plan");
    });
});
