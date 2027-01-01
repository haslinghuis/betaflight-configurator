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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePreflight, type CurrentWeather } from "../../src/composables/usePreflight";
import { set as setConfig } from "../../src/js/ConfigStorage";
import { IP_GEOLOCATION_CONSENT_KEY } from "../../src/js/utils/ipGeolocation";
import type { NotamItem } from "../../src/js/notam/index";
import * as faa from "../../src/js/notam/faa";
import type { Obstacle } from "../../src/js/obstacles/obstacles";
import { TERRAIN_BEARINGS, TERRAIN_RADIUS_M, TERRAIN_RINGS } from "../../src/js/terrain/terrain";

const preflight = usePreflight();

/** Distance of each sample along a ray, in metres, as the service spaces them. */
function sampleDistances(): number[] {
    return Array.from({ length: TERRAIN_RINGS }, (_, i) => ((i + 1) * TERRAIN_RADIUS_M) / TERRAIN_RINGS);
}

function calmWeather(overrides: Partial<CurrentWeather> = {}): CurrentWeather {
    return {
        temperature: 20,
        humidity: 50,
        dewPoint: 5,
        apparentTemperature: 20,
        precipitation: 0,
        rain: 0,
        windSpeed: 2,
        windDirection: 0,
        windGusts: 3,
        cloudCover: 10,
        visibility: 20000,
        condition: "clearSky",
        weatherDescription: "preflightWmoClearSky",
        pressure: 1013.25,
        isDay: true,
        ...overrides,
    };
}

describe("usePreflight launchStatus", () => {
    beforeEach(() => {
        preflight.weather.current = null;
        preflight.solar.kpIndex = null;
        preflight.location.elevation = null;
    });

    it("reports no data until weather or solar data arrives", () => {
        expect(preflight.launchStatus.value.level).toBe("unknown");
        expect(preflight.launchStatus.value.checks).toEqual([]);
    });

    it("takes the worst level across the checks", () => {
        preflight.weather.current = calmWeather({ windGusts: 12 });
        preflight.solar.kpIndex = 1;

        expect(preflight.launchStatus.value.level).toBe("warning");
        expect(preflight.launchStatus.value.label).toBe("preflightStatusWarning");
        expect(preflight.launchStatus.value.checks.map((c) => c.nameKey)).toEqual([
            "preflightCheckWind",
            "preflightCheckVisibility",
            "preflightCheckPrecipitation",
            "preflightCheckBattery",
            "preflightCheckSolar",
        ]);
    });

    it("lists an unknown check without letting it lower a go", () => {
        preflight.weather.current = calmWeather({ visibility: null, precipitation: null, pressure: null });

        const status = preflight.launchStatus.value;
        expect(status.checks.find((c) => c.nameKey === "preflightCheckVisibility")?.level).toBe("unknown");
        expect(status.checks.find((c) => c.nameKey === "preflightCheckPrecipitation")?.level).toBe("unknown");
        expect(status.level).toBe("good");
        expect(status.cssClass).toBe("status-good");
    });
});

