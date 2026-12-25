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

// A CLI save or exit reboots the FC. Every transport then waits in the reconnect cycle of the
// session, as for a Save & Reboot. The tab does not own that cycle: the reboot unmounts it.

const { timers, connectDisconnect, disconnect, prepareRebootReconnect, rebootCycle } = vi.hoisted(() => {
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
        // The reboot cycle that prepareRebootReconnect() returns.
        rebootCycle: { schedule: vi.fn(), cancel: vi.fn() },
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
}));

// Keep the rest of the import graph light — useMspCliSession also imports MSP.
vi.mock("../../src/js/msp", () => ({
    __esModule: true,
    default: { send_cli_command: vi.fn() },
}));

vi.mock("../../src/js/gui_log", () => ({ gui_log: vi.fn() }));
vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));

import { exitAndReconnect, saveAndLogFailure, saveAndReconnect } from "../../src/composables/useMspCliSession";
import { gui_log } from "../../src/js/gui_log";
import MSP from "../../src/js/msp";
import { createPinia, setActivePinia } from "pinia";
import { useDevicesStore } from "../../src/stores/devices";

describe("useMspCliSession reconnect after a CLI reboot", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        setActivePinia(createPinia());
        timers._timers.clear();
        prepareRebootReconnect.mockImplementation(() => rebootCycle);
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
    ] as const)("hands %o to the one reconnect cycle", async (target) => {
        useDevicesStore().select(target);
        vi.mocked(MSP.send_cli_command).mockImplementation((_cmd, cb) => {
            cb?.([], Object.assign(new Error("Serial connection closed"), { connectionClosed: true }));
        });

        await exitAndReconnect();

        expect(rebootCycle.schedule).toHaveBeenCalledTimes(1);
        // No private timer of its own: the cycle owns the drop and the retries.
        vi.advanceTimersByTime(10000);
        expect(disconnect).not.toHaveBeenCalled();
        expect(connectDisconnect).not.toHaveBeenCalled();
    });

    // The save or exit closes the port. The reboot window must be open before that, so the close
    // cannot move the selection to a fallback. The cycle reads Auto-Connect live, so it starts
    // with Auto-Connect off too, and the port closing is not an error.
    it.each([
        ["save", saveAndReconnect],
        ["exit", exitAndReconnect],
    ] as const)("opens the reboot window before it sends %s, and starts the cycle after", async (command, run) => {
        useDevicesStore().autoConnect = false;
        const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const order: string[] = [];
        prepareRebootReconnect.mockImplementation(() => {
            order.push("prepare");
            return rebootCycle;
        });
        rebootCycle.schedule.mockImplementation(() => order.push("schedule"));
        vi.mocked(MSP.send_cli_command).mockImplementation((sent, cb) => {
            order.push(sent);
            cb?.([], Object.assign(new Error("Serial connection closed"), { connectionClosed: true }));
        });

        const result = await run();

        expect(order).toEqual(["prepare", command, "schedule"]);
        expect(result.ok).toBe(true);
        expect(errSpy).not.toHaveBeenCalled();
        errSpy.mockRestore();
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
        expect(rebootCycle.cancel).toHaveBeenCalledTimes(1);
        expect(rebootCycle.schedule).not.toHaveBeenCalled();
        errSpy.mockRestore();
    });

    // The transport sent no byte of the save: the FC does not reboot, and the session stays.
    it("reports a save that was not sent, and closes the reboot window with no reconnect", async () => {
        vi.mocked(MSP.send_cli_command).mockImplementation((_cmd, cb) => {
            cb?.([], Object.assign(new Error('Not sent: "save"'), { notSent: true }));
        });

        const result = await saveAndReconnect();

        expect(result.ok).toBe(false);
        expect(rebootCycle.cancel).toHaveBeenCalledTimes(1);
        expect(rebootCycle.schedule).not.toHaveBeenCalled();
    });

    // The transport sent no byte of the exit: the FC does not reboot, and the session stays.
    it("reports an exit that was not sent, and closes the reboot window with no reconnect", async () => {
        const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        vi.mocked(MSP.send_cli_command).mockImplementation((_cmd, cb) => {
            cb?.([], Object.assign(new Error('Not sent: "exit"'), { notSent: true }));
        });

        const result = await exitAndReconnect();

        expect(result.ok).toBe(false);
        expect(rebootCycle.cancel).toHaveBeenCalledTimes(1);
        expect(rebootCycle.schedule).not.toHaveBeenCalled();
        expect(gui_log).toHaveBeenCalledWith("cliExitNotSent");
        errSpy.mockRestore();
    });

    it("starts the reconnect after a sent exit that closes the port", async () => {
        vi.mocked(MSP.send_cli_command).mockImplementation((_cmd, cb) => {
            cb?.([], Object.assign(new Error("Serial connection closed"), { connectionClosed: true }));
        });

        const result = await exitAndReconnect();

        expect(result).toEqual({ ok: true, error: null });
        expect(rebootCycle.cancel).not.toHaveBeenCalled();
        expect(rebootCycle.schedule).toHaveBeenCalledTimes(1);
        expect(gui_log).not.toHaveBeenCalledWith("cliExitNotSent");
    });

    // A sent save with no reply can reboot the FC: the reconnect starts.
    it("starts the reconnect after a sent save with no reply", async () => {
        const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        vi.mocked(MSP.send_cli_command).mockImplementation((_cmd, cb) => {
            cb?.([], new Error('Timed out after 5000ms waiting for response to "save"'));
        });

        const result = await saveAndReconnect();

        expect(result.ok).toBe(false);
        expect(rebootCycle.cancel).not.toHaveBeenCalled();
        expect(rebootCycle.schedule).toHaveBeenCalledTimes(1);
        errSpy.mockRestore();
    });

    // Presets and Backups show a failed save in the log; a save that reboots logs nothing.
    it("logs a failed save, and does not log a save that reboots", async () => {
        const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        vi.mocked(MSP.send_cli_command).mockImplementation((_cmd, cb) => {
            cb?.(["###ERROR IN save: PLEASE FIX ERRORS THEN 'SAVE'"], null);
        });
        await saveAndLogFailure();
        expect(gui_log).toHaveBeenCalledExactlyOnceWith("configurationSaveFailed");

        vi.mocked(gui_log).mockClear();
        vi.mocked(MSP.send_cli_command).mockImplementation((_cmd, cb) => {
            cb?.([], Object.assign(new Error("Serial connection closed"), { connectionClosed: true }));
        });
        await saveAndLogFailure();
        expect(gui_log).not.toHaveBeenCalled();
        errSpy.mockRestore();
    });
});
