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
import AutoRestore from "../../src/js/utils/AutoRestore";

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