describe("usePreflight airspace", () => {
    function airspace(overrides: Partial<NotamItem> = {}): NotamItem {
        return {
            id: "a",
            type: "SUA",
            location: "NL — EHR-1",
            startTime: null,
            endTime: null,
            isPermanent: true,
            lowerAlt: "SFC",
            upperAlt: "FL65",
            body: "Restricted: EHR-1",
            rawText: null,
            source: "openaip",
            containsPoint: true,
            floor: { meters: 0, datum: "GND" },
            severity: "danger",
            ...overrides,
        };
    }

    beforeEach(() => {
        preflight.weather.current = null;
        preflight.solar.kpIndex = null;
        preflight.location.elevation = null;
        preflight.notamSettings.maxHeight = 120;
        preflight.notamSettings.provider = "openaip";
        preflight.notamSettings.openAipApiKey = "key";
        preflight.location.latitude = 52;
        preflight.location.longitude = 5;
        preflight.notams.lastFetched = new Date();
        preflight.notams.items = [];
        preflight.notams.error = null;
        preflight.notams.loading = false;
    });

    afterEach(() => {
        preflight.notams.items = [];
        preflight.notams.lastFetched = null;
        preflight.notamSettings.provider = null;
        preflight.notamSettings.openAipApiKey = "";
        preflight.location.latitude = null;
        preflight.location.longitude = null;
    });

    it("ignores airspace the location is not inside, or that has no position check", () => {
        expect(preflight.getAirspaceStatus(airspace({ containsPoint: false }), null, 120)).toBeNull();
        expect(preflight.getAirspaceStatus(airspace({ containsPoint: undefined }), null, 120)).toBeNull();
    });

    it("reports airspace whose position couldn't be checked as unknown", () => {
        expect(preflight.getAirspaceStatus(airspace({ containsPoint: null }), null, 120)).toMatchObject({
            level: "unknown",
            label: "preflightAirspaceNotChecked",
        });
    });

    it("uses the airspace severity when the floor is below the max height", () => {
        expect(preflight.getAirspaceStatus(airspace(), null, 120)).toMatchObject({
            level: "danger",
            label: "preflightAirspaceOverlap",
        });
    });

    it("says the flight may reach an airspace whose floor is unknown", () => {
        expect(preflight.getAirspaceStatus(airspace({ floor: null }), null, 120)).toMatchObject({
            level: "danger",
            label: "preflightAirspaceMayOverlap",
        });
    });

    it("is good when the floor is above the max height", () => {
        const item = airspace({ floor: { meters: 300, datum: "GND" } });
        expect(preflight.getAirspaceStatus(item, null, 120)).toMatchObject({
            level: "good",
            label: "preflightAirspaceAbove",
        });
        expect(preflight.getAirspaceStatus(item, null, 400)?.level).toBe("danger");
    });

    it("converts an MSL floor to height above ground with the elevation", () => {
        const item = airspace({ floor: { meters: 750, datum: "MSL" } });
        expect(preflight.getAirspaceStatus(item, 500, 120)?.level).toBe("good");
        expect(preflight.getAirspaceStatus(item, 700, 120)?.level).toBe("danger");
    });

    it("needs a pressure margin before a flight-level floor counts as above", () => {
        // FL65 is 1981.2 m on the standard atmosphere.
        const item = airspace({ floor: { meters: 1981.2, datum: "STD" } });
        // 131 m above ground: close enough that a low-pressure day brings it into the flight.
        expect(preflight.getAirspaceStatus(item, 1850, 120)).toMatchObject({
            level: "danger",
            label: "preflightAirspaceMayOverlap",
        });
        // 481 m above ground: clear even with the margin.
        expect(preflight.getAirspaceStatus(item, 1500, 120)?.level).toBe("good");
    });

    it("treats an MSL floor as possibly reaching the ground while the elevation is unknown", () => {
        const item = airspace({ floor: { meters: 750, datum: "MSL" } });
        expect(preflight.getAirspaceStatus(item, null, 120)).toMatchObject({
            level: "danger",
            label: "preflightAirspaceMayOverlap",
        });
    });

    it("adds an airspace launch check with the worst airspace", () => {
        preflight.notams.items = [
            airspace({ id: "ctr", severity: "warning" }),
            airspace({ id: "tma", severity: "warning", floor: { meters: 450, datum: "GND" } }),
            airspace({ id: "p", severity: "danger", containsPoint: false }),
        ];
        const status = preflight.launchStatus.value;
        expect(status.checks).toEqual([
            {
                nameKey: "preflightCheckAirspace",
                level: "warning",
                label: "preflightAirspaceOverlap",
                cssClass: "status-warning",
            },
        ]);
        expect(status.level).toBe("warning");
    });

    it("reports clear when no airspace contains the location", () => {
        preflight.notams.items = [airspace({ containsPoint: false })];
        expect(preflight.launchStatus.value.checks).toEqual([
            {
                nameKey: "preflightCheckAirspace",
                level: "good",
                label: "preflightAirspaceClear",
                cssClass: "status-good",
            },
        ]);
    });

    it("reports clear when OpenAIP finds no airspace", () => {
        expect(preflight.launchStatus.value.checks.map((c) => [c.nameKey, c.label])).toEqual([
            ["preflightCheckAirspace", "preflightAirspaceClear"],
        ]);
    });

    it("reports incomplete instead of clear when some airspace couldn't be checked", () => {
        preflight.notams.items = [
            airspace({ id: "out", containsPoint: false }),
            airspace({ id: "x", containsPoint: null }),
        ];
        expect(preflight.launchStatus.value.checks).toEqual([
            {
                nameKey: "preflightCheckAirspace",
                level: "unknown",
                label: "preflightAirspaceIncomplete",
                cssClass: "status-unknown",
            },
        ]);
    });

    it("keeps the launch status unknown, not go, when the only check is unknown", () => {
        preflight.notams.items = [airspace({ id: "x", containsPoint: null })];
        const status = preflight.launchStatus.value;
        expect(status.checks.map((c) => c.level)).toEqual(["unknown"]);
        expect(status).toMatchObject({ level: "unknown", label: "preflightStatusUnknown", cssClass: "status-unknown" });
    });

    it("still reports a known problem when other airspace couldn't be checked", () => {
        preflight.notams.items = [airspace({ id: "r" }), airspace({ id: "x", containsPoint: null })];
        expect(preflight.launchStatus.value.checks[0]).toMatchObject({
            level: "danger",
            label: "preflightAirspaceOverlap",
        });
    });

    it("skips the check for other providers and without a location", () => {
        preflight.notamSettings.provider = "faa";
        preflight.notams.items = [airspace({ containsPoint: undefined, source: "faa" })];
        expect(preflight.launchStatus.value.checks).toEqual([]);

        preflight.notamSettings.provider = "openaip";
        preflight.notamSettings.openAipApiKey = "";
        preflight.location.latitude = null;
        preflight.location.longitude = null;
        expect(preflight.launchStatus.value).toMatchObject({ checks: [], label: "preflightStatusNoData" });
    });

    it("reports airspace as unchecked without a key, while loading, or after an error", () => {
        const label = () =>
            preflight.launchStatus.value.checks.find((c) => c.nameKey === "preflightCheckAirspace")?.label;
        preflight.notamSettings.openAipApiKey = "";
        expect(label()).toBe("preflightAirspaceNoKey");

        preflight.notamSettings.openAipApiKey = "key";
        preflight.notams.items = [airspace()];
        preflight.notams.loading = true;
        expect(label()).toBe("preflightAirspacePending");

        preflight.notams.loading = false;
        preflight.notams.lastFetched = null;
        expect(label()).toBe("preflightAirspacePending");

        preflight.notams.lastFetched = new Date();

        preflight.notams.loading = false;
        preflight.notams.error = "OpenAIP API error: 500";
        expect(preflight.launchStatus.value.checks).toEqual([
            {
                nameKey: "preflightCheckAirspace",
                level: "unknown",
                label: "preflightAirspaceNotChecked",
                cssClass: "status-unknown",
            },
        ]);
    });

    it("doesn't report go with good weather while airspace is unchecked, loading or failed", () => {
        preflight.weather.current = calmWeather();
        preflight.notams.items = [airspace({ id: "x", containsPoint: null })];
        expect(preflight.launchStatus.value).toMatchObject({ level: "unknown", label: "preflightStatusUnknown" });

        preflight.notams.items = [];
        preflight.notams.error = "OpenAIP API error: 403";
        expect(preflight.launchStatus.value).toMatchObject({ level: "unknown", label: "preflightStatusUnknown" });

        preflight.notams.error = null;
        preflight.notams.loading = true;
        expect(preflight.launchStatus.value).toMatchObject({ level: "unknown", label: "preflightStatusUnknown" });
    });

    it("keeps a known problem when airspace is unchecked", () => {
        preflight.weather.current = calmWeather({ windGusts: 12 });
        preflight.notams.items = [airspace({ id: "x", containsPoint: null })];
        expect(preflight.launchStatus.value).toMatchObject({ level: "warning", label: "preflightStatusWarning" });
    });
});

