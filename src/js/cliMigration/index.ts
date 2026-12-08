/*
 * Convert Betaflight CLI text between firmware versions with the migration data
 * the firmware publishes (src/js/cli_migrations_table.ts).
 */

import { CLI_MIGRATIONS } from "../cli_migrations_table";
import { convertCliText, type ConvertOptions } from "./convert";
import type { CliConvertResult } from "./types";

export { compareSeries, detectCliVersion, seriesOf } from "./detect";
export type { CliTextVersion } from "./detect";
export { findRoute } from "./convert";
export type { ConvertOptions } from "./convert";
export type * from "./types";

/** Convert CLI text to the `to` firmware version (e.g. the connected flight controller's). */
export function convertCli(text: string, options: ConvertOptions): CliConvertResult {
    return convertCliText(text, options, CLI_MIGRATIONS);
}
