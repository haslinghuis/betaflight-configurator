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
    buildRainArea,
    buildRainLine,
    buildSeriesPath,
    hoursIntoForecast,
    isDryForecast,
    markerLabelLayout,
    pastHourCount,
    timeAxisMajorTicks,
    windLegend,
    windScale,
    windY,
} from "../../src/js/utils/windForecast";

describe("forecast position", () => {
    const hour = 3_600_000;
    const start = Date.UTC(2026, 6, 1, 12);
    const times = [start, start + hour, start + 2 * hour];

    it("counts hours since the first forecast hour", () => {
        expect(hoursIntoForecast(start, start + 1.75 * hour)).toBe(1.75);
        expect(hoursIntoForecast(start, start - hour)).toBe(-1);
    });

    it("counts only the hours that are over", () => {
        expect(pastHourCount(times, start - hour)).toBe(0);
        expect(pastHourCount(times, start + 1.75 * hour)).toBe(1);
        expect(pastHourCount([], start)).toBe(0);
    });

    it("counts every hour as past once the forecast has run out", () => {
        expect(pastHourCount(times, start + 3 * hour)).toBe(3);
        expect(pastHourCount(times, start + 30 * hour)).toBe(3);
    });
});

describe("timeAxisMajorTicks", () => {
    const labelled = (ticks: boolean[]) => ticks.flatMap((major, i) => (major ? [i] : []));

    it.each([13, 14].flatMap((count) => [200, 280, 600, 1200].map((width) => [count, width])))(
        "labels the ends and keeps labels apart for %i hours on a %ipx axis",
        (count, width) => {
            const labelWidth = 30;
            const hourWidth = width / (count - 1);
            const indices = labelled(timeAxisMajorTicks(count, width, labelWidth));

            expect(indices[0]).toBe(0);
            expect(indices.at(-1)).toBe(count - 1);
            for (let i = 1; i < indices.length; i++) {
                expect((indices[i] - indices[i - 1]) * hourWidth).toBeGreaterThanOrEqual(1.5 * labelWidth);
            }
        },
    );
});

describe("markerLabelLayout", () => {
    const time = (px: number) => ({ px, width: 40 });
    const now = (px: number) => ({ px, width: 24 });

    it("centres labels that fit and leaves them in one row when far apart", () => {
        expect(markerLabelLayout(600, time(300), now(100))).toEqual({
            cursor: "center",
            now: "center",
            nowLowered: false,
        });
    });

    it("hangs a label inward at the axis edges", () => {
        expect(markerLabelLayout(600, time(5), now(595))).toEqual({ cursor: "start", now: "end", nowLowered: false });
    });

    it("lowers Now when the labels would touch, even when the markers are well apart as a percentage", () => {
        // 272px axis, cursor on the first hour and Now at 9.5% (26px): 40px of time label runs under Now
        expect(markerLabelLayout(272, time(0), now(26)).nowLowered).toBe(true);
    });

    it("keeps Now in the same row once the labels clear each other", () => {
        expect(markerLabelLayout(272, time(0), now(60)).nowLowered).toBe(false);
    });

    it("accounts for edge alignment when both markers are near the end", () => {
        expect(markerLabelLayout(272, time(272), now(250)).nowLowered).toBe(true);
    });

    it("has nothing to lower without a Now marker", () => {
        expect(markerLabelLayout(272, time(100), null)).toEqual({ cursor: "center", now: null, nowLowered: false });
    });
});

describe("windScale", () => {
    it("spans the lowest to the highest speed in whole units", () => {
        expect(windScale([3.4, 7.2, 5])).toEqual({ floor: 3, ceiling: 8 });
    });

    it("never goes below 0", () => {
        expect(windScale([-1, 4])).toEqual({ floor: 0, ceiling: 4 });
    });

    it("stays at least 2 units tall for a flat forecast", () => {
        expect(windScale([5, 5, 5])).toEqual({ floor: 5, ceiling: 7 });
    });

    it("ignores missing values and falls back to 0–2 without any", () => {
        expect(windScale([Number.NaN, 6.5, null, 9])).toEqual({ floor: 6, ceiling: 9 });
        expect(windScale([Number.NaN])).toEqual({ floor: 0, ceiling: 2 });
    });
});

describe("windY", () => {
    it("maps the floor and ceiling to the lane's 8% headroom", () => {
        const scale = { floor: 2, ceiling: 6 };
        expect(windY(2, scale)).toBe(92);
        expect(windY(6, scale)).toBe(8);
        expect(windY(4, scale)).toBe(50);
    });
});

describe("buildSeriesPath", () => {
    const y = (value: number) => value;

    it("draws one connected line through every hour", () => {
        expect(buildSeriesPath([10, 20, 30], y)).toBe("M0 10 L50 20 L100 30");
    });

    it("lifts the pen at a gap mid-series instead of drawing across it", () => {
        expect(buildSeriesPath([10, 20, Number.NaN, 40, 50], y)).toBe("M0 10 L25 20 M75 40 L100 50");
    });

    it("draws a single hour as a lone point at the left edge", () => {
        expect(buildSeriesPath([10], y)).toBe("M0 10");
    });

    it("draws nothing without data", () => {
        expect(buildSeriesPath([Number.NaN, Number.NaN], y)).toBe("");
    });
});

describe("rain shapes", () => {
    it("outlines only the stretches with some chance of rain", () => {
        // 0 → 0 is dry, so only the climb into and out of the 40% hour is drawn
        expect(buildRainLine([0, 0, 40, 0, 0])).toBe("M25 100 L50 60 M50 60 L75 100");
    });

    it("draws no outline for an all-dry forecast", () => {
        expect(buildRainLine([0, 0, 0])).toBe("");
    });

    it("closes the area along the bottom edge", () => {
        expect(buildRainArea([0, 50, 100])).toBe("M0 100 L0 100 L50 50 L100 0 L100 100 Z");
    });

    it("splits the area at a missing hour", () => {
        expect(buildRainArea([20, Number.NaN, 40])).toBe("M0 100 L0 80 L0 100 Z M100 100 L100 60 L100 100 Z");
    });

    it("handles a single hour", () => {
        expect(buildRainLine([30])).toBe("");
        expect(buildRainArea([30])).toBe("M0 100 L0 70 L0 100 Z");
    });
});

describe("isDryForecast", () => {
    it("is dry when every hour is 0%", () => {
        expect(isDryForecast([0, 0, 0])).toBe(true);
    });

    it("is not dry when an hour's reading is missing", () => {
        expect(isDryForecast([0, null, 0])).toBe(false);
        expect(isDryForecast([0, Number.NaN, 0])).toBe(false);
    });

    it("is not dry with any chance of rain", () => {
        expect(isDryForecast([0, 5, 0])).toBe(false);
    });

    it("is not dry when nothing is known", () => {
        expect(isDryForecast([])).toBe(false);
        expect(isDryForecast([Number.NaN])).toBe(false);
    });
});

describe("windLegend", () => {
    it("merges ratings that share a colour and names each level after its strongest rating", () => {
        const scale = [
            { below: 5, level: "good", label: "calm" },
            { below: 8, level: "good", label: "light" },
            { below: 11, level: "moderate", label: "moderate" },
            { below: Infinity, level: "danger", label: "dangerous" },
        ] as const;
        expect(windLegend(scale)).toEqual([
            { level: "good", label: "light", from: 0, to: 8 },
            { level: "moderate", label: "moderate", from: 8, to: 11 },
            { level: "danger", label: "dangerous", from: 11, to: Infinity },
        ]);
    });
});
