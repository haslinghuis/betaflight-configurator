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

import { describe, expect, it } from "vitest";

import { CLI_MIGRATIONS } from "../../src/js/cli_migrations_table";
import { compareSeries, convertCli, detectCliVersion, findRoute, seriesOf } from "../../src/js/cliMigration";
import { convertCliText } from "../../src/js/cliMigration/convert";
import type { CliFirmwareVersion, CliMigrationHop } from "../../src/js/cliMigration/types";

const version = (v: string, dev = false): CliFirmwareVersion => ({
    version: v,
    series: seriesOf(v)!,
    git: "0000000",
    dev,
});

const hop = (from: string, to: string, data: Partial<CliMigrationHop> = {}): CliMigrationHop => ({
    from: version(from),
    to: version(to),
    uncovered: 0,
    removed: [],
    valuesRemoved: {},
    ranges: {},
    featuresRemoved: [],
    commandsRemoved: [],
    rules: [],
    ...data,
});

const HOPS: CliMigrationHop[] = [
    hop("4.4.3", "4.5.5", {
        uncovered: 2,
        removed: ["old_gone"],
        ranges: { scaled: [0, 40] },
        rules: [
            { type: "rename", from: "old_name", to: "new_name", note: "Renamed.", pr: 1 },
            { type: "transform", name: "scaled", scale: 10, note: "Now in tenths." },
            { type: "feature", name: "OLDFEAT", to: "NEWFEAT", note: "Feature renamed." },
            { type: "command", name: "oldcmd", note: "Command removed." },
            { type: "command", name: "movedcmd", to: "newcmd", note: "Command renamed." },
            { type: "merge", from: ["part_a", "part_b"], to: "whole", note: "Set whole by hand." },
        ],
    }),
    hop("4.5.5", "2025.12.5", {
        valuesRemoved: { debug_mode: ["GONE_MODE"] },
        ranges: { new_name: [0, 100] },
        featuresRemoved: ["DEADFEAT"],
        rules: [
            { type: "value_map", name: "mode", map: { OLD: "NEW" }, note: "Value renamed." },
            { type: "remove", name: "dropped", note: "Dropped for a reason.", pr: 2 },
        ],
    }),
];

const HEADER = "# Betaflight / STM32F405 (S405) 4.4.3 Nov 12 2024 / 10:12:00 (77d01ba3b) MSP API: 1.45";

describe("detect", () => {
    it("reads the version from a diff header", () => {
        expect(detectCliVersion(`# version\n${HEADER}\n`)).toEqual({
            target: "STM32F405",
            board: "S405",
            version: "4.4.3",
            series: "4.4",
        });
        expect(detectCliVersion("set foo = 1")).toBeNull();
        expect(detectCliVersion("# INAV / STM32F405 (S405) 4.4.3 Nov 12 2024")).toBeNull();
    });

    it("orders series numerically", () => {
        expect(seriesOf("2026.12.1-dev")).toBe("2026.12");
        expect(compareSeries("4.5", "2025.12")).toBeLessThan(0);
        expect(compareSeries("2026.6", "2026.12")).toBeLessThan(0);
        expect(compareSeries("4.10", "4.9")).toBeGreaterThan(0);
    });
});

describe("findRoute", () => {
    it("chains adjacent hops", () => {
        expect(findRoute(HOPS, "4.4", "2025.12")?.map((h) => h.to.series)).toEqual(["4.5", "2025.12"]);
        expect(findRoute(HOPS, "4.5", "2025.12")).toHaveLength(1);
    });

    it("has no route down or outside the data", () => {
        expect(findRoute(HOPS, "2025.12", "4.5")).toBeNull();
        expect(findRoute(HOPS, "4.3", "4.5")).toBeNull();
        expect(findRoute(HOPS, "4.4", "2026.6")).toBeNull();
    });
});

