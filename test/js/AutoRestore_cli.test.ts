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

// The restore sends each backup line with the shared CLI send() and records the failures.

type CliCallback = (lines: string[], error?: Error | null) => void;

const { sendCliCommand } = vi.hoisted(() => ({ sendCliCommand: vi.fn() }));

vi.mock("../../src/js/serial", () => ({
    serial: { connected: false, addEventListener: vi.fn(), removeEventListener: vi.fn() },
}));
vi.mock("../../src/js/gui_log", () => ({ gui_log: vi.fn() }));
vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));
vi.mock("../../src/js/msp", () => ({
    default: { send_cli_command: sendCliCommand, clearListeners: vi.fn(), disconnect_cleanup: vi.fn() },
}));
vi.mock("../../src/js/msp/MSPHelper", () => ({ mspHelper: { process_data: vi.fn() } }));
vi.mock("../../src/js/timers", () => ({ addTimeout: vi.fn(), removeTimeout: vi.fn() }));

import { createPinia, setActivePinia } from "pinia";
import MSP from "../../src/js/msp";
import AutoRestore, { type AutoRestoreResult } from "../../src/js/utils/AutoRestore";

describe("AutoRestore — CLI lines", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        setActivePinia(createPinia());
        vi.clearAllMocks();
    });

    it("records a line that replies ###ERROR and a line that fails, and carries on", async () => {
        sendCliCommand.mockImplementation((cmd: string, cb: CliCallback) => {
            if (cmd === "set bad = 1") {
                cb(["###ERROR IN set: INVALID NAME###"]);
            } else if (cmd === "set slow = 1") {
                cb([], new Error("Timed out"));
            } else {
                cb([cmd]);
            }
        });
        const finish = vi.spyOn(AutoRestore, "_finishWithSave").mockResolvedValue(undefined);
        // The lines of the backup; start() sets them before it opens the link.
        (AutoRestore as unknown as { _cliLines: string[] })._cliLines = [
            "# comment",
            "set bad = 1",
            "set slow = 1",
            "set good = 1",
        ];

        const run = AutoRestore._sendCliCommands();
        await vi.runAllTimersAsync();
        await run;

        expect(sendCliCommand.mock.calls.map(([cmd]) => cmd)).toEqual(["set bad = 1", "set slow = 1", "set good = 1"]);
        expect(sendCliCommand.mock.calls.map(([, , opts]) => opts.timeoutMs)).toEqual([2000, 2000, 2000]);
        expect(finish).toHaveBeenCalledWith([
            { command: "set bad = 1", error: "###ERROR IN set: INVALID NAME###" },
            { command: "set slow = 1", error: "Timed out" },
        ]);
    });
});

describe("AutoRestore — save", () => {
    type Restore = { _callback: ((result: AutoRestoreResult) => void) | null; _cliLines: string[] };
    const restore = AutoRestore as unknown as Restore;
    const callback = vi.fn();

    beforeEach(() => {
        vi.useFakeTimers();
        vi.restoreAllMocks();
        setActivePinia(createPinia());
        vi.clearAllMocks();
        restore._callback = callback;
        restore._cliLines = ["save"];
    });

    function replyToSave(lines: string[], error: Error | null = null) {
        sendCliCommand.mockImplementation((_cmd: string, cb?: CliCallback) => cb?.(lines, error));
    }

    async function runSave() {
        const run = AutoRestore._sendCliCommands();
        await vi.runAllTimersAsync();
        await run;
    }

    it("reports a failure with the reply of the FC when the FC refuses the save", async () => {
        // The firmware answers a refused save with these two lines. The result has the first line.
        const refusal = "###ERROR IN save: ERRORS WERE DETECTED - PLEASE REVIEW BEFORE CONTINUING###";
        replyToSave([refusal, "###ERROR IN save: PLEASE FIX ERRORS THEN 'SAVE'###"]);

        await runSave();

        expect(callback).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenCalledWith({ success: false, errors: refusal, skipped: 0 });
    });

    it.each([
        ["does not answer the save", new Error("Timed out")],
        ["did not get the save", Object.assign(new Error("Not sent"), { notSent: true })],
    ])("reports a failure when the FC %s", async (_case, error) => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});
        replyToSave([], error);

        await runSave();

        expect(sendCliCommand).toHaveBeenCalledWith("save", expect.any(Function), { timeoutMs: 5000 });
        expect(callback).toHaveBeenCalledTimes(1);
        // The i18n mock returns the key. The text of the queue error does not go to the user.
        expect(callback).toHaveBeenCalledWith({ success: false, errors: "configurationSaveFailed", skipped: 0 });
        expect(logged).toHaveBeenCalledWith(expect.any(String), error);
    });

    it("reports success when the FC says that it reboots", async () => {
        replyToSave(["# saving", "Rebooting"]);

        await runSave();

        expect(callback).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenCalledWith({ success: true, errors: null, skipped: 0 });
    });

    it("reports success when the port closes before the reply", async () => {
        replyToSave([], Object.assign(new Error("Serial connection closed"), { connectionClosed: true }));

        await runSave();

        expect(callback).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenCalledWith({ success: true, errors: null, skipped: 0 });
    });

    it("reports success once when the disconnect event ends the save", async () => {
        let pending: CliCallback | undefined;
        sendCliCommand.mockImplementation((_cmd: string, cb?: CliCallback) => {
            pending = cb;
        });
        // The cleanup rejects the pending command, as the real queue does.
        vi.mocked(MSP.disconnect_cleanup).mockImplementation(() => {
            pending?.([], Object.assign(new Error("Serial connection closed"), { connectionClosed: true }));
        });

        const run = AutoRestore._sendCliCommands();
        AutoRestore.handleDisconnect();
        await run;

        expect(callback).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenCalledWith({ success: true, errors: null, skipped: 0 });
    });
});
