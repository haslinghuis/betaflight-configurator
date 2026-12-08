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
 * Generate the CLI migration table from the Betaflight firmware.
 *
 * The firmware owns what its CLI accepts, and `src/utils/cli_baseline.py` in the
 * firmware repository reads that from the source: every setting, its range or
 * allowed values, the features and the commands, per version. Its `migrate`
 * command diffs two versions and attaches the hand-written rules from
 * `src/main/cli/migrations/<series>.json`. This generator runs it once per
 * adjacent pair of firmware series and writes what the app needs to convert CLI
 * text (a `diff all`, a backup, a preset) to a newer firmware:
 *
 *   src/js/cli_migrations_table.ts - shipped: one hop per adjacent series pair,
 *                                    read by src/js/cliMigration/.
 *
 * Each series is read from its newest release tag (4.5.5 for 4.5): patch
 * releases do not change the CLI, and the newest one carries its fixes. The
 * in-development firmware (--dev-ref, master by default) is added as the last
 * hop when its series is newer than every release.
 *
 * A hop the firmware's check does not fully cover yet (a change with no rule)
 * is still written, with `uncovered` counting the gaps, so the app can say the
 * conversion of that hop may be incomplete.
 *
 * Usage:
 *   npm run generate:cli-migrations [-- <options>]
 *
 *   --repo <path>       Betaflight firmware git checkout. Defaults to
 *                       $BETAFLIGHT_REPO, then to sibling checkouts of this
 *                       repository (../betaflight, ../../betaflight, ...).
 *   --script <path>     The firmware's cli_baseline.py (default: the one in --repo).
 *   --dev-ref <ref>     Ref holding the in-development firmware (default: master).
 *   --pr <number>       Read the in-development firmware from a firmware pull
 *                       request instead: 15596, "#15596" or its URL.
 *   --min-series <s>    Oldest firmware series to include (default: 4.3, the
 *                       oldest the configurator connects to).
 *   --out <path>        Output (default: src/js/cli_migrations_table.ts).
 *   --check             Do not write; exit 1 if the committed table is stale.
 *
 * The Python interpreter is `python3`, or $PYTHON.
 *
 * No shebang: the npm script runs this through `node`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { format, resolveConfig } from "prettier";

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, "..");

const DEFAULT_DEV_REF = "master";
const DEFAULT_MIN_SERIES = "4.3";
const DEFAULT_OUT = "src/js/cli_migrations_table.ts";
const SCRIPT_PATH = "src/utils/cli_baseline.py";
const VERSION_HEADER = "src/main/build/version.h";
const SOURCE_URL = "https://github.com/betaflight/betaflight";

// What the CLI data is read from. The dev version records the newest commit that
// touched one of these rather than the ref's tip, so the table does not go stale
// on every unrelated firmware commit.
const CLI_SOURCES = [
    "src/main/cli",
    "src/main/fc/parameter_names.h",
    "src/main/build/version.h",
    "src/main/pg",
    "src/main/config/feature.h",
];

const REPO_CANDIDATES = [
    "../betaflight",
    "../../betaflight",
    "../../../betaflight",
    "../../betaflight/master/betaflight",
    "../../../betaflight/master/betaflight",
];

const BOOLEAN_FLAGS = new Set(["check"]);
const VALUE_FLAGS = new Set(["repo", "script", "dev-ref", "pr", "min-series", "out"]);

function parseArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i++) {
        const flag = argv[i];
        if (!flag.startsWith("--")) {
            throw new Error(`Expected a CLI flag starting with --, got: ${flag}`);
        }
        const key = flag.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
            args[key] = true;
            continue;
        }
        if (!VALUE_FLAGS.has(key)) {
            throw new Error(`Unknown CLI flag: ${flag}`);
        }
        const value = argv[++i];
        if (value === undefined || value.startsWith("--")) {
            throw new Error(`Missing value for CLI flag: ${flag}`);
        }
        args[key] = value;
    }
    return args;
}

