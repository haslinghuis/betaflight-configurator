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

const connection = vi.hoisted(() => ({ online: true }));

vi.mock("../../src/js/utils/connection", () => ({
    ispConnected: () => connection.online,
}));

const showYesNo = vi.hoisted(() => vi.fn<(title: string, text: string, options?: unknown) => Promise<boolean>>());

vi.mock("../../src/composables/useDialog", () => ({ useDialog: () => ({ showYesNo }) }));

vi.mock("../../src/js/localization", () => ({
    i18n: { getMessage: (key: string) => key, getCurrentLocale: () => "en" },
}));

import { get as getConfig, set as setConfig } from "../../src/js/ConfigStorage";
import { IP_GEOLOCATION_CONSENT_KEY, ipCoordinates } from "../../src/js/utils/ipGeolocation";

const okResponse = (body: unknown) => ({ ok: true, json: async () => body });

describe("ipCoordinates", () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        localStorage.clear();
        connection.online = true;
        fetchMock = vi
            .fn()
            .mockResolvedValue(
                okResponse({ lat: -27.47, lon: 153.02, attribution: "IP Geolocation by DB-IP (CC BY 4.0)" }),
            );
        showYesNo.mockReset();
        vi.stubGlobal("fetch", fetchMock);
        // The Tauri dialog plugin makes confirm() async, so its result is always truthy.
        vi.stubGlobal("confirm", async () => false);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    const storedConsent = () => getConfig(IP_GEOLOCATION_CONSENT_KEY)[IP_GEOLOCATION_CONSENT_KEY];
    const grantConsent = () => setConfig({ [IP_GEOLOCATION_CONSENT_KEY]: true });

    it("sends nothing without consent when not allowed to ask", async () => {
        expect(await ipCoordinates(false)).toBeNull();
        expect(showYesNo).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("sends nothing when the user declines", async () => {
        showYesNo.mockResolvedValue(false);

        expect(await ipCoordinates(true)).toBeNull();
        expect(showYesNo).toHaveBeenCalledWith("preflightIpConsentTitle", "preflightIpConsentPrompt", {
            yesText: "preflightIpConsentAllow",
            noText: "preflightIpConsentDeny",
        });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(storedConsent()).toBeFalsy();
    });

    it("stores and sends nothing until the user answers", async () => {
        let answer: (allowed: boolean) => void = () => {};
        showYesNo.mockReturnValue(new Promise((resolve) => (answer = resolve)));

        const result = ipCoordinates(true);
        await vi.waitFor(() => expect(showYesNo).toHaveBeenCalledOnce());
        expect(fetchMock).not.toHaveBeenCalled();
        expect(storedConsent()).toBeFalsy();

        answer(false);
        expect(await result).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("remembers a yes and returns the coordinates", async () => {
        showYesNo.mockResolvedValue(true);

        expect(await ipCoordinates(true)).toEqual({ lat: -27.47, lon: 153.02 });
        expect(String(fetchMock.mock.calls[0][0])).toBe("https://preflight.betaflight.com/v1/ip-location");
        expect(storedConsent()).toBe(true);
    });

    it("uses stored consent without asking again", async () => {
        grantConsent();

        expect(await ipCoordinates(false)).toEqual({ lat: -27.47, lon: 153.02 });
        expect(showYesNo).not.toHaveBeenCalled();
    });

    it.each([
        ["for the earlier provider", "preflight_ip_geolocation_consent"],
        ["without an answer on Tauri desktop", "preflight_ip_geolocation_consent_v2"],
    ])("asks again when consent was only stored %s", async (_reason, key) => {
        setConfig({ [key]: true });
        showYesNo.mockResolvedValue(false);

        expect(await ipCoordinates(true)).toBeNull();
        expect(showYesNo).toHaveBeenCalledWith("preflightIpConsentTitle", "preflightIpConsentPrompt", {
            yesText: "preflightIpConsentAllow",
            noText: "preflightIpConsentDeny",
        });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("treats anything but a stored true as no consent", async () => {
        setConfig({ [IP_GEOLOCATION_CONSENT_KEY]: "false" });

        expect(await ipCoordinates(false)).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("stays offline when internet access is disabled or metered", async () => {
        grantConsent();
        connection.online = false;

        expect(await ipCoordinates(true)).toBeNull();
        expect(showYesNo).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns null for a failed or malformed response", async () => {
        grantConsent();

        fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({}) });
        expect(await ipCoordinates(false)).toBeNull();

        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ error: "No location for this address." }), { status: 404 }),
        );
        expect(await ipCoordinates(false)).toBeNull();

        fetchMock.mockResolvedValueOnce(okResponse({ lat: "n/a" }));
        expect(await ipCoordinates(false)).toBeNull();

        fetchMock.mockResolvedValueOnce(okResponse({ lat: 200, lon: 153.02 }));
        expect(await ipCoordinates(false)).toBeNull();

        fetchMock.mockRejectedValueOnce(new Error("network"));
        expect(await ipCoordinates(false)).toBeNull();
    });
});
