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
import PreflightApi, { PreflightApiError } from "../../src/js/PreflightApi";
import { i18n } from "../../src/js/localization";

function reply(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function requestOf(call: unknown[]): { url: string; init: RequestInit } {
    return { url: String(call[0]), init: call[1] as RequestInit };
}

describe("PreflightApi", () => {
    let fetchMock: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        fetchMock = vi.spyOn(globalThis, "fetch");
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("asks for a point anonymously when not signed in", async () => {
        fetchMock.mockResolvedValue(reply(200, { elevation: 38.1, attribution: "DEM" }));
        const api = new PreflightApi({ getAccessToken: async () => null }, () => "en");

        const report = await api.elevation(-33.87, 151.2);

        expect(report.elevation).toBe(38.1);
        const { url, init } = requestOf(fetchMock.mock.calls[0]);
        expect(url).toBe("https://preflight.betaflight.com/v1/elevation?lat=-33.87000&lon=151.20000");
        expect(init.headers).toEqual({ "Accept-Language": "en" });
        expect(init.cache).toBe("default");
    });

    it("sends the access token when signed in", async () => {
        fetchMock.mockResolvedValue(reply(200, { kp: 2, attribution: "NOAA" }));
        const api = new PreflightApi({ getAccessToken: async () => "token-1" }, () => "de");

        await api.spaceWeather();

        expect(requestOf(fetchMock.mock.calls[0]).init.headers).toEqual({
            "Accept-Language": "de",
            Authorization: "Bearer token-1",
        });
    });

    it("retries once without the token when the service refuses it", async () => {
        fetchMock
            .mockResolvedValueOnce(reply(401, { error: "Invalid or expired token." }))
            .mockResolvedValueOnce(reply(200, { kp: 2, attribution: "NOAA" }));
        const api = new PreflightApi({ getAccessToken: async () => "stale" }, () => "en");

        expect((await api.spaceWeather()).kp).toBe(2);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(requestOf(fetchMock.mock.calls[1]).init.headers).toEqual({ "Accept-Language": "en" });
    });

    it("still works when the token can't be obtained", async () => {
        fetchMock.mockResolvedValue(reply(200, { kp: 2, attribution: "NOAA" }));
        const api = new PreflightApi({
            getAccessToken: async () => {
                throw new Error("offline");
            },
        });

        expect((await api.spaceWeather()).kp).toBe(2);
    });

    it("goes anonymously when the token takes too long", async () => {
        vi.useFakeTimers();
        fetchMock.mockResolvedValue(reply(200, { kp: 2, attribution: "NOAA" }));
        const api = new PreflightApi({ getAccessToken: () => new Promise<string>(() => {}) }, () => "en");

        const lookup = api.spaceWeather();
        await vi.advanceTimersByTimeAsync(5_000);

        expect((await lookup).kp).toBe(2);
        expect(requestOf(fetchMock.mock.calls[0]).init.headers).toEqual({ "Accept-Language": "en" });
    });

    it("times out when the response body stalls", async () => {
        vi.useFakeTimers();
        fetchMock.mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
            const body = new ReadableStream({
                start(controller) {
                    init?.signal?.addEventListener("abort", () =>
                        controller.error(new DOMException("Aborted", "AbortError")),
                    );
                },
            });
            return new Response(body, { status: 200 });
        });
        const api = new PreflightApi(null, () => "en");

        const lookup = api.spaceWeather();
        const failed = expect(lookup).rejects.toThrow("Preflight service request timed out");
        await vi.advanceTimersByTimeAsync(15_000);

        await failed;
    });

    it("reports a 401 that the anonymous retry also gets", async () => {
        fetchMock.mockResolvedValue(reply(401, { error: "Invalid or expired token." }));
        const api = new PreflightApi({ getAccessToken: async () => "stale" }, () => "en");

        await expect(api.spaceWeather()).rejects.toMatchObject({ status: 401, message: "Invalid or expired token." });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("reports the status when the error body isn't JSON", async () => {
        fetchMock.mockResolvedValue(new Response("<html>Bad gateway</html>", { status: 502 }));
        const api = new PreflightApi(null, () => "en");

        await expect(api.spaceWeather()).rejects.toMatchObject({
            status: 502,
            message: "Preflight service error: 502",
        });
    });

    it("gives up on the IP location sooner, counting the wait for a token", async () => {
        vi.useFakeTimers();
        fetchMock.mockImplementation(
            (_input: RequestInfo | URL, init?: RequestInit) =>
                new Promise<Response>((_resolve, reject) => {
                    init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
                }),
        );
        const api = new PreflightApi({ getAccessToken: () => new Promise<string>(() => {}) }, () => "en");

        const lookup = api.ipLocation();
        const failed = expect(lookup).rejects.toThrow("Preflight service request timed out");
        await vi.advanceTimersByTimeAsync(9_999);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);

        await failed;
    });

    it("reports the service's error message and status", async () => {
        fetchMock.mockResolvedValue(reply(503, { error: "Obstacles unavailable." }));
        const api = new PreflightApi(null);

        const error = await api.obstacles(1, 2).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(PreflightApiError);
        expect((error as PreflightApiError).status).toBe(503);
        expect((error as PreflightApiError).message).toBe("Obstacles unavailable.");
    });

    it("bypasses the HTTP cache when reloading obstacles", async () => {
        fetchMock.mockResolvedValue(reply(200, { radius: 500, items: [], dataDate: "", attribution: "OSM" }));

        await new PreflightApi(null).obstacles(1, 2, true);

        expect(requestOf(fetchMock.mock.calls[0]).init.cache).toBe("reload");
    });

    it("sends the app's language as a language tag", async () => {
        fetchMock.mockResolvedValue(reply(200, { kp: 2, attribution: "NOAA" }));
        vi.spyOn(i18n, "getCurrentLocale").mockReturnValue("pt_BR");

        await new PreflightApi(null).spaceWeather();

        expect(requestOf(fetchMock.mock.calls[0]).init.headers).toEqual({ "Accept-Language": "pt-BR" });
    });

    it("returns no IP location when the address has none", async () => {
        fetchMock.mockResolvedValue(reply(404, { error: "No location for this address." }));

        expect(await new PreflightApi(null).ipLocation()).toBeNull();
    });
});