/*
 * NOSONAR javascript:S4036 — `git` and `python3` are resolved through PATH
 * deliberately, as in generate-debug-modes.mjs: this is a developer/CI tool run
 * against a checkout the caller already trusts, and neither has a fixed install
 * path across the platforms this repository is developed on.
 */
const EXEC_OPTIONS = Object.freeze({
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
});

function git(repo, gitArgs) {
    return execFileSync("git", ["-C", repo, ...gitArgs], EXEC_OPTIONS); // NOSONAR javascript:S4036
}

function python(scriptArgs) {
    const interpreter = process.env.PYTHON || "python3";
    return execFileSync(interpreter, scriptArgs, EXEC_OPTIONS); // NOSONAR javascript:S4036
}

function pullRequestNumber(value) {
    const match = /^(?:#|\S*\/pull\/)?(\d+)\/?$/.exec(value.trim());
    if (match === null) {
        throw new Error(`--pr takes a pull request number, got: ${value}`);
    }
    return match[1];
}

function pullRequestHead(repo, number) {
    console.log(`generate-cli-migrations: fetching firmware pull request #${number}`);
    git(repo, ["fetch", "--quiet", SOURCE_URL, `refs/pull/${number}/head`]);
    return git(repo, ["rev-parse", "FETCH_HEAD"]).trim();
}

function resolveRepo(explicit) {
    const candidates = explicit
        ? [resolve(projectRoot, explicit)]
        : [
              ...(process.env.BETAFLIGHT_REPO ? [resolve(process.env.BETAFLIGHT_REPO)] : []),
              ...REPO_CANDIDATES.map((candidate) => resolve(projectRoot, candidate)),
          ];

    for (const candidate of candidates) {
        if (!existsSync(join(candidate, ".git"))) {
            continue;
        }
        try {
            git(candidate, ["cat-file", "-e", `HEAD:${VERSION_HEADER}`]);
            return candidate;
        } catch {
            // A git repository, but not the firmware one.
        }
    }

    throw new Error(
        `No Betaflight firmware checkout found (tried ${candidates.join(", ")}). Pass --repo <path> or set BETAFLIGHT_REPO.`,
    );
}

function compareSeries(a, b) {
    const [aMajor, aMinor] = a.split(".").map(Number);
    const [bMajor, bMinor] = b.split(".").map(Number);
    return aMajor === bMajor ? aMinor - bMinor : aMajor - bMajor;
}

/* The newest release tag of each series from `minSeries` on, oldest series first. */
function releaseTags(repo, minSeries) {
    const newest = new Map();
    for (const tag of git(repo, ["tag", "--list"]).split("\n")) {
        const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag.trim());
        if (!match) {
            continue;
        }
        const series = `${match[1]}.${match[2]}`;
        const patch = Number(match[3]);
        if (compareSeries(series, minSeries) >= 0 && (newest.get(series)?.patch ?? -1) < patch) {
            newest.set(series, { ref: tag.trim(), series, patch });
        }
    }
    return [...newest.values()].sort((a, b) => compareSeries(a.series, b.series));
}

function seriesAt(repo, ref) {
    const text = git(repo, ["show", `${ref}:${VERSION_HEADER}`]);
    const define = (name) => text.match(new RegExp(String.raw`#define\s+${name}\s+(\d+)`))?.[1];
    const year = define("FC_VERSION_YEAR");
    return year === undefined
        ? `${define("FC_VERSION_MAJOR")}.${define("FC_VERSION_MINOR")}`
        : `${year}.${define("FC_VERSION_MONTH")}`;
}

/* Keep what the app converts with; the full migration stays in the firmware. */
function toHop(migration) {
    const hop = {
        from: migration.from,
        to: migration.to,
        uncovered: migration.problems?.length ?? 0,
        removed: [],
        valuesRemoved: {},
        ranges: {},
        featuresRemoved: [],
        commandsRemoved: [],
        rules: migration.rules,
    };
    for (const change of migration.changes) {
        switch (change.type) {
            case "setting_removed":
                hop.removed.push(change.name);
                break;
            case "values_removed":
                hop.valuesRemoved[change.name] = change.values;
                break;
            case "range_changed":
                // Bounds that depend on the build target stay symbolic in the
                // firmware data; only a numeric range can be clamped to.
                if (change.to.every((bound) => typeof bound === "number")) {
                    hop.ranges[change.name] = change.to;
                }
                break;
            case "feature_removed":
                hop.featuresRemoved.push(change.name);
                break;
            case "command_removed":
                hop.commandsRemoved.push(change.name);
                break;
        }
    }
    return hop;
}

