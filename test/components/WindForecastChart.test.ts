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

import { describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import WindForecastChart from "@/components/tabs/Preflight/WindForecastChart.vue";
import type { HourlyWeather } from "@/composables/usePreflight";

vi.mock("@/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));

globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
};

const HOUR = 3_600_000;
const start = Date.UTC(2026, 6, 1, 12);
const hours: HourlyWeather[] = [0, 1, 2].map((i) => ({
    time: start + i * HOUR,
    windSpeed10m: 3 + i,
    windSpeed80m: 5 + i,
    windSpeed120m: 6 + i,
    windGusts: 7 + i,
    precipitationProbability: 10 * i,
    visibility: 10_000,
    cloudCover: 50,
    temperature: 20,
    dewPoint: 10,
}));

function chart(now: number) {
    return mount(WindForecastChart, {
        props: { hours, now, formatTime: (time: number) => `h${(time - start) / HOUR}` },
        global: { mocks: { $t: (key: string) => key }, stubs: { UIcon: true } },
    });
}

const selectedHour = (wrapper: ReturnType<typeof chart>) =>
    (wrapper.get("input[type='range']").element as HTMLInputElement).value;

describe("WindForecastChart accessible names", () => {
    it("names the slider as the hour picker and reads the rain chance as a rain label", () => {
        const slider = chart(start + 1.5 * HOUR).get("input[type='range']");
        expect(slider.attributes("aria-label")).toBe("preflightWindChartHour");
        expect(slider.attributes("aria-valuetext")).toContain("preflightRainLabel");
    });

    it("labels the legend with its visible caption", () => {
        const wrapper = chart(start);
        const caption = wrapper.get(".wf-legend-caption");
        expect(caption.text()).toBe("preflightWindLegend");
        expect(wrapper.get(".wf-legend").attributes("aria-labelledby")).toBe(caption.attributes("id"));
    });
});

describe("WindForecastChart current hour", () => {
    it("selects the hour that contains now and marks now", () => {
        const wrapper = chart(start + 1.5 * HOUR);
        expect(selectedHour(wrapper)).toBe("1");
        expect(wrapper.find(".wf-cursor-label").text()).toBe("h1");
        expect(wrapper.find(".wf-now-marker").exists()).toBe(true);
    });

    it("stays on the last hour without a now marker once the forecast has run out", () => {
        const wrapper = chart(start + 5 * HOUR);
        expect(selectedHour(wrapper)).toBe("2");
        expect(wrapper.find(".wf-cursor-label").text()).toBe("h2");
        expect(wrapper.find(".wf-now-marker").exists()).toBe(false);
    });

    it("keeps the hour the user picked while time moves on", async () => {
        const wrapper = chart(start + 0.5 * HOUR);
        await wrapper.get("input[type='range']").setValue("2");
        await wrapper.setProps({ now: start + 1.5 * HOUR });
        expect(selectedHour(wrapper)).toBe("2");
    });
});
