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
import { effectScope, type EffectScope } from "vue";
import MSP from "../../../../src/js/msp";
import { reinitializeConnection } from "../../../../src/js/connection_session";
import { FONT_UPLOAD_OWNER, useOsdFontUpload } from "../../../../src/composables/osd/useOsdFontUpload";
import { __resetConnectionManagerForTests, getConnectionManager } from "../../../../src/js/connection_manager";

vi.mock("../../../../src/js/msp", () => ({ default: { disconnect_cleanup: vi.fn() } }));
vi.mock("../../../../src/js/connection_session", () => ({ reinitializeConnection: vi.fn() }));

// The font upload holds a child operation lease of the session lease (#5889 task 9, step 3), and
// reboots the FC after the lease ends.
describe("useOsdFontUpload", () => {
    let scope: EffectScope;
    let fontUpload: ReturnType<typeof useOsdFontUpload>;

    beforeEach(() => {
        vi.resetAllMocks();
        __resetConnectionManagerForTests();
        scope = effectScope();
        fontUpload = scope.run(() => useOsdFontUpload())!;
    });

    afterEach(() => {
        scope.stop();
        __resetConnectionManagerForTests();
    });

    it("holds a child lease of the session during the upload, and ends it after", async () => {
        const manager = getConnectionManager();
        const session = manager.acquireSession("connection_session")!;
        let busyDuring = false;
        let ownerDuring: string | undefined;

        const ran = await fontUpload.uploadFontAndReboot(async () => {
            busyDuring = manager.busy.value;
            ownerDuring = manager.operation?.owner;
            return false;
        });

        expect(ran).toBe(true);
        expect(busyDuring).toBe(true);
        expect(ownerDuring).toBe(FONT_UPLOAD_OWNER);
        expect(manager.busy.value).toBe(false);
        expect(session.released).toBe(false);
        expect(reinitializeConnection).not.toHaveBeenCalled();
    });

    it("reboots after the lease ends, and resets the MSP parser first", async () => {
        const manager = getConnectionManager();
        manager.acquireSession("connection_session");
        const order: string[] = [];
        vi.mocked(MSP.disconnect_cleanup).mockImplementation(() => {
            order.push("cleanup");
        });
        vi.mocked(reinitializeConnection).mockImplementation(() => {
            // A connect toggle (the virtual FC) is refused while an operation lease is held.
            order.push(manager.busy.value ? "reboot under lease" : "reboot");
        });

        await fontUpload.uploadFontAndReboot(async () => true);

        expect(order).toEqual(["cleanup", "reboot"]);
    });

    it("ends the lease and does not reboot when the upload throws", async () => {
        const manager = getConnectionManager();
        manager.acquireSession("connection_session");

        await expect(
            fontUpload.uploadFontAndReboot(async () => {
                throw new Error("upload failed");
            }),
        ).rejects.toThrow("upload failed");

        expect(manager.busy.value).toBe(false);
        expect(reinitializeConnection).not.toHaveBeenCalled();
    });

    it("does not run while another operation holds the lease", async () => {
        const manager = getConnectionManager();
        const session = manager.acquireSession("connection_session")!;
        const other = manager.acquireOperation("other", { parent: session })!;
        const upload = vi.fn(async () => true);

        const ran = await fontUpload.uploadFontAndReboot(upload);

        expect(ran).toBe(false);
        expect(upload).not.toHaveBeenCalled();
        expect(manager.operation).toBe(other);
        expect(reinitializeConnection).not.toHaveBeenCalled();
    });

    it("loses its lease when the session drops during the upload, and does not reboot", async () => {
        const manager = getConnectionManager();
        manager.acquireSession("connection_session");
        let finish!: () => void;
        let heldAfterWait: boolean | undefined;

        const done = fontUpload.uploadFontAndReboot(async (leaseHeld) => {
            await new Promise<void>((resolve) => (finish = resolve));
            heldAfterWait = leaseHeld();
            return true;
        });
        expect(manager.busy.value).toBe(true);

        manager.endSession();
        expect(manager.busy.value).toBe(false);

        // A new operation can start, and the end of the old upload does not end it.
        const next = manager.acquireOperation("firmware_flasher")!;
        finish();
        await done;
        expect(heldAfterWait).toBe(false);
        expect(next.released).toBe(false);
        expect(manager.busy.value).toBe(true);
        expect(reinitializeConnection).not.toHaveBeenCalled();
    });

    it("ends the lease when the tab is unmounted during the upload", async () => {
        const manager = getConnectionManager();
        manager.acquireSession("connection_session");
        let finish!: () => void;

        const done = fontUpload.uploadFontAndReboot(
            () => new Promise<boolean>((resolve) => (finish = () => resolve(true))),
        );
        expect(manager.busy.value).toBe(true);

        scope.stop();
        expect(manager.busy.value).toBe(false);

        finish();
        await done;
        expect(reinitializeConnection).not.toHaveBeenCalled();
    });
});
