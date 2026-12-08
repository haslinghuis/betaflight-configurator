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

/*
 * Convert Betaflight CLI text (a `diff all`, a `dump`, a preset, a few lines)
 * from one firmware series to a newer one, using the migration data the
 * firmware publishes (see types.ts).
 *
 * Conversion is automatic. Every line that changes or is dropped is listed in
 * the result so the caller can show the pilot what happened; nothing waits for
 * approval. Lines the data says nothing about pass through unchanged, so the
 * flight controller's own CLI still reports anything it rejects.
 */

import { compareSeries, detectCliVersion, seriesOf } from "./detect";
import type { CliChange, CliChangeOutcome, CliConvertResult, CliMigrationHop, CliMigrationRule } from "./types";

interface Line {
    /** 1-based line in the input text. */
    readonly source: number;
    text: string;
}

// The firmware CLI drops everything from the first "#" before it reads a line
// (processCharacter() in src/main/cli/cli.c), so the converter reads the same text.
const COMMENT = "#";
const SET_LINE = /^(\s*)set\s+(\w+)\s*=(.*)$/i;
const FEATURE_LINE = /^(\s*)feature\s+(-?)(\w+)\s*$/i;
const COMMAND_LINE = /^(\s*)([A-Za-z_]\w*)/;

/** A `set` line while the rules of one hop are applied to it. */
interface SetState {
    name: string;
    value: string;
    outcome: CliChangeOutcome | null;
    note: string;
    pr?: number;
}

/** An own property of a generated dictionary, so a setting called "constructor" finds nothing. */
function own<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
    return Object.hasOwn(record, key) ? record[key] : undefined;
}

function numeric(value: string): number | null {
    const number = Number(value);
    return value !== "" && Number.isFinite(number) ? number : null;
}

function hopLabel(hop: CliMigrationHop): string {
    return `${hop.from.series} → ${hop.to.series}`;
}

/** The hops from series `from` to series `to`, oldest first, or null when the data has no such route. */
export function findRoute(hops: readonly CliMigrationHop[], from: string, to: string): CliMigrationHop[] | null {
    const route: CliMigrationHop[] = [];
    let current = from;
    while (compareSeries(current, to) < 0) {
        const next = hops.find((hop) => hop.from.series === current);
        if (!next || compareSeries(next.to.series, to) > 0) {
            return null;
        }
        route.push(next);
        current = next.to.series;
    }
    return current === to ? route : null;
}

function ruleNames(rule: CliMigrationRule): string[] {
    if ("name" in rule) {
        return [rule.name];
    }
    return Array.isArray(rule.from) ? [...rule.from] : [rule.from as string];
}

function settingRules(hop: CliMigrationHop): Map<string, CliMigrationRule> {
    const rules = new Map<string, CliMigrationRule>();
    for (const rule of hop.rules) {
        if (rule.type === "command" || rule.type === "feature") {
            continue;
        }
        for (const name of ruleNames(rule)) {
            rules.set(name.toLowerCase(), rule);
        }
    }
    return rules;
}

function namedRules(hop: CliMigrationHop, type: "command" | "feature"): Map<string, CliMigrationRule> {
    const rules = new Map<string, CliMigrationRule>();
    for (const rule of hop.rules) {
        if (rule.type === type) {
            rules.set(rule.name.toLowerCase(), rule);
        }
    }
    return rules;
}

class HopConverter {
    private readonly settings: Map<string, CliMigrationRule>;
    private readonly features: Map<string, CliMigrationRule>;
    private readonly commands: Map<string, CliMigrationRule>;
    private readonly removed: Set<string>;
    private readonly featuresRemoved: Set<string>;
    private readonly commandsRemoved: Set<string>;
    private readonly label: string;