describe("usePreflight obstacles", () => {
    function obstacle(distance: number, id = `node/${distance}`): Obstacle {
        return { id, kind: "mast", name: null, distance, height: null, voltage: null };
    }

    const obstacleReply = (items: unknown[]) =>
        new Response(
            JSON.stringify({
                radius: 500,
                items,
                dataDate: "2026-12-07T01:00:02Z",
                attribution: "© OpenStreetMap contributors (ODbL)",
                attributionUrl: "https://www.openstreetmap.org/copyright",
            }),
        );

    function stubObstacles(items: unknown[]) {
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => obstacleReply(items));
        vi.stubGlobal("fetch", fetchMock);
        return fetchMock;
    }

    beforeEach(() => {
        preflight.weather.current = null;
        preflight.solar.kpIndex = null;
        preflight.notams.items = [];
        preflight.obstacles.items = [];
        preflight.obstacles.error = null;
        preflight.obstacles.loading = false;
        preflight.obstacles.lastFetched = null;
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        preflight.obstacles.items = [];
        preflight.obstacles.error = null;
        preflight.obstacles.loading = false;
        preflight.obstacles.lastFetched = null;
    });

    it("rates obstacles by the nearest one", () => {
        expect(preflight.getObstacleStatus([])).toMatchObject({ level: "good", label: "preflightObstaclesNone" });
        expect(preflight.getObstacleStatus([obstacle(250)])).toMatchObject({
            level: "moderate",
            label: "preflightObstaclesNearby",
        });
        expect(preflight.getObstacleStatus([obstacle(80), obstacle(250)])).toMatchObject({
            level: "warning",
            label: "preflightObstaclesClose",
        });
    });

    it("adds a launch check once obstacles are fetched", () => {
        expect(preflight.launchStatus.value.checks).toEqual([]);

        preflight.obstacles.items = [obstacle(80)];
        preflight.obstacles.lastFetched = new Date();
        expect(preflight.launchStatus.value.checks).toEqual([
            {
                nameKey: "preflightCheckObstacles",
                level: "warning",
                label: "preflightObstaclesClose",
                cssClass: "status-warning",
            },
        ]);

        // A failed or running lookup stays in the launch status as unknown, so it can't read as clear.
        preflight.obstacles.error = "busy";
        expect(preflight.launchStatus.value.checks).toEqual([
            {
                nameKey: "preflightCheckObstacles",
                level: "unknown",
                label: "preflightObstaclesNotChecked",
                cssClass: "status-unknown",
            },
        ]);

        preflight.obstacles.error = null;
        preflight.obstacles.loading = true;
        expect(preflight.launchStatus.value.checks).toEqual([
            {
                nameKey: "preflightCheckObstacles",
                level: "unknown",
                label: "preflightObstaclesPending",
                cssClass: "status-unknown",
            },
        ]);
        expect(preflight.launchStatus.value.level).toBe("unknown");
    });

    it("does not show go from the location checks alone", () => {
        // Weather and solar failed. A clear obstacle check alone must not read as go.
        preflight.obstacles.items = [];
        preflight.obstacles.lastFetched = new Date();
        expect(preflight.launchStatus.value).toMatchObject({ level: "unknown", label: "preflightStatusUnknown" });

        // A known warning from the location checks still shows.
        preflight.obstacles.items = [obstacle(80)];
        expect(preflight.launchStatus.value.level).toBe("warning");

        preflight.solar.kpIndex = 1;
        preflight.obstacles.items = [];
        expect(preflight.launchStatus.value.level).toBe("good");
    });

    it("holds a go at unknown while obstacles are not checked", () => {
        preflight.solar.kpIndex = 1;
        expect(preflight.launchStatus.value.level).toBe("good");

        // Weather and solar are good, but the obstacle lookup may still find a close obstacle.
        preflight.obstacles.loading = true;
        expect(preflight.launchStatus.value).toMatchObject({ level: "unknown", label: "preflightStatusUnknown" });

        preflight.obstacles.loading = false;
        preflight.obstacles.error = "busy";
        expect(preflight.launchStatus.value).toMatchObject({ level: "unknown", label: "preflightStatusUnknown" });

        // A worse known level still shows.
        preflight.solar.kpIndex = 7;
        expect(preflight.launchStatus.value.level).not.toBe("unknown");
    });

    it("does not wait for the obstacle lookup in refreshAll", async () => {
        let answerObstacles: (value: Response) => void = () => {};
        const fetchMock = vi.fn((url: RequestInfo | URL) => {
            if (String(url).includes("/v1/obstacles")) {
                return new Promise<Response>((resolve) => {
                    answerObstacles = resolve;
                });
            }
            return Promise.reject(new TypeError("offline"));
        });
        vi.stubGlobal("fetch", fetchMock);
        preflight.setManualLocation(33.3, 44.4);

        try {
            await preflight.refreshAll();
            expect(preflight.obstacles.loading).toBe(true);
            expect(preflight.launchStatus.value.checks).toContainEqual(
                expect.objectContaining({ nameKey: "preflightCheckObstacles", label: "preflightObstaclesPending" }),
            );

            answerObstacles(obstacleReply([]));
            await vi.waitFor(() => expect(preflight.obstacles.loading).toBe(false));
            expect(preflight.obstacles.items).toEqual([]);
        } finally {
            // Settle the obstacle request also when an assertion fails.
            answerObstacles(new Response("", { status: 503 }));
            // refreshAll also fetched weather, NOTAMs and terrain, which failed offline. Clear that state.
            await vi.waitFor(() => expect(preflight.terrain.loading).toBe(false));
            await vi.waitFor(() => expect(preflight.obstacles.loading).toBe(false));
            preflight.terrain.error = null;
            preflight.terrain.profile = null;
            preflight.weather.error = null;
            preflight.location.latitude = null;
            preflight.location.longitude = null;
        }
    });

    it("doesn't read a reply with only unusable obstacles as clear", async () => {
        preflight.solar.kpIndex = 1;
        stubObstacles([
            { id: "node/1", kind: "somethingNew", distance: 40 },
            { id: "node/2", kind: "mast" },
        ]);
        await preflight.fetchObstacles(14, 24);
        expect(preflight.obstacles.error).not.toBeNull();
        expect(preflight.launchStatus.value.level).toBe("unknown");

        stubObstacles([{ id: "node/1", kind: "somethingNew", distance: 40 }, obstacle(80)]);
        await preflight.fetchObstacles(14, 24);
        expect(preflight.obstacles.error).toBeNull();
        expect(preflight.launchStatus.value.level).toBe("warning");

        stubObstacles([]);
        await preflight.fetchObstacles(14, 24);
        expect(preflight.launchStatus.value.level).toBe("good");
    });

    it("asks for the launch point and bypasses the cache when forced", async () => {
        const fetchMock = stubObstacles([
            { id: "way/7", kind: "powerLine", distance: 120, voltage: 132000, name: "Feeder" },
            { id: "node/8", kind: "mast", distance: 300, height: 45 },
        ]);

        await preflight.fetchObstacles(14.00004, 24);

        expect(String(fetchMock.mock.calls[0][0])).toBe(
            "https://preflight.betaflight.com/v1/obstacles?lat=14.00004&lon=24.00000",
        );
        expect(fetchMock.mock.calls[0][1]?.cache).toBe("default");
        expect(preflight.obstacles.items).toEqual([
            { id: "way/7", kind: "powerLine", name: "Feeder", distance: 120, height: null, voltage: 132000 },
            { id: "node/8", kind: "mast", name: null, distance: 300, height: 45, voltage: null },
        ]);
        expect(preflight.obstacles.dataDate).toBe("2026-12-07T01:00:02Z");
        expect(preflight.obstacles.attribution).toBe("© OpenStreetMap contributors (ODbL)");
        expect(preflight.obstacles.attributionUrl).toBe("https://www.openstreetmap.org/copyright");
        expect(preflight.obstacles.lastFetched).toBeInstanceOf(Date);

        await preflight.fetchObstacles(14.00004, 24, true);
        expect(fetchMock.mock.calls[1][1]?.cache).toBe("reload");
    });

    it("lists obstacles nearest first, whatever order the service sends", async () => {
        stubObstacles([
            { id: "node/far", kind: "mast", distance: 250 },
            { id: "node/near", kind: "mast", distance: 80 },
        ]);

        await preflight.fetchObstacles(11, 21);

        expect(preflight.obstacles.items.map((o) => o.id)).toEqual(["node/near", "node/far"]);
    });

    it("ignores a credit link that isn't https and a data date that isn't text", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => Response.json({ items: [], dataDate: 20261207, attributionUrl: "javascript:alert(1)" })),
        );

        await preflight.fetchObstacles(11, 21);

        expect(preflight.obstacles.error).toBeNull();
        expect(preflight.obstacles.dataDate).toBeNull();
        expect(preflight.obstacles.attributionUrl).toBeNull();
    });

    it("drops a superseded lookup", async () => {
        const releases: ((value: Response) => void)[] = [];
        vi.stubGlobal(
            "fetch",
            vi.fn(
                () =>
                    new Promise<Response>((resolve) => {
                        releases.push(resolve);
                    }),
            ),
        );
        const first = preflight.fetchObstacles(31, 41);
        const latest = preflight.fetchObstacles(33, 43);
        await vi.waitFor(() => expect(releases).toHaveLength(2));

        releases[1](obstacleReply([{ id: "node/2", kind: "mast", distance: 10 }]));
        releases[0](obstacleReply([{ id: "node/1", kind: "mast", distance: 10 }]));
        await Promise.all([first, latest]);

        expect(preflight.obstacles.items.map((o) => o.id)).toEqual(["node/2"]);
        expect(preflight.obstacles.loading).toBe(false);
    });

    it("keeps the error and drops the previous credit when the request fails", async () => {
        stubObstacles([]);
        await preflight.fetchObstacles(11, 21);
        expect(preflight.obstacles.attribution).not.toBeNull();

        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response(JSON.stringify({ error: "Obstacles unavailable." }), { status: 503 })),
        );
        await preflight.fetchObstacles(11, 21);

        expect(preflight.obstacles.error).toBe("Obstacles unavailable.");
        expect(preflight.obstacles.items).toEqual([]);
        expect(preflight.obstacles.attribution).toBeNull();
        expect(preflight.obstacles.attributionUrl).toBeNull();
        expect(preflight.obstacles.dataDate).toBeNull();
        expect(preflight.obstacles.loading).toBe(false);
    });

    it("rejects a response without items, and skips items it can't show", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => Response.json({ radius: 500, attribution: "OSM" })),
        );
        await preflight.fetchObstacles(11, 21);
        expect(preflight.obstacles.error).toBe("Unexpected response from the preflight service");

        stubObstacles([
            { id: "node/1", kind: "mast", distance: 40 },
            { id: "node/2", kind: "crane", distance: 50 },
            { id: "node/3", kind: "mast" },
            null,
        ]);
        await preflight.fetchObstacles(11, 21);
        expect(preflight.obstacles.error).toBeNull();
        expect(preflight.obstacles.items.map((o) => o.id)).toEqual(["node/1"]);
    });
});

