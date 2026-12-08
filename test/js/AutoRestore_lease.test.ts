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
import type { LeaseLink } from "../../src/js/connection_manager";

// The restore opens and closes the link through the lease that the flasher tab gives it (#5889 task 9).

vi.mock("../../src/js/serial", async () => {
    const serial = {
        connected: false,
        connect: vi.fn(async () => false),
        disconnect: vi.fn(async () => true),
        refuseConnect: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
    };
    // The facade registers itself as the link of the leases; this mock does it in its place.
    const { registerLeaseLink } = await import("../../src/js/connection_manager");
    registerLeaseLink(serial as unknown as LeaseLink);
    return { serial };
});
vi.mock("../../src/js/gui_log", () => ({ gui_log: vi.fn() }));
vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));
vi.mock("../../src/js/msp", () => ({ default: { clearListeners: vi.fn(), disconnect_cleanup: vi.fn() } }));
vi.mock("../../src/js/msp/MSPHelper", () => ({ default: vi.fn() }));
vi.mock("../../src/js/timers", () => ({ addTimeout: vi.fn(), removeTimeout: vi.fn() }));

import { createPinia, setActivePinia } from "pinia";
import { serial } from "../../src/js/serial";
import { __resetConnectionManagerForTests, getConnectionManager } from "../../src/js/connection_manager";
import { useDevicesStore } from "../../src/stores/devices";
import AutoRestore from "../../src/js/utils/AutoRestore";

const SERIAL_1 = { type: "serial", id: "serial_1" } as const;

describe("AutoRestore — the link of the restore lease", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        __resetConnectionManagerForTests();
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

    it("does not open the link when its lease has ended", async () => {
        const lease = getConnectionManager().acquireOperation("backup_restore")!;
        lease.release();
        const callback = vi.fn();

        await AutoRestore.execute(lease, ["defaults nosave"], callback);

        expect(serial.connect).not.toHaveBeenCalled();
        expect(callback).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    });

    it("does not close the link of the owner that holds it after the restore lease ended", async () => {
        const lease = getConnectionManager().acquireOperation("backup_restore")!;
        lease.release();
        getConnectionManager().acquireOperation("firmware_flasher");

        await AutoRestore.execute(lease, ["defaults nosave"], vi.fn());

        expect(serial.disconnect).not.toHaveBeenCalled();
    });
});
