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
import { createPinia, setActivePinia } from "pinia";

// ---------------------------------------------------------------------------
// useConnectionStore owns the connection state and is a reactive read-model over the device
// picker and the lock manager. The store's heavy legacy collaborators are stubbed.
// ---------------------------------------------------------------------------

const mspCleanup = vi.hoisted(() => vi.fn());

// The stub is reactive because the real module is — device_handler exports
// reactive(new DeviceHandler()). The store reads it through computed(), which only invalidates
// on a reactive source, so a plain object literal here would stub out the very property the
// store depends on and quietly freeze selectedDevice at its initial value.
vi.mock("../../src/js/device_handler", async () => {
    const { reactive } = await import("vue");
    return { default: reactive({ devicePicker: { selectedDevice: "noselection" } }) };
});
vi.mock("../../src/js/msp", () => ({ default: { callbacks_cleanup: mspCleanup } }));

import { useConnectionStore } from "../../src/stores/connection";
import { __resetConnectionManagerForTests, getConnectionManager } from "../../src/js/connection_manager";

beforeEach(() => {
    setActivePinia(createPinia());
    __resetConnectionManagerForTests();
    mspCleanup.mockClear();
});

afterEach(() => {
    __resetConnectionManagerForTests();
});

describe("store owns connection-target state (folded from GuiControl)", () => {
    it("connectingTo / connectedTo are store-owned, writable, default null", () => {
        const store = useConnectionStore();
        expect(store.connectingTo).toBeNull();
        expect(store.connectedTo).toBeNull();

        store.connectingTo = { type: "serial", id: "serial_1" };
        store.connectedTo = { type: "manual", target: "tcp://10.0.0.1:5761" };
        expect(store.connectingTo).toEqual({ type: "serial", id: "serial_1" });
        expect(store.connectedTo).toEqual({ type: "manual", target: "tcp://10.0.0.1:5761" });
    });

    it("flashingInProgress is store-owned, writable, default false", () => {
        const store = useConnectionStore();
        expect(store.flashingInProgress).toBe(false);

        store.flashingInProgress = true;
        expect(store.flashingInProgress).toBe(true);
    });

    it("clears a target back to null", () => {
        const store = useConnectionStore();
        store.connectedTo = { type: "serial", id: "serial_1" };

        store.connectedTo = null;

        expect(store.connectedTo).toBeNull();
    });
});

describe("connectLock reads the connection manager", () => {
    it("is true while an operation lease is held", () => {
        const store = useConnectionStore();
        expect(store.connectLock).toBe(false);

        const lease = getConnectionManager().acquireOperation("flash");
        expect(store.connectLock).toBe(true);

        lease?.release();
        expect(store.connectLock).toBe(false);
    });

    it("is false while only the session lease is held", () => {
        getConnectionManager().acquireSession("session");
        expect(useConnectionStore().connectLock).toBe(false);
    });

    // Transitional, until the flasher and the OSD tab take their own leases.
    it("takes and ends the transitional lock when written", () => {
        const store = useConnectionStore();
        store.connectLock = true;
        expect(store.connectLock).toBe(true);
        store.connectLock = false;
        expect(store.connectLock).toBe(false);
    });

    it("does not end the lease of another owner when written false", () => {
        const store = useConnectionStore();
        getConnectionManager().acquireOperation("AutoDetect");

        store.connectLock = false;

        expect(store.connectLock).toBe(true);
        expect(getConnectionManager().operation?.owner).toBe("AutoDetect");
    });
});

// These used to be get/set proxies over the CONFIGURATOR singleton; the store now owns them.
describe("store owns the connection flags (was CONFIGURATOR)", () => {
    it.each(["connectionValid", "virtualMode", "cliActive", "cliValid"] as const)(
        "%s is store-owned, writable, default false",
        (field) => {
            const store = useConnectionStore();
            expect(store[field]).toBe(false);

            store[field] = true;

            expect(store[field]).toBe(true);
        },
    );

    // A fresh Pinia must start disconnected: the flags no longer live in a module-level
    // singleton that would carry one test's (or session's) state into the next.
    it("starts from the defaults in a fresh Pinia", () => {
        const previous = useConnectionStore();
        previous.connectionValid = true;
        previous.virtualApiVersion = "1.48.0";

        setActivePinia(createPinia());
        const connectionStore = useConnectionStore();

        expect(connectionStore.connectionValid).toBe(false);
        expect(connectionStore.virtualApiVersion).toBe("0.0.1");
    });
});

describe("live data refresh control", () => {
    it("starts unpaused and toggles via the actions", () => {
        const store = useConnectionStore();
        expect(store.liveDataPaused).toBe(false);

        store.pauseLiveData();
        expect(store.liveDataPaused).toBe(true);

        store.resumeLiveData();
        expect(store.liveDataPaused).toBe(false);
    });
});

describe("clearMspQueue", () => {
    // The dynamic import is what keeps the store out of the msp -> store import cycle, so the
    // returned promise is the only way a caller can await the drain before the next handshake.
    it("returns a promise that resolves once the MSP queue has been drained", async () => {
        const store = useConnectionStore();

        const pending = store.clearMspQueue();
        expect(pending).toBeInstanceOf(Promise);

        await pending;

        expect(mspCleanup).toHaveBeenCalledTimes(1);
    });
});
