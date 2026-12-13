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

import LoginApi from "./LoginApi";
import { i18n } from "./localization";

/**
 * Client for Betaflight's preflight data service, which serves weather, space weather, elevation,
 * terrain, obstacles and IP location in its own format, so the app never depends on a data provider
 * directly. Each response carries the credit its source requires.
 *
 * Contract: every endpoint is a GET under /v1 returning camelCase JSON, with absent values omitted
 * and times as UTC ISO 8601. Units are SI as noted on each field. Responses are cacheable for
 * weather 10 min, space weather 5 min, obstacles 1 h, elevation and terrain 7 days; IP location
 * and errors are never cached. Errors are `{ "error": string }` with 400 for bad coordinates,
 * 401 for a refused access token, 404 for no IP location, 429 when rate limited and 503 when a
 * source is unavailable.
 */

export const PREFLIGHT_API_URL = "https://preflight.betaflight.com";
const TIMEOUT_MS = 15_000;
const IP_TIMEOUT_MS = 10_000;
const TOKEN_WAIT_MS = 5_000;

export type WeatherCondition =
    | "unknown"
    | "clearSky"
    | "mainlyClear"
    | "partlyCloudy"
    | "overcast"
    | "fog"
    | "rimeFog"
    | "lightDrizzle"
    | "moderateDrizzle"
    | "denseDrizzle"
    | "lightFreezingDrizzle"
    | "denseFreezingDrizzle"
    | "slightRain"
    | "moderateRain"
    | "heavyRain"
    | "lightFreezingRain"
    | "heavyFreezingRain"
    | "slightSnow"
    | "moderateSnow"
    | "heavySnow"
    | "snowGrains"
    | "slightRainShowers"
    | "moderateRainShowers"
    | "violentRainShowers"
    | "slightSnowShowers"
    | "heavySnowShowers"
    | "thunderstorm"
    | "thunderstormSlightHail"
    | "thunderstormHeavyHail";

/** Absent values are omitted from the JSON, so every reading may be undefined. */
export interface WeatherReport {
    location: { lat: number; lon: number; timezone?: string; utcOffsetSeconds?: number };
    current?: {
        time: string;
        /** °C */
        temperature?: number;
        /** % */
        humidity?: number;
        /** °C */
        dewPoint?: number;
        /** °C */
        apparentTemperature?: number;
        /** mm */
        precipitation?: number;
        /** mm */
        rain?: number;
        /** m/s at 10 m */
        windSpeed?: number;
        /** degrees the wind comes from */
        windDirection?: number;
        /** m/s */
        windGusts?: number;
        /** % */
        cloudCover?: number;
        /** m */
        visibility?: number;
        /** hPa */
        pressureMsl?: number;
        isDay?: boolean;
        condition: WeatherCondition;
    };
    hourly?: {
        time: string;
        /** m/s */
        windSpeed10m?: number;
        /** m/s */
        windSpeed80m?: number;
        /** m/s */
        windSpeed120m?: number;
        /** m/s */
        windGusts?: number;
        /** % */
        precipitationProbability?: number;
        /** m */
        visibility?: number;
        /** % */
        cloudCover?: number;
        /** °C */
        temperature?: number;
        /** °C */
        dewPoint?: number;
    }[];
    daily?: {
        /** local date at the location, YYYY-MM-DD */
        date: string;
        condition: WeatherCondition;
        /** °C */
        temperatureMax?: number;
        /** °C */
        temperatureMin?: number;
        /** m/s */
        windSpeedMax?: number;
        /** m/s */
        windGustsMax?: number;
        /** % */
        precipitationProbabilityMax?: number;
        sunrise?: string;
        sunset?: string;
        /** s */
        daylightDuration?: number;
        uvIndexMax?: number;
    }[];
    attribution: string;
}

export interface SpaceWeatherReport {
    /** planetary K index, 0 to 9 */
    kp?: number;
    kpTime?: string;
    /** NOAA G, S and R scales for today, 0 to 5 */
    scales?: { geomagnetic?: number; solarRadiation?: number; radioBlackout?: number };
    attribution: string;
}

export interface ElevationReport {
    /** m above mean sea level */
    elevation: number;
    attribution: string;
}

export interface TerrainReport {
    /** ground at the launch point, m above mean sea level */
    launch: number;
    /** m from the launch point, shared by every ray, out to 2000 */
    distances: number[];
    /** ground height in m above mean sea level, one row per bearing, one value per distance */
    rays: number[][];
    attribution: string;
}