describe("usePreflight NOTAM provider change", () => {
    const faaItem = (): NotamItem => ({
        id: "faa-1",
        type: "TFR",
        location: "KXYZ",
        startTime: null,
        endTime: null,
        isPermanent: false,
        lowerAlt: null,
        upperAlt: null,
        body: "TFR",
        rawText: null,
        source: "faa",
    });

    beforeEach(() => {
        preflight.weather.current = null;
        preflight.solar.kpIndex = null;
        preflight.setManualLocation(40, -100);
        preflight.notamSettings.provider = "faa";
        preflight.notamSettings.faaApiKey = "faa-key";
        preflight.notamSettings.openAipApiKey = "";
    });

    afterEach(() => {
        vi.restoreAllMocks();
        preflight.notamSettings.provider = null;
        preflight.notamSettings.faaApiKey = "";
        preflight.notams.items = [];
        preflight.notams.lastFetched = null;
        preflight.location.latitude = null;
        preflight.location.longitude = null;
    });

    function expectNoAirspaceResult() {
        expect(preflight.notams.items).toEqual([]);
        expect(preflight.notams.lastFetched).toBeNull();
        expect(preflight.notams.loading).toBe(false);
        // OpenAIP without a key: no result, so the check says why instead of reading clear.
        expect(preflight.launchStatus.value.checks.map((c) => [c.nameKey, c.label])).toEqual([
            ["preflightCheckAirspace", "preflightAirspaceNoKey"],
        ]);
    }

    it("drops an FAA request still in flight when switching to OpenAIP without a key", async () => {
        let resolveFaa: (items: NotamItem[]) => void = () => {};
        vi.spyOn(faa, "fetchFromFaa").mockReturnValue(new Promise((resolve) => (resolveFaa = resolve)));
        const pending = preflight.fetchNotams(40, -100);

        preflight.notamSettings.provider = "openaip";
        await preflight.applyNotamSettings();
        resolveFaa([faaItem()]);
        await pending;

        expectNoAirspaceResult();
    });

    it("clears finished FAA results when switching to OpenAIP without a key", async () => {
        vi.spyOn(faa, "fetchFromFaa").mockResolvedValue([faaItem()]);
        await preflight.fetchNotams(40, -100);
        expect(preflight.notams.items).toHaveLength(1);

        preflight.notamSettings.provider = "openaip";
        await preflight.applyNotamSettings();

        expectNoAirspaceResult();
    });
});

