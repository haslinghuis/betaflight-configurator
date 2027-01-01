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

vi.mock("../../src/js/ConfigStorage", () => ({ get: vi.fn(() => ({})), set: vi.fn(), remove: vi.fn() }));
vi.mock("@simplewebauthn/browser", () => ({
    browserSupportsWebAuthn: vi.fn(() => true),
    startAuthentication: vi.fn(),
}));

import { startAuthentication } from "@simplewebauthn/browser";
import { get as getConfig, remove as removeConfig, set as setConfig } from "../../src/js/ConfigStorage";
import LoginApi from "../../src/js/LoginApi";

let stored: Record<string, unknown>;

beforeEach(() => {
    stored = {};
    vi.mocked(getConfig).mockImplementation((key: unknown) => ({ [key as string]: stored[key as string] }));
    vi.mocked(setConfig).mockImplementation((values: Record<string, unknown>) => Object.assign(stored, values));
    vi.mocked(removeConfig).mockImplementation((key: unknown) => delete stored[key as string]);
});

describe("LoginApi stored tokens", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("loads the user token from its stored record", () => {
        vi.mocked(getConfig).mockImplementation((key: unknown) => (key === "userToken" ? { userToken: "stored" } : {}));
        const api = new LoginApi();

        expect(api.userToken()).toBe(true);
        expect(api._userToken).toBe("stored");
    });

    it("reports no user token when none is stored", () => {
        const api = new LoginApi();

        expect(api.userToken()).toBe(false);
        expect(api._userToken).toBeNull();
    });

    it("uses a stored access token that is still valid without asking the server", async () => {
        const expiry = Date.now() + 60 * 60 * 1000;
        vi.mocked(getConfig).mockImplementation((key: unknown) =>
            key === "accessToken" ? { accessToken: { token: "access", expiry } } : {},
        );
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        const api = new LoginApi();

        await expect(api.accessToken()).resolves.toBe(true);
        expect(api._accessToken).toBe("access");
        expect(api._accessExpiryMs).toBe(expiry);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe("LoginApi.checkToken", () => {
    const tokenRequests = (fetchMock: ReturnType<typeof vi.fn>) =>
        fetchMock.mock.calls.filter((call) => String(call[0]).endsWith("/api/token"));

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("shares one refresh between concurrent callers", async () => {
        const expiry = new Date(Date.now() + 60 * 60 * 1000).toISOString();
        const fetchMock = vi.fn(async () => Response.json({ token: "access", expiry }));
        vi.stubGlobal("fetch", fetchMock);
        const api = new LoginApi();
        stored.userToken = "user";

        const results = await Promise.all(Array.from({ length: 5 }, () => api.checkToken()));

        expect(results).toEqual([true, true, true, true, true]);
        expect(tokenRequests(fetchMock)).toHaveLength(1);
    });

    it("stays signed in when the login service can't be reached", async () => {
        const fetchMock = vi.fn(async () => {
            throw new TypeError("Failed to fetch");
        });
        vi.stubGlobal("fetch", fetchMock);
        vi.spyOn(console, "error").mockImplementation(() => {});
        const api = new LoginApi();
        stored.userToken = "user";

        await expect(api.checkToken()).resolves.toBe(false);
        expect(api._userToken).toBe("user");
        expect(tokenRequests(fetchMock)).toHaveLength(1);
    });

    it("stays signed in when the login service fails", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("unavailable", { status: 503 })),
        );
        vi.spyOn(console, "error").mockImplementation(() => {});
        const api = new LoginApi();
        stored.userToken = "user";

        await expect(api.checkToken()).resolves.toBe(false);
        expect(api._userToken).toBe("user");
    });

    it("gives up on a stalled refresh, and tries again next time", async () => {
        vi.useFakeTimers();
        const fetchMock = vi.fn(
            (_input: RequestInfo | URL, init?: RequestInit) =>
                new Promise<Response>((_resolve, reject) => {
                    init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
                }),
        );
        vi.stubGlobal("fetch", fetchMock);
        vi.spyOn(console, "error").mockImplementation(() => {});
        const api = new LoginApi();
        stored.userToken = "user";

        try {
            const first = api.checkToken();
            await vi.advanceTimersByTimeAsync(15_000);
            await expect(first).resolves.toBe(false);
            expect(api._userToken).toBe("user");

            void api.checkToken();
            expect(tokenRequests(fetchMock)).toHaveLength(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it("uses the token a new login issues, and a late refusal of the old one doesn't sign it out", async () => {
        let refuseOld: (response: Response) => void = () => {};
        const expiry = new Date(Date.now() + 60 * 60 * 1000).toISOString();
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url.includes("/verify/")) {
                return Response.json({ token: "new" });
            }
            const auth = (init?.headers as Record<string, string>).Authorization;
            if (auth === "Bearer old") {
                return new Promise<Response>((resolve) => (refuseOld = resolve));
            }
            return Response.json({ token: "access-new", expiry });
        });
        vi.stubGlobal("fetch", fetchMock);
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const api = new LoginApi();
        stored.userToken = "old";

        const oldRefresh = api.checkToken();
        await api.verifyLogin("pilot@example.com", "123456");
        refuseOld(new Response("", { status: 401 }));
        await oldRefresh;

        expect(api._userToken).toBe("new");
        expect(api._accessToken).toBe("access-new");
        const lastTokenRequest = tokenRequests(fetchMock).at(-1);
        expect((lastTokenRequest?.[1] as RequestInit).headers).toMatchObject({ Authorization: "Bearer new" });
    });

    it("signs out when the login is refused", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("", { status: 401 })),
        );
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const api = new LoginApi();
        stored.userToken = "user";

        await expect(api.checkToken()).resolves.toBe(false);
        expect(api._userToken).toBeNull();
    });

    it("doesn't sign out a login made through another instance while refreshing", async () => {
        let refuseOld: (response: Response) => void = () => {};
        const fetchMock = vi.fn((input: RequestInfo | URL) =>
            String(input).endsWith("/api/token")
                ? new Promise<Response>((resolve) => (refuseOld = resolve))
                : Promise.resolve(new Response("")),
        );
        vi.stubGlobal("fetch", fetchMock);
        vi.spyOn(console, "warn").mockImplementation(() => {});
        stored.userToken = "old";
        const preflight = new LoginApi();

        const refreshing = preflight.checkToken();
        await vi.waitFor(() => expect(tokenRequests(fetchMock)).toHaveLength(1));
        stored.userToken = "new";
        refuseOld(new Response("", { status: 401 }));

        await expect(refreshing).resolves.toBe(false);
        expect(stored.userToken).toBe("new");
        expect(preflight.userToken()).toBe(true);
        expect(preflight._userToken).toBe("new");
    });

    it("doesn't make a new login wait for the refresh of the old one", async () => {
        let answerOld: (response: Response) => void = () => {};
        const fetchMock = vi.fn(() => new Promise<Response>((resolve) => (answerOld = resolve)));
        vi.stubGlobal("fetch", fetchMock);
        vi.spyOn(console, "error").mockImplementation(() => {});
        stored.userToken = "old";
        const preflight = new LoginApi();
        const expiry = Date.now() + 60 * 60 * 1000;

        const refreshing = preflight.getAccessToken();
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
        stored.userToken = "new";
        stored.accessToken = { token: "access-for-new", expiry };

        await expect(preflight.getAccessToken()).resolves.toBe("access-for-new");

        answerOld(Response.json({ token: "access-for-old", expiry: new Date(expiry).toISOString() }));
        await refreshing;
        await expect(preflight.getAccessToken()).resolves.toBe("access-for-new");
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it("doesn't wait for the token revocation after a refusal", async () => {
        const fetchMock = vi.fn((input: RequestInfo | URL) =>
            String(input).endsWith("/api/token")
                ? Promise.resolve(new Response("", { status: 401 }))
                : new Promise<Response>(() => {}),
        );
        vi.stubGlobal("fetch", fetchMock);
        vi.spyOn(console, "warn").mockImplementation(() => {});
        stored.userToken = "user";
        const api = new LoginApi();

        await expect(api.checkToken()).resolves.toBe(false);
        expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("/api/user/tokens/current"), expect.anything());
        expect(stored.userToken).toBeUndefined();
    });

    it("follows a sign-out or new login made through another instance", async () => {
        const expiry = new Date(Date.now() + 60 * 60 * 1000).toISOString();
        vi.stubGlobal(
            "fetch",
            vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
                const auth = (init?.headers as Record<string, string>).Authorization;
                return Response.json({ token: `access-for-${auth.slice(7)}`, expiry });
            }),
        );
        stored.userToken = "first";
        const preflight = new LoginApi();
        const manager = new LoginApi();
        await expect(preflight.getAccessToken()).resolves.toBe("access-for-first");

        await manager.signOut();
        await expect(preflight.getAccessToken()).resolves.toBeNull();

        stored.userToken = "second";
        await expect(preflight.getAccessToken()).resolves.toBe("access-for-second");
    });
});