    constructor(
        private readonly hop: CliMigrationHop,
        private readonly changes: CliChange[],
    ) {
        this.settings = settingRules(hop);
        this.features = namedRules(hop, "feature");
        this.commands = namedRules(hop, "command");
        this.removed = new Set(hop.removed.map((name) => name.toLowerCase()));
        this.featuresRemoved = new Set(hop.featuresRemoved.map((name) => name.toUpperCase()));
        this.commandsRemoved = new Set(hop.commandsRemoved.map((name) => name.toLowerCase()));
        this.label = hopLabel(hop);
    }

    private record(line: Line, outcome: CliChangeOutcome, after: string | null, note: string, pr?: number) {
        this.changes.push({
            line: line.source,
            outcome,
            before: line.text.trim(),
            after: after === null ? null : after.trim(),
            note,
            ...(pr === undefined ? {} : { pr }),
            hop: this.label,
        });
    }

    /** The line to write instead, or null to drop it. */
    convert(line: Line): string | null {
        const commentAt = line.text.indexOf(COMMENT);
        const code = commentAt === -1 ? line.text : line.text.slice(0, commentAt);
        const comment = commentAt === -1 ? "" : line.text.slice(commentAt);
        if (code.trim() === "") {
            return line.text;
        }
        // A rewritten line keeps its comment.
        const rewrite = (text: string) => (comment ? `${text} ${comment}` : text);

        const set = SET_LINE.exec(code);
        if (set) {
            return this.convertSet(line, set[2].toLowerCase(), set[3].trim(), (name, value) =>
                rewrite(`${set[1]}set ${name} = ${value}`),
            );
        }
        const feature = FEATURE_LINE.exec(code);
        if (feature) {
            return this.convertFeature(line, feature[3].toUpperCase(), (name) =>
                rewrite(`${feature[1]}feature ${feature[2]}${name}`),
            );
        }
        const command = COMMAND_LINE.exec(code);
        if (command === null) {
            return line.text;
        }
        const name = command[2].toLowerCase();
        const rule = this.commands.get(name);
        if (rule?.type === "command" && rule.to) {
            // Only the command word changes: the arguments and the comment stay.
            const after = rewrite(`${command[1]}${rule.to}${code.slice(command[0].length).trimEnd()}`);
            this.record(line, "renamed", after, rule.note, rule.pr);
            return after;
        }
        if (rule) {
            this.record(line, "removed", null, rule.note, rule.pr);
            return null;
        }
        if (this.commandsRemoved.has(name)) {
            this.record(line, "removed", null, `The ${name} command is not available in ${this.hop.to.series}.`);
            return null;
        }
        return line.text;
    }

    private convertSet(
        line: Line,
        name: string,
        value: string,
        write: (name: string, value: string) => string,
    ): string | null {
        const state: SetState = { name, value, outcome: null, note: "" };
        const rule = this.settings.get(name);
        if (rule && !this.applyRule(line, rule, state)) {
            return null;
        }
        if (!this.isAvailable(line, state)) {
            return null;
        }
        this.clamp(state);

        if (state.outcome === null) {
            // Untouched lines keep their exact spelling.
            return line.text;
        }
        const after = write(state.name, state.value);
        this.record(line, state.outcome, after, state.note, state.pr);
        return after;
    }

    /** Apply a hand-written rule. False when the rule drops the line. */
    private applyRule(line: Line, rule: CliMigrationRule, state: SetState): boolean {
        state.note = rule.note;
        state.pr = rule.pr;
        switch (rule.type) {
            case "rename":
                state.name = rule.to.toLowerCase();
                state.outcome = "renamed";
                break;
            case "remove":
            case "reset":
                this.record(line, rule.type === "remove" ? "removed" : "reset", null, rule.note, rule.pr);
                return false;
            case "reinterpret":
                state.outcome = "reinterpreted";
                break;
            case "value_map": {
                const mapped = Object.entries(rule.map).find(
                    ([from]) => from.toUpperCase() === state.value.toUpperCase(),
                );
                if (mapped) {
                    state.value = mapped[1];
                    state.outcome = "value_mapped";
                }
                break;
            }
            case "transform": {
                const number = numeric(state.value);
                if (number !== null) {
                    state.value = String(Math.round(number * (rule.scale ?? 1) + (rule.offset ?? 0)));
                    state.outcome = "transformed";
                }
                break;
            }
            case "merge":
            case "split":
                // The old setting is gone, and the new value needs values this line alone
                // does not carry. The pilot sets it by hand, as the rule's note tells.
                this.record(line, "manual", null, rule.note, rule.pr);
                return false;
        }
        return true;
    }