describe("usePreflight status helpers", () => {
    it("classifies wind by the stronger of speed and gusts", () => {
        expect(preflight.getWindStatus(3, 13).level).toBe("warning");
        expect(preflight.getWindStatus(null, 13).level).toBe("warning");
        expect(preflight.getWindStatus(3, null).level).toBe("good");
    });

    it("tells calm wind from a missing reading", () => {
        expect(preflight.getWindStatus(0, 0)).toMatchObject({ level: "good", label: "preflightWindCalm" });
        expect(preflight.getWindStatus(0, null)).toMatchObject({ level: "good", label: "preflightWindCalm" });
        expect(preflight.getWindStatus(null, undefined)).toMatchObject({ level: "unknown" });
    });

    it("computes density altitude only when every input is present", () => {
        expect(preflight.getDensityAltitude(null, 1013.25, 15)).toBeNull();
        expect(preflight.getDensityAltitude(0, 1013.25, 15)).toBe(0);
    });

    it("labels wind direction by the nearest of 16 compass points", () => {
        expect(preflight.getWindDirectionLabel(0)).toBe("N");
        expect(preflight.getWindDirectionLabel(350)).toBe("N");
        expect(preflight.getWindDirectionLabel(null)).toBe("");
    });
});

describe("IP geolocation consent", () => {
    beforeEach(() => {
        preflight.setIpGeolocationConsent(false);
        vi.stubGlobal(
            "fetch",
            vi.fn(async () =>
                Response.json({ lat: -27.47, lon: 153.02, attribution: "IP Geolocation by DB-IP (CC BY 4.0)" }),
            ),
        );
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("needs consent before the IP fallback", async () => {
        await expect(preflight.useIpGeolocationFallback()).rejects.toThrow("IP_CONSENT_NEEDED");
    });

    it("honours consent granted from another tab after load", async () => {
        setConfig({ [IP_GEOLOCATION_CONSENT_KEY]: true });

        await preflight.useIpGeolocationFallback();

        expect(preflight.ipGeolocationConsent.value).toBe(true);
        expect(preflight.location.source).toBe("ip");
        expect(preflight.location.latitude).toBe(-27.47);
        expect(preflight.location.attribution).toBe("IP Geolocation by DB-IP (CC BY 4.0)");

        preflight.setManualLocation(1, 2);
        expect(preflight.location.attribution).toBeNull();
    });

    it("has no location credit for the browser's own location", async () => {
        setConfig({ [IP_GEOLOCATION_CONSENT_KEY]: true });
        await preflight.useIpGeolocationFallback();
        expect(preflight.location.attribution).not.toBeNull();

        vi.stubGlobal("navigator", {
            geolocation: {
                getCurrentPosition: (success: PositionCallback) =>
                    success({ coords: { latitude: 51.5, longitude: -0.1 } } as GeolocationPosition),
            },
        });
        await preflight.useGeolocation();

        expect(preflight.location.source).toBe("geolocation");
        expect(preflight.location.latitude).toBe(51.5);
        expect(preflight.location.attribution).toBeNull();
    });
});

describe("usePreflight elevation", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        preflight.location.elevation = null;
        preflight.location.elevationAttribution = null;
    });

    it("keeps a sea-level elevation and its credit, and clears both on failure", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => Response.json({ elevation: 0, attribution: "Copernicus DEM GLO-90" })),
        );
        await preflight.fetchElevation(-33.85, 151.27);
        expect(preflight.location.elevation).toBe(0);
        expect(preflight.location.elevationAttribution).toBe("Copernicus DEM GLO-90");

        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("", { status: 503 })),
        );
        vi.spyOn(console, "warn").mockImplementation(() => {});
        await preflight.fetchElevation(-33.85, 151.27);
        expect(preflight.location.elevation).toBeNull();
        expect(preflight.location.elevationAttribution).toBeNull();
    });
});

