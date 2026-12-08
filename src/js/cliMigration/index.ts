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
