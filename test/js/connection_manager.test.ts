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
import { ConnectionManager, registerLeaseLink, type LeaseLink } from "../../src/js/connection_manager";
import type { ConnectableAddress } from "../../src/js/device_address";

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

        manager.session?.release();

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

describe("ConnectionManager.endSessionOperation", () => {
    let manager: ConnectionManager;

    beforeEach(() => {
        manager = new ConnectionManager();
    });

    it("ends the child lease of the session and keeps the session lease", () => {
        const session = manager.acquireSession("backend")!;
        const upload = manager.acquireOperation("osd_font_upload", { parent: session })!;

        manager.endSessionOperation();

        expect(upload.released).toBe(true);
        expect(manager.busy.value).toBe(false);
        expect(session.released).toBe(false);
        expect(manager.session).toBe(session);
    });

    it("never ends an operation lease that is not a child of the session", () => {
        const flash = manager.acquireOperation("firmware_flasher")!;

        manager.endSessionOperation();

        expect(flash.released).toBe(false);
        expect(manager.busy.value).toBe(true);
    });
});

describe("the link calls of a lease", () => {
    const address: ConnectableAddress = { type: "serial", id: "serial_1" };
    const nativePort = { readable: null };
    let manager: ConnectionManager;
    let link: { [K in keyof LeaseLink]: ReturnType<typeof vi.fn> };

    beforeEach(() => {
        manager = new ConnectionManager();
        link = {
            connect: vi.fn(async () => true),
            disconnect: vi.fn(async () => true),
            cancelPendingOpen: vi.fn(),
            forceClose: vi.fn(),
            takeNativePort: vi.fn(async () => nativePort),
            refuseConnect: vi.fn(),
        };
        registerLeaseLink(link as unknown as LeaseLink);
    });

    afterEach(() => {
        registerLeaseLink(null);
    });

    // Discovery keeps the selection on the device of the link that the lease opened.
    it("records the address of the link that it opened, until it closes it", async () => {
        const lease = manager.acquireOperation("auto_backup")!;
        expect(lease.linkAddress).toBeNull();

        await lease.connect(address);
        expect(lease.linkAddress).toEqual(address);

        await lease.disconnect();
        expect(lease.linkAddress).toBeNull();
    });

    it("records no address when the open fails or is refused", async () => {
        const lease = manager.acquireOperation("auto_backup")!;
        link.connect.mockResolvedValueOnce(false);
        await lease.connect(address);
        expect(lease.linkAddress).toBeNull();

        lease.release();
        await lease.connect(address);
        expect(lease.linkAddress).toBeNull();
    });

    it("opens and closes the link while the lease is held", async () => {
        const lease = manager.acquireOperation("flash")!;
        const callback = vi.fn();

        expect(await lease.connect(address, { baudRate: 115200 }, callback)).toBe(true);
        expect(link.connect).toHaveBeenCalledWith(address, { baudRate: 115200 }, callback);
        expect(await lease.disconnect(callback)).toBe(true);
        expect(link.disconnect).toHaveBeenCalledWith(callback);
        lease.cancelPendingOpen();
        expect(link.cancelPendingOpen).toHaveBeenCalledTimes(1);
    });

    it("refuses a connect after the lease ended, and reports it as a failed open", async () => {
        const lease = manager.acquireSession("backend")!;
        lease.release();
        const callback = vi.fn();

        expect(await lease.connect(address, undefined, callback)).toBe(false);

        expect(link.connect).not.toHaveBeenCalled();
        // The owners that wait for the "connect" event see the failure.
        expect(link.refuseConnect).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenCalledWith(false);
    });

    it("closes the link after the lease ended while no other lease is held", async () => {
        const lease = manager.acquireSession("backend")!;
        lease.release();

        expect(await lease.disconnect()).toBe(true);
        lease.cancelPendingOpen();

        expect(link.disconnect).toHaveBeenCalledTimes(1);
        expect(link.cancelPendingOpen).toHaveBeenCalledTimes(1);
    });

    it("does not close the link of a later owner", async () => {
        const probe = manager.acquireOperation("AutoDetect")!;
        probe.release();
        manager.acquireOperation("flash");
        const callback = vi.fn();

        expect(await probe.disconnect(callback)).toBe(false);
        probe.cancelPendingOpen();

        expect(link.disconnect).not.toHaveBeenCalled();
        expect(link.cancelPendingOpen).not.toHaveBeenCalled();
        // The caller still gets its callback, so its flow ends.
        expect(callback).toHaveBeenCalledWith(false);
    });

    it("hands the native port only to a held operation lease (raw mode)", async () => {
        const session = manager.acquireSession("backend")!;
        expect(await session.takeNativePort(address)).toBeUndefined();
        session.release();

        const flash = manager.acquireOperation("flash")!;
        expect(await flash.takeNativePort(address)).toBe(nativePort);
        flash.release();
        expect(await flash.takeNativePort(address)).toBeUndefined();

        expect(link.takeNativePort).toHaveBeenCalledTimes(1);
    });

    it("force-closes the link without a lease, for the page unload", () => {
        manager.acquireOperation("flash");

        manager.forceClose();

        expect(link.forceClose).toHaveBeenCalledTimes(1);
    });

    it("throws when no link is registered", async () => {
        registerLeaseLink(null);
        const lease = manager.acquireOperation("flash")!;

        await expect(lease.connect(address)).rejects.toThrow(/no link is registered/);
    });
});