function migrate(repo, script, oldRef, newRef) {
    console.log(`generate-cli-migrations: ${oldRef} -> ${newRef}`);
    try {
        return JSON.parse(python([script, "--repo", repo, "migrate", oldRef, newRef, "--allow-uncovered"]));
    } catch (error) {
        throw new Error(`cli_baseline.py migrate ${oldRef} ${newRef} failed:\n${error.stderr || error.message}`);
    }
}

function render(hops) {
    const lines = [
        "/*",
        " * WARNING: This is an auto-generated file, please do not edit directly!",
        " *",
        " * Generator: `scripts/generate-cli-migrations.mjs`",
        ` * Source   : ${SOURCE_URL} (${SCRIPT_PATH}, src/main/cli/migrations/)`,
        " * Hops:",
        ...hops.map(
            (hop) =>
                ` *   ${hop.from.version} (${hop.from.git}) -> ${hop.to.version} (${hop.to.git})` +
                (hop.uncovered > 0 ? `  ${hop.uncovered} change(s) without a rule` : ""),
        ),
        " */",
        "",
        'import type { CliMigrationHop } from "./cliMigration/types";',
        "",
        "/** One hop per adjacent firmware series, oldest first. */",
        `export const CLI_MIGRATIONS: readonly CliMigrationHop[] = ${JSON.stringify(hops)};`,
        "",
    ];
    return lines.join("\n");
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const repo = resolveRepo(args.repo);
    const script = resolve(args.script ?? join(repo, SCRIPT_PATH));
    if (!existsSync(script)) {
        throw new Error(`${script} not found: the firmware checkout predates cli_baseline.py. Pass --script <path>.`);
    }
    const outPath = resolve(projectRoot, args.out ?? DEFAULT_OUT);

    const devRef = args.pr ? pullRequestHead(repo, pullRequestNumber(args.pr)) : (args["dev-ref"] ?? DEFAULT_DEV_REF);
    const refs = releaseTags(repo, args["min-series"] ?? DEFAULT_MIN_SERIES).map((tag) => tag.ref);
    const latest = refs.at(-1);
    if (latest === undefined) {
        throw new Error(`No release tags found in ${repo}`);
    }
    const devSeries = seriesAt(repo, devRef);
    if (compareSeries(devSeries, seriesAt(repo, latest)) > 0) {
        refs.push(devRef);
    }

    const hops = [];
    for (let i = 1; i < refs.length; i++) {
        hops.push(toHop(migrate(repo, script, refs[i - 1], refs[i])));
    }

    const devHop = hops.at(-1);
    if (devHop?.to.dev) {
        const commit = git(repo, ["log", "-1", "--format=%h", devRef, "--", ...CLI_SOURCES]).trim();
        devHop.to = { ...devHop.to, git: commit || devHop.to.git };
    }

    const prettierOptions = { ...(await resolveConfig(outPath, { editorconfig: true })), filepath: outPath };
    const output = await format(render(hops), prettierOptions);
    const shown = relative(projectRoot, outPath);

    if (args.check) {
        const current = existsSync(outPath) ? readFileSync(outPath, "utf8") : "";
        if (current !== output) {
            console.error(`generate-cli-migrations: ${shown} is stale; run npm run generate:cli-migrations`);
            process.exit(1);
        }
        console.log(`generate-cli-migrations: ${shown} is up to date`);
        return;
    }

    await writeFile(outPath, output);
    console.log(`generate-cli-migrations: wrote ${shown} (${hops.length} hops)`);
}

main().catch((error) => {
    console.error(`generate-cli-migrations: ${error.message}`);
    process.exit(1);
});