describe("convertCliText", () => {
    const convert = (text: string, to = "2025.12.5", from?: string) => convertCliText(text, { from, to }, HOPS);

    it("converts across several hops and lists every change", () => {
        const input = [
            HEADER,
            "feature OLDFEAT",
            "feature -DEADFEAT",
            "oldcmd 1 2",
            "set old_name = 250",
            "set old_gone = 1",
            "set scaled = 3",
            "set mode = OLD",
            "set dropped = 5",
            "set debug_mode = GONE_MODE",
            "set untouched = 7",
        ].join("\n");

        const result = convert(input);

        expect(result.status).toBe("converted");
        expect(result.hops).toEqual(["4.4", "4.5", "2025.12"]);
        expect(result.incompleteHops).toEqual(["4.4 → 4.5"]);
        expect(result.text.split("\n")).toEqual([
            HEADER,
            "feature NEWFEAT",
            "set new_name = 100",
            "set scaled = 30",
            "set mode = NEW",
            "set untouched = 7",
        ]);
        expect(result.changes.map((c) => [c.line, c.outcome, c.hop])).toEqual([
            [2, "renamed", "4.4 → 4.5"],
            [4, "removed", "4.4 → 4.5"],
            [5, "renamed", "4.4 → 4.5"],
            [6, "removed", "4.4 → 4.5"],
            [7, "transformed", "4.4 → 4.5"],
            [3, "removed", "4.5 → 2025.12"],
            [5, "clamped", "4.5 → 2025.12"],
            [8, "value_mapped", "4.5 → 2025.12"],
            [9, "removed", "4.5 → 2025.12"],
            [10, "value_removed", "4.5 → 2025.12"],
        ]);
        const rename = result.changes.find((c) => c.line === 5 && c.outcome === "renamed");
        expect(rename).toMatchObject({ before: "set old_name = 250", after: "set new_name = 250", pr: 1 });
        expect(result.changes.find((c) => c.line === 9)).toMatchObject({ after: null, note: "Dropped for a reason." });
    });

    it("keeps indentation, case-insensitive names and Windows line endings", () => {
        const result = convert("  SET Old_Name = 5\r\n# set old_gone = 1\r\n", "4.5", "4.4.3");
        expect(result.text).toBe("  set new_name = 5\n# set old_gone = 1\n");
    });

    it("reads values the way the firmware does: up to the first #", () => {
        const result = convert(
            [
                "set old_name = 250 # was tuned",
                "feature -DEADFEAT # off",
                "set debug_mode = GONE_MODE#x",
                "# set x = 1",
            ].join("\n"),
            "2025.12",
            "4.4",
        );
        expect(result.text).toBe("set new_name = 100 # was tuned\n# set x = 1");
        expect(result.changes.map((c) => c.outcome)).toEqual(["renamed", "clamped", "removed", "value_removed"]);
    });

    it("renames a command and keeps its arguments and comment", () => {
        const result = convert("  movedcmd 1 2 # keep", "4.5", "4.4");
        expect(result.text).toBe("  newcmd 1 2 # keep");
        expect(result.changes[0]).toMatchObject({ outcome: "renamed", after: "newcmd 1 2 # keep" });
    });

    it("reports a merged setting as manual", () => {
        const result = convert("set part_a = 5", "4.5", "4.4");
        expect(result.text).toBe("");
        expect(result.changes[0]).toMatchObject({ outcome: "manual", after: null, note: "Set whole by hand." });
    });

    it("says when a rule's value was also limited to the new range", () => {
        const result = convert("set scaled = 5", "4.5", "4.4");
        expect(result.text).toBe("set scaled = 40");
        expect(result.changes.map((c) => [c.outcome, c.note])).toEqual([
            ["transformed", "Now in tenths. scaled is limited to 0–40 in 4.5."],
        ]);
    });

    it("passes through settings named like Object properties", () => {
        const result = convert("set constructor = 1\nset toString = 2", "2025.12", "4.4");
        expect(result).toMatchObject({
            status: "converted",
            text: "set constructor = 1\nset toString = 2",
            changes: [],
        });
    });

    it("leaves non-numeric values alone where it would scale or clamp", () => {
        const result = convert("set scaled = AUTO\nset old_name = OFF", "2025.12", "4.4");
        expect(result.text).toBe("set scaled = AUTO\nset new_name = OFF");
    });

    it("reports what it could not do without changing the text", () => {
        expect(convert("set x = 1", "4.5.5", "4.5.1")).toMatchObject({ status: "same", text: "set x = 1" });
        expect(convert("set x = 1", "4.4", "4.5")).toMatchObject({ status: "no_route", changes: [] });
        expect(convert("set x = 1")).toMatchObject({ status: "unknown_source", from: null });
    });
});

describe("generated table", () => {
    it("chains each series to the next, oldest first", () => {
        expect(CLI_MIGRATIONS.length).toBeGreaterThan(0);
        for (let i = 1; i < CLI_MIGRATIONS.length; i++) {
            expect(CLI_MIGRATIONS[i].from.series).toBe(CLI_MIGRATIONS[i - 1].to.series);
        }
        for (const migration of CLI_MIGRATIONS) {
            expect(compareSeries(migration.from.series, migration.to.series)).toBeLessThan(0);
        }
    });

    it("drops a setting the firmware removed in 2026.12", () => {
        const result = convertCli("set ap_yaw_d = 10 # old tune\nset ap_yaw_p = 20 # keep", {
            from: "2026.6.2",
            to: "2026.12.1",
        });
        expect(result.status).toBe("converted");
        expect(result.text).toBe("set ap_yaw_p = 20 # keep");
        expect(result.changes[0]).toMatchObject({ outcome: "removed", pr: 15690 });
    });
});