    /** False, and the drop recorded, when the target firmware has no such setting or value. */
    private isAvailable(line: Line, state: SetState): boolean {
        const target = this.hop.to.series;
        if (this.removed.has(state.name)) {
            this.record(line, "removed", null, state.note || `${state.name} is not available in ${target}.`, state.pr);
            return false;
        }
        const disallowed = own(this.hop.valuesRemoved, state.name);
        if (disallowed?.some((removedValue) => removedValue.toUpperCase() === state.value.toUpperCase())) {
            const note = `${state.value} is no longer allowed for ${state.name} in ${target}; the default applies.`;
            this.record(line, "value_removed", null, state.note || note, state.pr);
            return false;
        }
        return true;
    }

    /** Limit a numeric value to the setting's range in the target firmware. */
    private clamp(state: SetState) {
        const range = own(this.hop.ranges, state.name);
        const number = numeric(state.value);
        if (!range || number === null) {
            return;
        }
        const clamped = Math.min(Math.max(number, range[0]), range[1]);
        if (clamped === number) {
            return;
        }
        state.value = String(clamped);
        const note = `${state.name} is limited to ${range[0]}–${range[1]} in ${this.hop.to.series}.`;
        // A value a rule already changed keeps the rule's outcome, and the note says it was also limited.
        state.note = state.outcome === null ? note : `${state.note} ${note}`;
        state.outcome ??= "clamped";
    }

    private convertFeature(line: Line, name: string, write: (name: string) => string): string | null {
        const rule = this.features.get(name.toLowerCase());
        if (rule?.type === "feature" && rule.to) {
            const after = write(rule.to);
            this.record(line, "renamed", after, rule.note, rule.pr);
            return after;
        }
        if (rule) {
            this.record(line, "removed", null, rule.note, rule.pr);
            return null;
        }
        if (this.featuresRemoved.has(name)) {
            this.record(line, "removed", null, `Feature ${name} is not available in ${this.hop.to.series}.`);
            return null;
        }
        return line.text;
    }
}

export interface ConvertOptions {
    /** Source version or series. Default: read from the text's `# Betaflight / ...` header. */
    readonly from?: string;
    /** Target version or series, e.g. the connected flight controller's version. */
    readonly to: string;
}

export function convertCliText(
    text: string,
    options: ConvertOptions,
    hops: readonly CliMigrationHop[],
): CliConvertResult {
    const to = seriesOf(options.to) ?? options.to;
    const from = options.from ? seriesOf(options.from) : (detectCliVersion(text)?.series ?? null);
    const unchanged = { from, to, hops: [], text, changes: [], incompleteHops: [] };

    if (from === null) {
        return { ...unchanged, status: "unknown_source" };
    }
    if (from === to) {
        return { ...unchanged, status: "same" };
    }
    const route = findRoute(hops, from, to);
    if (route === null) {
        return { ...unchanged, status: "no_route" };
    }

    const changes: CliChange[] = [];
    let lines: Line[] = text.split(/\r?\n/).map((lineText, index) => ({ source: index + 1, text: lineText }));
    for (const hop of route) {
        const converter = new HopConverter(hop, changes);
        const next: Line[] = [];
        for (const line of lines) {
            const converted = converter.convert(line);
            if (converted !== null) {
                next.push({ source: line.source, text: converted });
            }
        }
        lines = next;
    }

    return {
        status: "converted",
        from,
        to,
        hops: [from, ...route.map((hop) => hop.to.series)],
        text: lines.map((line) => line.text).join("\n"),
        changes,
        incompleteHops: route.filter((hop) => hop.uncovered > 0).map(hopLabel),
    };
}