export type ObstacleKind = "powerLine" | "windTurbine" | "mast" | "aerialway";

export interface ObstacleReport {
    /** m */
    radius: number;
    /** nearest first */
    items: {
        id: string;
        kind: ObstacleKind;
        name?: string;
        /** m */
        distance: number;
        /** m */
        height?: number;
        /** V */
        voltage?: number;
    }[];
    /** when the source data was extracted */
    dataDate: string;
    attribution: string;
    attributionUrl?: string;
}

export interface IpLocationReport {
    lat: number;
    lon: number;
    city?: string;
    countryCode?: string;
    attribution: string;
}

export class PreflightApiError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
        this.name = "PreflightApiError";
    }
}

type AccessTokenSource = Pick<LoginApi, "getAccessToken">;

/** The app's language as a BCP 47 tag, e.g. "pt-BR", so the service can answer in it. */
function appLanguage(): string {
    return (i18n.getCurrentLocale() || "en").replaceAll("_", "-");
}

export default class PreflightApi {
    constructor(
        private readonly loginApi: AccessTokenSource | null = new LoginApi(),
        private readonly language: () => string = appLanguage,
    ) {}

    weather(lat: number, lon: number): Promise<WeatherReport> {
        return this.get("/v1/weather", { lat, lon });
    }

    spaceWeather(): Promise<SpaceWeatherReport> {
        return this.get("/v1/space-weather");
    }

    elevation(lat: number, lon: number): Promise<ElevationReport> {
        return this.get("/v1/elevation", { lat, lon });
    }

    /** @param reload  bypass the HTTP cache, e.g. for a retry. */
    terrain(lat: number, lon: number, reload = false): Promise<TerrainReport> {
        return this.get("/v1/terrain", { lat, lon }, reload);
    }

    /** @param reload  bypass the HTTP cache, e.g. for a retry. */
    obstacles(lat: number, lon: number, reload = false): Promise<ObstacleReport> {
        return this.get("/v1/obstacles", { lat, lon }, reload);
    }

    /** The caller's approximate location from its IP address, or null when there is none. */
    async ipLocation(): Promise<IpLocationReport | null> {
        try {
            return await this.get<IpLocationReport>("/v1/ip-location", undefined, false, IP_TIMEOUT_MS);
        } catch (err) {
            if (err instanceof PreflightApiError && err.status === 404) {
                return null;
            }
            throw err;
        }
    }

    /** @param timeoutMs  the whole lookup's deadline, including the wait for a login token. */
    private async get<T>(
        path: string,
        query?: Record<string, number>,
        reload = false,
        timeoutMs = TIMEOUT_MS,
    ): Promise<T> {
        const url = new URL(path, PREFLIGHT_API_URL);
        for (const [name, value] of Object.entries(query ?? {})) {
            url.searchParams.set(name, value.toFixed(5));
        }
        const cache: RequestCache = reload ? "reload" : "default";
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const token = await this.accessToken();
            let response = await this.send(url, cache, token, controller.signal);
            // A token the service refuses (expired or revoked) shouldn't cost the user their data.
            if (response.status === 401 && token) {
                response = await this.send(url, cache, null, controller.signal);
            }
            if (!response.ok) {
                const body = await response.json().catch(() => null);
                throw new PreflightApiError(
                    response.status,
                    body?.error ?? `Preflight service error: ${response.status}`,
                );
            }
            return (await response.json()) as T;
        } catch (err) {
            if (controller.signal.aborted) {
                throw new Error("Preflight service request timed out");
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    /** The access token when signed in, or null so the lookup goes anonymously if login is slow or failing. */
    private async accessToken(): Promise<string | null> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const gaveUp = new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), TOKEN_WAIT_MS);
        });
        try {
            const token = this.loginApi?.getAccessToken().catch(() => null) ?? null;
            return (await Promise.race([token, gaveUp])) ?? null;
        } finally {
            clearTimeout(timer);
        }
    }

    private send(url: URL, cache: RequestCache, token: string | null, signal: AbortSignal): Promise<Response> {
        return fetch(url, {
            cache,
            signal,
            headers: {
                "Accept-Language": this.language(),
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
        });
    }
}

export const preflightApi = new PreflightApi();
