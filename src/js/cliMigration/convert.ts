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

const SET_LINE = /^(\s*)set\s+([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/i;
const FEATURE_LINE = /^(\s*)feature\s+(-?)([A-Za-z0-9_]+)\s*$/i;
const COMMAND_LINE = /^\s*([A-Za-z_][A-Za-z0-9_]*)\b/;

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
        const set = SET_LINE.exec(line.text);
        if (set) {
            return this.convertSet(line, set[1], set[2].toLowerCase(), set[3]);
        }
        const feature = FEATURE_LINE.exec(line.text);
        if (feature) {
            return this.convertFeature(line, feature[1], feature[2], feature[3].toUpperCase());
        }
        const command = COMMAND_LINE.exec(line.text);
        if (command && !line.text.trimStart().startsWith("#")) {
            const name = command[1].toLowerCase();
            const rule = this.commands.get(name);
            if (rule) {
                this.record(line, "removed", null, rule.note, rule.pr);
                return null;
            }
            if (this.commandsRemoved.has(name)) {
                this.record(line, "removed", null, `The ${name} command is not available in ${this.hop.to.series}.`);
                return null;
            }
        }
        return line.text;
    }

    private convertSet(line: Line, indent: string, name: string, value: string): string | null {
        const write = (setting: string, setValue: string) => `${indent}set ${setting} = ${setValue}`;
        const rule = this.settings.get(name);
        let outcome: CliChangeOutcome | null = null;
        let note = "";
        let pr: number | undefined;

        if (rule) {
            ({ note, pr } = rule);
            switch (rule.type) {
                case "rename":
                    name = rule.to.toLowerCase();
                    outcome = "renamed";
                    break;
                case "remove":
                case "reset":
                    this.record(line, rule.type === "remove" ? "removed" : "reset", null, note, pr);
                    return null;
                case "reinterpret":
                    outcome = "reinterpreted";
                    break;
                case "value_map": {
                    const mapped = Object.entries(rule.map).find(
                        ([from]) => from.toUpperCase() === value.toUpperCase(),
                    );
                    if (mapped) {
                        value = mapped[1];
                        outcome = "value_mapped";
                    }
                    break;
                }
                case "transform": {
                    const number = Number(value);
                    if (value !== "" && Number.isFinite(number)) {
                        value = String(Math.round(number * (rule.scale ?? 1) + (rule.offset ?? 0)));
                        outcome = "transformed";
                    }
                    break;
                }
                case "merge":
                case "split":
                    // Combining or dividing settings needs values the line alone does not carry.
                    outcome = "manual";
                    break;
            }
        }

        if (this.removed.has(name)) {
            this.record(line, "removed", null, note || `${name} is not available in ${this.hop.to.series}.`, pr);
            return null;
        }

        const disallowed = this.hop.valuesRemoved[name];
        if (disallowed?.some((removedValue) => removedValue.toUpperCase() === value.toUpperCase())) {
            this.record(
                line,
                "value_removed",
                null,
                note || `${value} is no longer allowed for ${name} in ${this.hop.to.series}; the default applies.`,
                pr,
            );
            return null;
        }

        const range = this.hop.ranges[name];
        const number = Number(value);
        if (range && value !== "" && Number.isFinite(number)) {
            const clamped = Math.min(Math.max(number, range[0]), range[1]);
            if (clamped !== number) {
                value = String(clamped);
                if (outcome === null) {
                    outcome = "clamped";
                    note = `${name} is limited to ${range[0]}–${range[1]} in ${this.hop.to.series}.`;
                }
            }
        }

        if (outcome === null) {
            // Untouched lines keep their exact spelling.
            return line.text;
        }
        const after = write(name, value);
        this.record(line, outcome, after, note, pr);
        return after;
    }

    private convertFeature(line: Line, indent: string, minus: string, name: string): string | null {
        const rule = this.features.get(name.toLowerCase());
        if (rule && rule.type === "feature" && rule.to) {
            const after = `${indent}feature ${minus}${rule.to}`;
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