function serviceReply(body: unknown): Response {
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

describe("usePreflight weather", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("keeps zero values, the location's timezone and the credit", async () => {
        const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
            serviceReply({
                location: { lat: 1.86, lon: -157.4, timezone: "Pacific/Kiritimati", utcOffsetSeconds: 50400 },
                current: { time: "2026-12-12T00:00:00Z", condition: "unknown" },
                daily: [
                    {
                        date: "2026-12-12",
                        condition: "unknown",
                        daylightDuration: 0,
                        uvIndexMax: 0,
                        temperatureMax: 0,
                        temperatureMin: 0,
                    },
                ],
                hourly: [],
                attribution: "Weather data by Open-Meteo.com (CC BY 4.0)",
            }),
        );

        await preflight.fetchWeather(1.87, -157.4);

        expect(preflight.weather.timezone).toBe("Pacific/Kiritimati");
        expect(preflight.weather.daily).toMatchObject({
            daylightDuration: 0,
            uvIndexMax: 0,
            temperatureMax: 0,
            temperatureMin: 0,
        });
        expect(preflight.weather.attribution).toBe("Weather data by Open-Meteo.com (CC BY 4.0)");
        expect(String(fetch.mock.calls[0][0])).toBe(
            "https://preflight.betaflight.com/v1/weather?lat=1.87000&lon=-157.40000",
        );
    });

    it("describes a condition it doesn't know as unknown, and drops the old credit on failure", async () => {
        const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
            serviceReply({
                location: { lat: 1, lon: 2 },
                current: { time: "2026-12-12T00:00:00Z", condition: "volcanicAsh" },
                daily: [{ date: "2026-12-12", condition: "volcanicAsh" }],
                attribution: "Weather data by Open-Meteo.com (CC BY 4.0)",
            }),
        );
        await preflight.fetchWeather(1, 2);
        expect(preflight.weather.current?.weatherDescription).toBe("preflightLevelUnknown");
        expect(preflight.weather.forecast?.[0].weatherDescription).toBe("preflightLevelUnknown");

        fetch.mockResolvedValue(new Response("", { status: 503 }));
        await preflight.fetchWeather(1, 2);
        expect(preflight.weather.attribution).toBeNull();
    });

    it("shows times local to the location, across a daylight saving change", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            serviceReply({
                location: { lat: -33.86, lon: 151.2, timezone: "Australia/Sydney", utcOffsetSeconds: 36000 },
                current: { time: "2026-04-04T08:00:00Z", condition: "partlyCloudy", isDay: true, pressureMsl: 1013 },
                hourly: [{ time: "2026-04-04T08:00:00Z", windSpeed10m: 4 }],
                daily: [
                    { date: "2026-04-04", condition: "slightRainShowers", sunrise: "2026-04-03T20:10:00Z" },
                    { date: "2026-04-05", condition: "thunderstormHeavyHail", sunrise: "2026-04-04T20:11:00Z" },
                ],
                attribution: "Weather",
            }),
        );

        await preflight.fetchWeather(-33.86, 151.2);

        expect(preflight.weather.hourly?.[0]).toMatchObject({
            time: Date.parse("2026-04-04T08:00:00Z"),
            windSpeed10m: 4,
            windGusts: null,
        });
        expect(preflight.formatTime(preflight.weather.hourly?.[0].time)).toBe("19:00");
        expect(preflight.formatTime(preflight.weather.daily?.sunrise)).toBe("07:10");
        expect(preflight.formatTime(preflight.weather.forecast?.[1].sunrise)).toBe("06:11");
        expect(preflight.weather.current).toMatchObject({
            condition: "partlyCloudy",
            weatherDescription: "preflightWmoPartlyCloudy",
            pressure: 1013,
            isDay: true,
            temperature: null,
        });
        expect(preflight.weather.forecast?.map((day) => day.weatherDescription)).toEqual([
            "preflightWmoSlightRainShowers",
            "preflightWmoThunderstormHeavyHail",
        ]);
    });

    it("falls back to the UTC offset without a usable time zone", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            serviceReply({
                location: { lat: 0, lon: 0, timezone: "Not/AZone", utcOffsetSeconds: -3600 },
                hourly: [{ time: "2026-12-12T00:30:00Z" }],
                daily: [],
                attribution: "Weather",
            }),
        );

        await preflight.fetchWeather(0, 0);

        expect(preflight.weather.hourly?.[0].time).toBe(Date.parse("2026-12-12T00:30:00Z"));
        expect(preflight.formatTime(preflight.weather.hourly?.[0].time)).toBe("23:30");
        expect(preflight.weather.current).toBeNull();
    });

    it("keeps the service's error", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(JSON.stringify({ error: "Weather unavailable." }), { status: 503 }),
        );

        await preflight.fetchWeather(0, 0);

        expect(preflight.weather.error).toBe("Weather unavailable.");
        expect(preflight.weather.loading).toBe(false);
    });
});