describe("LoginApi.verifyAssertion", () => {
    const options = { challenge: "c" };

    afterEach(() => {
        vi.mocked(startAuthentication).mockReset();
    });

    it("treats an aborted authentication as a no-op", async () => {
        vi.mocked(startAuthentication).mockRejectedValue(new DOMException("aborted", "AbortError"));

        await expect(new LoginApi().verifyAssertion("key", options)).resolves.toBeUndefined();
    });

    it("rethrows any other failure", async () => {
        const failure = new Error("not allowed");
        vi.mocked(startAuthentication).mockRejectedValue(failure);

        await expect(new LoginApi().verifyAssertion("key", options)).rejects.toBe(failure);
    });
});

describe("LoginApi.signOut", () => {
    let finishRevocation: () => void;
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        fetchMock = vi.fn(
            () =>
                new Promise((resolve) => {
                    finishRevocation = () => resolve({ ok: true });
                }),
        );
        vi.stubGlobal("fetch", fetchMock);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("clears the local session without waiting for the token revocation", async () => {
        stored.userToken = "old-token";
        const api = new LoginApi();

        const signingOut = api.signOut();

        // A login made while the revocation is in flight must not be wiped when it lands.
        expect(stored.userToken).toBeUndefined();
        stored.userToken = "new-token";
        finishRevocation();
        await signingOut;

        expect(stored.userToken).toBe("new-token");
        expect(api.userToken()).toBe(true);
        expect(api._userToken).toBe("new-token");
    });

    it("revokes the token the session had, not whatever replaced it", () => {
        stored.userToken = "old-token";
        const api = new LoginApi();

        void api.signOut();

        expect(fetchMock).toHaveBeenCalledWith(
            expect.stringContaining("/api/user/tokens/current"),
            expect.objectContaining({ headers: { Authorization: "Bearer old-token" } }),
        );
    });
});
