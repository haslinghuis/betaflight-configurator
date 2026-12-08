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
import {
    ConnectionManager,
    __resetConnectionManagerForTests,
    getConnectionManager,
} from "../../src/js/connection_manager";
import { State, __resetConnectionStateForTests, getConnectionState } from "../../src/js/connection_state";

describe("ConnectionManager — who may take a lease", () => {
    let manager: ConnectionManager;

    beforeEach(() => {
        manager = new ConnectionManager();
    });

    it("gives one session lease, and refuses a second one", () => {
        const session = manager.acquireSession("backend");

        expect(session?.kind).toBe("session");
        expect(manager.acquireSession("other")).toBeNull();
        expect(manager.held.value).toBe(true);
        expect(manager.busy.value).toBe(false);
    });

    it("refuses a session lease while an operation runs", () => {
        manager.acquireOperation("flash");

        expect(manager.acquireSession("backend")).toBeNull();
    });

    it("refuses a second operation lease, and gives one after the first ends", () => {
        const flash = manager.acquireOperation("flash");

        expect(manager.acquireOperation("AutoDetect")).toBeNull();
        expect(manager.busy.value).toBe(true);

        flash?.release();
        expect(manager.busy.value).toBe(false);
        expect(manager.acquireOperation("AutoDetect")?.owner).toBe("AutoDetect");
    });

    // There is no takeover: an operation outside the session waits until the session ends.
    it("refuses an operation without a parent while the session lease is held", () => {
        manager.acquireSession("backend");

        expect(manager.acquireOperation("AutoDetect")).toBeNull();
    });

    it("refuses a child lease whose parent is not the live session lease", () => {
        const session = manager.acquireSession("backend");
        session?.release();
        const next = manager.acquireSession("backend");

        expect(manager.acquireOperation("osd", { parent: session! })).toBeNull();
        expect(manager.acquireOperation("osd", { parent: next! })?.owner).toBe("osd");
    });

    it("ends the child lease when the session lease ends", () => {
        const session = manager.acquireSession("backend")!;
        const upload = manager.acquireOperation("osd", { parent: session })!;

        manager.endSession();

        expect(upload.released).toBe(true);
        expect(manager.busy.value).toBe(false);
        expect(manager.held.value).toBe(false);
    });

    it("ignores a second release", () => {
        const flash = manager.acquireOperation("flash")!;
        flash.release();
        const probe = manager.acquireOperation("AutoDetect")!;

        flash.release();

        expect(probe.released).toBe(false);
        expect(manager.operation).toBe(probe);
    });
});

describe("ConnectionManager.withLease", () => {
    let manager: ConnectionManager;

    beforeEach(() => {
        manager = new ConnectionManager();
    });

    it("runs the operation under a lease and ends it", async () => {
        const result = await manager.withLease("backup", (lease) => {
            expect(manager.busy.value).toBe(true);
            return lease.owner;
        });

        expect(result).toEqual({ acquired: true, value: "backup" });
        expect(manager.busy.value).toBe(false);
    });

    it("ends the lease when the operation throws", async () => {
        await expect(
            manager.withLease("backup", async () => {
                throw new Error("port lost");
            }),
        ).rejects.toThrow("port lost");

        expect(manager.busy.value).toBe(false);
        expect(manager.held.value).toBe(false);
    });

    it("does not run the operation when the lease is refused", async () => {
        manager.acquireOperation("flash");
        let ran = false;

        const result = await manager.withLease("backup", () => {
            ran = true;
        });

        expect(result).toEqual({ acquired: false });
        expect(ran).toBe(false);
    });
});

// Transitional until the flasher and the OSD tab take their own leases.
describe("ConnectionManager.setLegacyLock", () => {
    let manager: ConnectionManager;

    beforeEach(() => {
        manager = new ConnectionManager();
    });

    it("takes a child lease of the session, which ends with the session", () => {
        manager.acquireSession("backend");

        manager.setLegacyLock(true);
        expect(manager.busy.value).toBe(true);

        manager.endSession();
        expect(manager.busy.value).toBe(false);
    });

    it("never ends the lease of another owner", () => {
        const probe = manager.acquireOperation("AutoDetect")!;

        manager.setLegacyLock(false);

        expect(probe.released).toBe(false);
        expect(manager.busy.value).toBe(true);
    });

    it("takes a lease of its own when no session is held", () => {
        manager.setLegacyLock(true);
        expect(manager.operation?.owner).toBe("connectLock");

        manager.setLegacyLock(false);
        expect(manager.busy.value).toBe(false);
    });

    it("does not take the lease while another owner holds it, and leaves that lease alone", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const probe = manager.acquireOperation("AutoDetect")!;

        manager.setLegacyLock(true);

        expect(manager.operation).toBe(probe);
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });
});

describe("the session lease follows the connection state", () => {
    beforeEach(() => {
        __resetConnectionManagerForTests();
        __resetConnectionStateForTests();
    });

    afterEach(() => {
        __resetConnectionManagerForTests();
        __resetConnectionStateForTests();
    });

    it("ends when the state settles to IDLE", () => {
        getConnectionManager().acquireSession("backend");
        getConnectionState().attemptStarted();

        getConnectionState().notifyClosed();

        expect(getConnectionManager().session).toBeNull();
    });

    it("ends when an attempt fails outside a reboot", () => {
        getConnectionManager().acquireSession("backend");

        getConnectionState().setPhase(State.FAILED);

        expect(getConnectionManager().session).toBeNull();
    });

    // The reboot reconnect runs under the lease that the session holds.
    it("stays through a failed retry inside the reboot window, and ends when the window ends", () => {
        getConnectionManager().acquireSession("backend");
        const state = getConnectionState();
        state.requestReboot(10000);
        state.reconnectStarted();

        state.setPhase(State.FAILED);
        state.notifyClosed();
        expect(getConnectionManager().session).not.toBeNull();

        state.concludeReboot(false);
        expect(getConnectionManager().session).toBeNull();
    });

    // A user disconnect settles the phase before the close is complete.
    it("stays while the link is open, and ends when the link closes", () => {
        getConnectionManager().acquireSession("backend");
        const state = getConnectionState();
        state.setLinkOpen(true);

        state.concludeReboot(false); // IDLE, as a user disconnect sets it

        expect(getConnectionManager().session).not.toBeNull();
        state.setLinkOpen(false);
        expect(getConnectionManager().session).toBeNull();
    });

    // The window can end while a retry is in its handshake. The retry can still complete.
    it("stays when the reboot window ends while a retry is in its handshake", () => {
        getConnectionManager().acquireSession("backend");
        const state = getConnectionState();
        state.requestReboot(10000);
        state.reconnectStarted();
        state.setLinkOpen(true);
        state.setPhase(State.HANDSHAKING);

        state.concludeReboot(false);
        expect(getConnectionManager().session).not.toBeNull();

        state.setPhase(State.CONNECTED);
        expect(getConnectionManager().session).not.toBeNull();
    });

    it("stays when the reboot reconnects", () => {
        getConnectionManager().acquireSession("backend");
        getConnectionState().requestReboot(10000);

        getConnectionState().concludeReboot(true);

        expect(getConnectionManager().session).not.toBeNull();
    });
});