describe("usePreflight space weather", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("reads the current Kp and today's storm scales", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            serviceReply({
                kp: 3.67,
                kpTime: "2026-12-12T03:00:00Z",
                scales: { geomagnetic: 1, solarRadiation: 0, radioBlackout: 2 },
                attribution: "NOAA Space Weather Prediction Center",
            }),
        );

        await preflight.fetchSolarActivity();

        expect(preflight.solar.kpIndex).toBe(3.67);
        expect(preflight.solar.kpTimestamp).toBe("2026-12-12 03:00 UTC");
        expect(preflight.solar.stormLevel).toEqual({ geoStorm: "1", solarRadiation: "0", radioBlackout: "2" });
        expect(preflight.solar.attribution).toBe("NOAA Space Weather Prediction Center");
    });

    it("leaves Kp unknown when the service has none", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(serviceReply({ attribution: "NOAA" }));

        await preflight.fetchSolarActivity();

        expect(preflight.solar.kpIndex).toBeNull();
        expect(preflight.solar.kpTimestamp).toBeNull();
        expect(preflight.solar.stormLevel).toBeNull();
        expect(preflight.solar.error).toBeNull();
    });
});

describe("usePreflight hourly weather", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("keeps hours as instants and shows them in the location's zone", async () => {
        // Berlin repeats the 2 am hour when summer time ends on 25 October 2026
        const firstHour = Date.UTC(2026, 9, 24, 23);
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            serviceReply({
                location: { lat: 52.5, lon: 13.4, timezone: "Europe/Berlin", utcOffsetSeconds: 7200 },
                hourly: [0, 1, 2, 3].map((i) => ({ time: new Date(firstHour + i * 3_600_000).toISOString() })),
                daily: [],
                attribution: "Weather",
            }),
        );

        await preflight.fetchWeather(52.5, 13.4);

        expect(preflight.weather.hourly?.map((row) => preflight.formatTime(row.time))).toEqual([
            "01:00",
            "02:00",
            "02:00",
            "03:00",
        ]);
    });
});

