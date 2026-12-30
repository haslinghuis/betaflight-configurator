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
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent } from "vue";
import { createPinia, setActivePinia } from "pinia";

import ElevationProfile from "@/components/tabs/FlightPlan/ElevationProfile.vue";
import { useFlightPlan } from "@/composables/useFlightPlan";

// A text with a number in it shows the number, so that a test can tell which waypoint is named.
vi.mock("i18next-vue", () => ({
    useTranslation: () => ({
        t: (key: string, params?: { number?: number; altitude?: string }) =>
            params?.number ? [key, params.number, params.altitude].filter(Boolean).join(":") : key,
    }),
}));
vi.mock("@/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));

/** The ground at each asked point, in metres; null leaves the lookup unanswered. */
let groundMeters: number | null = null;
/** The lookup answers with one elevation too few. */
let shortAnswer = false;

async function mountProfile(altitudes: number[], fields: Record<string, unknown>[] = []) {
    setActivePinia(createPinia());
    // The plan is shared by the whole app: start each test from an empty one.
    const plan = useFlightPlan();
    plan.clearPlan();
    altitudes.forEach((altitude, index) => {
        plan.addWaypoint({
            latitude: 31.5 + index / 100,
            longitude: 35.5,
            altitude,
            speed: 10,
            type: "flyover",
            ...fields[index],
        });
    });
    const wrapper = mount(ElevationProfile, {
        global: {
            mocks: { $t: (key: string) => key },
            stubs: { UiBox: defineComponent({ template: "<div><slot /></div>" }) },
        },
    });
    onTestFinished(() => wrapper.unmount());
    await flushPromises();
    await settle(2000);
    return wrapper;
}

/** Lets the lookup, which pauses between its batches, run to its end. */
async function settle(ms = 5000) {
    await vi.advanceTimersByTimeAsync(ms);
    await flushPromises();
}

type Profile = Awaited<ReturnType<typeof mountProfile>>;
const tickValues = (wrapper: Profile) =>
    wrapper.findAll(".y-axis text").map((label) => Number.parseFloat(label.text()));
const chartHeight = (wrapper: Profile) => Number(wrapper.find("svg").attributes("viewBox")!.split(" ")[3]);
const flightTime = (wrapper: Profile) =>
    wrapper
        .findAll(".stat")[1]!
        .text()
        .replace(/^flightPlanFlightTime:\s*/, "");
const delay = (duration: number) => ({ type: "delay", duration, latitude: 0, longitude: 0, speed: 0 });

describe("ElevationProfile", () => {
    beforeEach(() => {
        localStorage.clear();
        vi.useFakeTimers();
        groundMeters = null;
        shortAnswer = false;
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.stubGlobal(
            "fetch",
            vi.fn(async (_url: string, init?: { body?: string }) => {
                if (groundMeters === null) {
                    throw new Error("offline");
                }
                const { locations } = JSON.parse(init?.body ?? '{"locations":[]}');
                return {
                    ok: true,
                    json: async () => ({
                        results: locations
                            .slice(shortAnswer ? 1 : 0)
                            .map((location: object) => ({ ...location, elevation: groundMeters })),
                    }),
                };
            }),
        );
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    // The lowest tick is sea level for a plan above it, and never under a plan that goes below it.
    it.each([
        { altitudes: [100, 200], lowest: [0, 0] },
        { altitudes: [0, 0], lowest: [0, 0] },
        { altitudes: [90, 90], lowest: [0, 0] },
        { altitudes: [-95, 300], lowest: [-95, 0] },
        { altitudes: [-1200, -1000], lowest: [-1200, -1] },
    ])("keeps the ticks and the path inside the chart for altitudes $altitudes", async ({ altitudes, lowest }) => {
        const wrapper = await mountProfile(altitudes);
        const height = chartHeight(wrapper);
        const inside = (y: number) => y >= 0 && y <= height;
        const tickYs = wrapper.findAll(".y-axis text").map((label) => Number(label.attributes("y")));
        expect(tickYs.length).toBeGreaterThan(1);
        expect(tickYs.every(inside)).toBe(true);
        const pointYs = wrapper.findAll("circle").map((point) => Number(point.attributes("cy")));
        expect(pointYs.length).toBeGreaterThan(0);
        expect(pointYs.every(inside)).toBe(true);
        const [lowestTick] = tickValues(wrapper);
        expect(lowestTick).toBeGreaterThanOrEqual(lowest[0]!);
        expect(lowestTick).toBeLessThanOrEqual(lowest[1]!);
    });

    it.each([
        ["fails", false],
        ["answers without an elevation for every point", true],
    ])("shows no ground, and not sea level, when the lookup %s", async (_name, short) => {
        groundMeters = short ? 0 : null;
        shortAnswer = short;
        const wrapper = await mountProfile([100, 200]);
        expect(wrapper.text()).toMatch(/flightPlanGroundElev:\s*flightPlanNoValue/);
        expect(wrapper.text()).toMatch(/flightPlanMaxGroundElev:\s*flightPlanNoValue/);
        expect(wrapper.find('[data-testid="elevation-ground-unavailable"]').exists()).toBe(true);
        expect(wrapper.find(".terrain-line").exists()).toBe(false);
    });

    it.each([
        [0, "0 ft"],
        [-400, "-1312 ft"],
    ])("shows ground at %i m as ground, and the chart reaches down to it", async (meters, text) => {
        groundMeters = meters;
        const wrapper = await mountProfile([100, 200]);
        expect(wrapper.text()).toMatch(new RegExp(String.raw`flightPlanGroundElev:\s*${text}`));
        expect(wrapper.text()).toMatch(new RegExp(String.raw`flightPlanMaxGroundElev:\s*${text}`));
        expect(wrapper.find('[data-testid="elevation-ground-unavailable"]').exists()).toBe(false);
        expect(Math.sign(tickValues(wrapper)[0]!)).toBe(Math.sign(meters));
    });

    // 0.01° of latitude is 0.6 nautical miles: 3.6 min at 10 kn. The firmware flies the leg after a
    // delay so that it takes at least the delay (legCruiseCapMps), and the last of several delays counts.
    it.each([
        {
            name: "a leg at the speed of the waypoint it flies to, and the time the plan holds",
            altitudes: [100, 100],
            fields: [{ speed: 40 }, { speed: 10, type: "hold", duration: 30 }],
            time: "34 min",
        },
        {
            name: "a 7.2 min leg after a 2 min delay as the leg alone",
            altitudes: [100, 0, 100],
            fields: [{ speed: 10 }, delay(2), { speed: 10 }],
            time: "7 min",
        },
        {
            name: "a 7.2 min leg after a 10 min delay as the delay alone",
            altitudes: [100, 0, 100],
            fields: [{ speed: 10 }, delay(10), { speed: 10 }],
            time: "10 min",
        },
        {
            name: "an 11 min leg after delays of 30 and 20 min as the later delay",
            altitudes: [100, 0, 0, 100],
            fields: [{ speed: 10 }, delay(30), delay(20), { speed: 10 }],
            time: "20 min",
        },
        {
            name: "a plan that flies nowhere and waits for nothing as zero",
            altitudes: [100],
            fields: [],
            time: "0 min",
        },
        {
            name: "no time when a leg is flown at the vehicle's default speed",
            altitudes: [100, 100],
            fields: [{ speed: 10 }, { speed: 0 }],
            time: "flightPlanFlightTimeDefaultSpeed",
        },
    ])("counts $name", async ({ altitudes, fields, time }) => {
        const wrapper = await mountProfile(altitudes, fields);
        expect(flightTime(wrapper)).toBe(time);
    });

    /** Holds the next lookup back; the returned function answers it with this ground, in metres. */
    function holdNextLookup(meters: number) {
        let answer = () => {};
        vi.mocked(fetch).mockImplementationOnce((_url, init) => {
            const { locations } = JSON.parse(String(init?.body));
            const results = locations.map((location: object) => ({ ...location, elevation: meters }));
            return new Promise((resolve) => {
                answer = () => resolve({ ok: true, json: async () => ({ results }) } as Response);
            });
        });
        return () => answer();
    }
    const moveSecondWaypoint = (fields: Record<string, number>) => {
        const plan = useFlightPlan();
        const wp = plan.sortedWaypoints.value[1]!;
        plan.updateWaypoint(wp.uid, { ...wp, ...fields });
    };

    it("does not keep the ground of one place for another when a waypoint moves during the lookup", async () => {
        groundMeters = 100;
        const wrapper = await mountProfile([100, 200]);
        // The lookup for the first place is still out when the waypoint moves on; the lookup for the
        // second place fails, and then the first is answered.
        const answerFirst = holdNextLookup(100);
        moveSecondWaypoint({ latitude: 31.6 });
        await flushPromises();
        groundMeters = null;
        moveSecondWaypoint({ latitude: 31.7 });
        await flushPromises();
        answerFirst();
        await flushPromises();
        // That late answer is the ground of the first place. A change that moves nothing must not bring
        // it up as the ground under the place the waypoint is at now: that ground is looked up.
        groundMeters = 300;
        moveSecondWaypoint({ altitude: 250 });
        await settle();
        expect(wrapper.text()).toMatch(/flightPlanMaxGroundElev:\s*984 ft/);
    });

    // Told by sight only: every edit that changes a leg starts a lookup, which would be read out each time.
    it("shows a lookup while it runs, outside the live region, which tells only that one failed", async () => {
        groundMeters = 100;
        const wrapper = await mountProfile([100, 200]);
        const live = () => wrapper.find('[data-testid="elevation-ground-state"]');
        const loading = () => wrapper.find('[data-testid="elevation-ground-loading"]');
        expect(live().element.tagName).toBe("OUTPUT");
        expect(loading().exists()).toBe(false);
        const answer = holdNextLookup(100);
        moveSecondWaypoint({ latitude: 31.6 });
        await flushPromises();
        expect(loading().exists()).toBe(true);
        expect(live().element.contains(loading().element)).toBe(false);
        expect(live().text()).toBe("");
        answer();
        await flushPromises();
        expect(loading().exists()).toBe(false);

        groundMeters = null;
        moveSecondWaypoint({ latitude: 31.7 });
        await settle();
        expect(live().text()).toBe("flightPlanGroundUnavailable");
    });

    it("forgets the ground of a leg that is no longer in the plan", async () => {
        groundMeters = 100;
        await mountProfile([100, 200, 300]);
        const plan = useFlightPlan();
        const last = plan.sortedWaypoints.value[2]!;
        const lookups = () => vi.mocked(fetch).mock.calls.length;

        // The last waypoint goes between the other two: the legs 1-2 and 2-3 are gone from the plan.
        plan.moveWaypoint(last.uid, -1);
        await settle();
        const afterMove = lookups();

        // Back again, those legs are looked up anew: a plan edited for hours keeps no leg it lost.
        plan.moveWaypoint(last.uid, 1);
        await settle();
        expect(lookups()).toBeGreaterThan(afterMove);
    });

    it("makes the chart's box a named keyboard stop only while it scrolls sideways", async () => {
        const observers: (() => void)[] = [];
        vi.stubGlobal(
            "ResizeObserver",
            class {
                constructor(callback: () => void) {
                    observers.push(callback);
                }
                observe() {}
                unobserve() {}
                disconnect() {}
            },
        );
        const wrapper = await mountProfile([100, 200]);
        const scroller = wrapper.find('[data-testid="elevation-chart-scroll"]');
        expect(scroller.attributes("tabindex")).toBeUndefined();
        expect(scroller.attributes("role")).toBeUndefined();

        Object.defineProperty(scroller.element, "scrollWidth", { value: 800, configurable: true });
        Object.defineProperty(scroller.element, "clientWidth", { value: 300, configurable: true });
        observers.forEach((notify) => notify());
        await flushPromises();
        expect(scroller.attributes()).toMatchObject({
            role: "group",
            tabindex: "0",
            "aria-label": "flightPlanElevationChartScroll",
        });
    });

    it("shows the figures of the selected waypoint, in the chart and as text, which a pointer is not needed for", async () => {
        const wrapper = await mountProfile([100, 250]);
        expect(wrapper.find('[data-testid="elevation-detail"]').exists()).toBe(false);
        expect(wrapper.find('[data-testid="elevation-selected-text"]').exists()).toBe(false);

        const plan = useFlightPlan();
        plan.selectWaypoint(plan.sortedWaypoints.value[1]!.uid);
        await flushPromises();
        const detail = wrapper.find('[data-testid="elevation-detail"]');
        expect(detail.text()).toContain("flightPlanWaypointShort:2");
        expect(detail.text()).toContain("250");
        // Whole words for a screen reader, not the chart's "WP2, Alt:".
        const text = wrapper.find('[data-testid="elevation-selected-text"]').text();
        expect(text).toContain("flightPlanElevationSelected");
        expect(text).toContain("250 ft");

        // Clear of its marker and inside the chart, with every line of text inside the box.
        const marker = wrapper.find(".waypoint-marker.selected");
        const box = detail.find("rect");
        const [top, height] = [Number(box.attributes("y")), Number(box.attributes("height"))];
        const markerY = Number(marker.attributes("cy"));
        expect(top >= 0 && (top + height < markerY || top > markerY)).toBe(true);
        expect(Number(box.attributes("x")) + Number(box.attributes("width"))).toBeLessThanOrEqual(800);
        for (const line of detail.findAll("text")) {
            const y = Number(line.attributes("y"));
            expect(y > top && y < top + height).toBe(true);
        }

        // The waypoint under the pointer comes first.
        await wrapper.findAll(".waypoint-marker")[0]!.trigger("mouseenter");
        expect(wrapper.find('[data-testid="elevation-detail"]').text()).toContain("flightPlanWaypointShort:1");
    });
});
