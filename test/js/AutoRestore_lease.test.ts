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

import { beforeEach, describe, expect, it, vi } from "vitest";

// The restore opens and closes the link through the lease that the flasher tab gives it.

vi.mock("../../src/js/serial", async () => {
    const serial = {
        connected: false,
        connect: vi.fn(async (): Promise<boolean> => false),
        disconnect: vi.fn(async () => true),
        cancelPendingOpen: vi.fn(),
        refuseConnect: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
    };
    return (await import("./leaseLinkMock")).serialModule(serial);
});
vi.mock("../../src/js/gui_log", () => ({ gui_log: vi.fn() }));
vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));
vi.mock("../../src/js/msp", () => ({ default: { clearListeners: vi.fn(), disconnect_cleanup: vi.fn() } }));
vi.mock("../../src/js/msp/MSPHelper", () => ({ mspHelper: { process_data: vi.fn() } }));
vi.mock("../../src/js/timers", () => ({ addTimeout: vi.fn(), removeTimeout: vi.fn() }));

import { createPinia, setActivePinia } from "pinia";
import { serial } from "../../src/js/serial";
import { useDevicesStore } from "../../src/stores/devices";
import AutoRestore from "../../src/js/utils/AutoRestore";
import { getConnectionManager } from "../../src/stores/connectionInstances";
import { addTimeout } from "../../src/js/timers";

const SERIAL_1 = { type: "serial", id: "serial_1" } as const;

describe("AutoRestore — the link of the restore lease", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        vi.clearAllMocks();
        useDevicesStore().select(SERIAL_1);
    });

    it("opens the link through its lease, and closes it when the open fails", async () => {
        const lease = getConnectionManager().acquireOperation("backup_restore")!;
        const callback = vi.fn();

        await AutoRestore.execute(lease, ["defaults nosave"], callback);

        expect(serial.connect).toHaveBeenCalledWith(SERIAL_1, { baudRate: 115200 }, undefined);
        expect(serial.disconnect).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    });

    it("neither opens nor closes the link when its lease has ended and another owner holds it", async () => {
        const lease = getConnectionManager().acquireOperation("backup_restore")!;
        lease.release();
        getConnectionManager().acquireOperation("firmware_flasher");
        const callback = vi.fn();

        await AutoRestore.execute(lease, ["defaults nosave"], callback);

        expect(serial.connect).not.toHaveBeenCalled();
        expect(serial.disconnect).not.toHaveBeenCalled();
        expect(callback).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    });

    it("ends the restore when the open does not end in time, and gives up the open", async () => {
        vi.mocked(serial.connect).mockReturnValueOnce(new Promise<boolean>(() => {}));
        const lease = getConnectionManager().acquireOperation("backup_restore")!;
        const callback = vi.fn();

        void AutoRestore.execute(lease, ["defaults nosave"], callback);
        await Promise.resolve();
        expect(serial.connect).toHaveBeenCalledTimes(1);
        const [, onTimeout] = vi.mocked(addTimeout).mock.calls.find(([name]) => name === "msp_restore_timeout")!;

        onTimeout();

        expect(serial.cancelPendingOpen).toHaveBeenCalledTimes(1);
        expect(serial.disconnect).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    });

    it("returns from execute() at the timeout when the open never ends", async () => {
        vi.mocked(serial.connect).mockReturnValueOnce(new Promise<boolean>(() => {}));
        const lease = getConnectionManager().acquireOperation("backup_restore")!;
        const callback = vi.fn();
        let returned = false;

        const execution = AutoRestore.execute(lease, ["defaults nosave"], callback).then(() => (returned = true));
        await Promise.resolve();
        const [, onTimeout] = vi.mocked(addTimeout).mock.calls.find(([name]) => name === "msp_restore_timeout")!;
        onTimeout();
        await execution;

        expect(returned).toBe(true);
        expect(callback).toHaveBeenCalledTimes(1);
    });
});