describe("usePreflight terrain", () => {
    const flatRays = () =>
        Array.from({ length: TERRAIN_BEARINGS }, () => Array.from({ length: TERRAIN_RINGS }, () => 10));

    beforeEach(() => {
        preflight.weather.current = null;
        preflight.solar.kpIndex = null;
        preflight.notams.items = [];
        preflight.obstacles.error = null;
        preflight.obstacles.loading = false;
        preflight.obstacles.lastFetched = null;
        preflight.notamSettings.maxHeight = 120;
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        preflight.terrain.profile = null;
        preflight.terrain.error = null;
        preflight.terrain.loading = false;
    });

    it("keeps a failed or running terrain lookup in the launch status as unknown", () => {
        preflight.terrain.loading = true;
        expect(preflight.launchStatus.value.checks).toEqual([
            {
                nameKey: "preflightCheckTerrain",
                level: "unknown",
                label: "preflightTerrainPending",
                cssClass: "status-unknown",
            },
        ]);

        preflight.terrain.loading = false;
        preflight.terrain.error = "Terrain request failed: 503";
        expect(preflight.launchStatus.value.checks).toEqual([
            {
                nameKey: "preflightCheckTerrain",
                level: "unknown",
                label: "preflightTerrainNotChecked",
                cssClass: "status-unknown",
            },
        ]);
    });

    it("holds a go at unknown while terrain is not checked", () => {
        preflight.solar.kpIndex = 1;
        preflight.terrain.loading = true;
        expect(preflight.launchStatus.value).toMatchObject({ level: "unknown", label: "preflightStatusUnknown" });

        preflight.terrain.loading = false;
        preflight.terrain.error = "Terrain request failed: 503";
        expect(preflight.launchStatus.value).toMatchObject({ level: "unknown", label: "preflightStatusUnknown" });
    });

    it("rates terrain by height first, then line of sight", () => {
        preflight.terrain.profile = { launch: 10, distances: sampleDistances(), rays: flatRays() };
        // Change the terrain through the reactive state, so the checks recompute.
        const rays = preflight.terrain.profile.rays;
        expect(preflight.launchStatus.value.checks).toEqual([
            {
                nameKey: "preflightCheckTerrain",
                level: "good",
                label: "preflightTerrainClear",
                cssClass: "status-good",
            },
        ]);

        rays[3][2] = 70;
        expect(preflight.launchStatus.value.checks[0]).toMatchObject({
            level: "moderate",
            label: "preflightTerrainBlocked",
        });

        rays[5][4] = 140;
        expect(preflight.launchStatus.value.checks[0]).toMatchObject({
            level: "warning",
            label: "preflightTerrainAboveFlight",
        });

        // A higher flight clears the hill.
        preflight.notamSettings.maxHeight = 400;
        expect(preflight.launchStatus.value.checks[0]).toMatchObject({ level: "good" });
    });

    const terrainReply = (launch: number) =>
        new Response(
            JSON.stringify({
                launch,
                distances: sampleDistances(),
                rays: flatRays(),
                attribution: "Copernicus DEM GLO-90",
            }),
        );

    it("asks for the exact point, bypasses the HTTP cache when forced, and keeps errors", async () => {
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => terrainReply(5));
        vi.stubGlobal("fetch", fetchMock);

        await preflight.fetchTerrain(12.34567, 22);
        expect(preflight.terrain.profile?.launch).toBe(5);
        expect(preflight.terrain.profile?.attribution).toBe("Copernicus DEM GLO-90");
        expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("lat")).toBe("12.34567");
        expect(fetchMock.mock.calls[0][1]?.cache).toBe("default");

        await preflight.fetchTerrain(12.34567, 22, true);
        expect(fetchMock.mock.calls[1][1]?.cache).toBe("reload");

        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response(JSON.stringify({ error: "Elevation unavailable." }), { status: 503 })),
        );
        await preflight.fetchTerrain(13, 23);
        expect(preflight.terrain.error).toBe("Elevation unavailable.");
        expect(preflight.terrain.profile).toBeNull();
        expect(preflight.terrain.loading).toBe(false);
    });

    it("drops a superseded lookup", async () => {
        let answerFirst: (response: Response) => void = () => {};
        const fetchMock = vi
            .fn()
            .mockImplementationOnce(() => new Promise<Response>((resolve) => (answerFirst = resolve)))
            .mockImplementationOnce(async () => terrainReply(9));
        vi.stubGlobal("fetch", fetchMock);

        const first = preflight.fetchTerrain(15, 25);
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
        await preflight.fetchTerrain(16, 26);
        answerFirst(terrainReply(7));
        await first;

        expect(preflight.terrain.profile?.launch).toBe(9);
    });
});

describe("usePreflight stored settings", () => {
    afterEach(() => {
        setConfig({
            preflight_notam_provider: null,
            preflight_notam_faa_api_key: "",
            preflight_notam_openaip_api_key: "",
            preflight_openaip_countries: "",
        });
        vi.resetModules();
    });

    it("ignores stored values of the wrong type", async () => {
        setConfig({
            preflight_notam_provider: "nope",
            preflight_notam_faa_api_key: 7,
            preflight_notam_openaip_api_key: { key: "x" },
            preflight_openaip_countries: 42,
        });
        vi.resetModules();
        const { usePreflight: freshPreflight } = await import("../../src/composables/usePreflight");
        expect(freshPreflight().notamSettings).toMatchObject({
            provider: null,
            faaApiKey: "",
            openAipApiKey: "",
            openAipCountries: "",
        });
    });

    it("keeps valid stored values", async () => {
        setConfig({ preflight_notam_provider: "openaip", preflight_openaip_countries: "CH, AT" });
        vi.resetModules();
        const { usePreflight: freshPreflight } = await import("../../src/composables/usePreflight");
        expect(freshPreflight().notamSettings).toMatchObject({ provider: "openaip", openAipCountries: "CH, AT" });
    });
});
