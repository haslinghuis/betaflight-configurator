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

// ---------------------------------------------------------------------------
// A CLI save/exit has already rebooted the FC, so the wait that follows is the same one a
// Save & Reboot runs. These pin that it IS the same one: scheduleReconnect hands every
// transport to the session's reconnect cycle (connection_session). The tab does not own that cycle: when the
// reboot closes the link, the teardown unmounts the tab, and the cycle must continue.
//
// It used to split by transport — serial got a private 500 ms one-shot and a RECONNECTING
// phase with no window, so a device that never came back left the phase there for good;
// only BLE/manual reached the cycle.
// ---------------------------------------------------------------------------

const {
    timers,
    connectDisconnect,
    disconnect,
    prepareRebootReconnect,
    scheduleRebootReconnect,
    cancelRebootReconnect,
} = vi.hoisted(() => {
    return {
        timers: {
            // Minimal name-keyed timeout registry mirroring js/timers addTimeout/removeTimeout.
            _timers: new Map(),
            addTimeout: vi.fn(function (name, code, timeout) {
                timers.removeTimeout(name);
                const id = setTimeout(() => {
                    timers._timers.delete(name);
                    code();
                }, timeout);
                timers._timers.set(name, id);
            }),
            removeTimeout: vi.fn(function (name) {
                const id = timers._timers.get(name);
                if (id !== undefined) {
                    clearTimeout(id);
                    timers._timers.delete(name);
                    return true;
                }
                return false;
            }),
        },
        connectDisconnect: vi.fn(),
        disconnect: vi.fn(),
        prepareRebootReconnect: vi.fn(),
        scheduleRebootReconnect: vi.fn(),
        cancelRebootReconnect: vi.fn(),
    };
});

vi.mock("../../src/js/timers", () => ({
    __esModule: true,
    addTimeout: timers.addTimeout,
    removeTimeout: timers.removeTimeout,
}));

vi.mock("../../src/js/connection_session", () => ({
    __esModule: true,
    connectDisconnect,
    disconnect,
    prepareRebootReconnect,
    scheduleRebootReconnect,
    cancelRebootReconnect,
}));

// Keep the rest of the import graph light — useMspCliSession also imports MSP.
vi.mock("../../src/js/msp", () => ({
    __esModule: true,
    default: { send_cli_command: vi.fn() },
}));

import { exitAndReconnect, scheduleReconnect, saveAndReconnect } from "../../src/composables/useMspCliSession";
import MSP from "../../src/js/msp";
import { createPinia, setActivePinia } from "pinia";
import { useDevicesStore } from "../../src/stores/devices";

describe("useMspCliSession.scheduleReconnect", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        setActivePinia(createPinia());
        timers._timers.clear();
        // Auto-Connect on is the reconnect path these cases characterize; the off case is
        // covered explicitly below. A real selected port is needed for the reconnect window.
        useDevicesStore().select({ type: "serial", id: "serial_0" });
        useDevicesStore().autoConnect = true;
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it.each([
        { type: "serial", id: "serial_0" },
        { type: "bluetooth", id: "bluetooth_x81jPGap0DdYcGTJyKZWyw==" },
        { type: "manual" },
    ] as const)("hands %o to the one reconnect cycle", (target) => {
        useDevicesStore().select(target);

        scheduleReconnect();

        expect(scheduleRebootReconnect).toHaveBeenCalledTimes(1);
        // No private timer of its own: the cycle owns the drop and the retries.
        vi.advanceTimersByTime(10000);
        expect(disconnect).not.toHaveBeenCalled();
        expect(connectDisconnect).not.toHaveBeenCalled();
    });

    it("hands over with Auto-Connect off too — the cycle reads it live and ends the window", () => {
        // Previously this path skipped the window entirely when Auto-Connect was off, which
        // left the dialog and selectActivePort with nothing to settle them.
        useDevicesStore().autoConnect = false;

        scheduleReconnect();

        expect(scheduleRebootReconnect).toHaveBeenCalledTimes(1);
    });

    it("treats a save-reboot connection-closed drain as success, not an error", async () => {
        useDevicesStore().autoConnect = false;
        const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        // `save` reboots the FC: the port closes before it replies, so the in-flight command is
        // drained with the tagged connection-closed error.
        vi.mocked(MSP.send_cli_command).mockImplementation((_cmd, cb) => {
            cb?.([], Object.assign(new Error("Serial connection closed"), { connectionClosed: true }));
        });

        const result = await saveAndReconnect();

        expect(result.ok).toBe(true);
        expect(errSpy).not.toHaveBeenCalled();
        errSpy.mockRestore();
    });

    // The save closes the port. The reboot window must be open before that, so the close cannot
    // move the selection to a fallback, and the target is recorded while the link is open.
    it("opens the reboot window before it sends save, and starts the cycle after", async () => {
        useDevicesStore().autoConnect = false;
        const order: string[] = [];
        prepareRebootReconnect.mockImplementation(() => order.push("prepare"));
        scheduleRebootReconnect.mockImplementation(() => order.push("schedule"));
        vi.mocked(MSP.send_cli_command).mockImplementation((_cmd, cb) => {
            order.push("save");
            cb?.([], Object.assign(new Error("Serial connection closed"), { connectionClosed: true }));
        });

        await saveAndReconnect();

        expect(order).toEqual(["prepare", "save", "schedule"]);
    });

    it("still reports a genuine save failure", async () => {
        useDevicesStore().autoConnect = false;
        const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        vi.mocked(MSP.send_cli_command).mockImplementation((_cmd, cb) => {
            cb?.([], new Error("###ERROR: bad command"));
        });

        const result = await saveAndReconnect();

        expect(result.ok).toBe(false);
        expect(errSpy).toHaveBeenCalled();
        errSpy.mockRestore();
    });

    // The FC refuses the save (a CLI batch with errors). It does not write the EEPROM and does
    // not reboot: the save is a failure, and the reboot window closes with no reconnect.
    it("reports a refused save, and closes the reboot window with no reconnect", async () => {
        const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        vi.mocked(MSP.send_cli_command).mockImplementation((_cmd, cb) => {
            cb?.(["###ERROR IN save: PLEASE FIX ERRORS THEN 'SAVE'"], null);
        });

        const result = await saveAndReconnect();

        expect(result.ok).toBe(false);
        expect(String(result.error)).toContain("PLEASE FIX ERRORS");
        expect(prepareRebootReconnect).toHaveBeenCalledTimes(1);
        expect(cancelRebootReconnect).toHaveBeenCalledTimes(1);
        expect(scheduleRebootReconnect).not.toHaveBeenCalled();
        errSpy.mockRestore();
    });

    // `exit` drops the changes that are not saved and reboots the FC. The reboot window opens
    // before it, the reconnect starts after it, and the port closing is not an error.
    it("leaves the CLI through the reboot window", async () => {
        const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const order: string[] = [];
        prepareRebootReconnect.mockImplementation(() => order.push("prepare"));
        scheduleRebootReconnect.mockImplementation(() => order.push("schedule"));
        vi.mocked(MSP.send_cli_command).mockImplementation((command, cb) => {
            order.push(command);
            cb?.([], Object.assign(new Error("Serial connection closed"), { connectionClosed: true }));
        });

        await exitAndReconnect();

        expect(order).toEqual(["prepare", "exit", "schedule"]);
        expect(errSpy).not.toHaveBeenCalled();
        errSpy.mockRestore();
    });
});
