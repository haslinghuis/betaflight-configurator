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

import { describe, it, expect } from "vitest";
import { ESLint } from "eslint";

// Lints through the project's own eslint.config.js, so this also covers how the rules are wired up.
// All permission requests of the app go through Discovery.
const eslint = new ESLint({ cwd: process.cwd() });

async function ruleIds(source: string): Promise<(string | null)[]> {
    const [result] = await eslint.lintText(source, { filePath: "src/composables/useProbe.ts" });
    return result.messages.map((message) => message.ruleId);
}

describe("permission requests outside Discovery", () => {
    it("reports a serial permission request", async () => {
        const ids = await ruleIds(
            'import { serial } from "../js/serial";\nvoid serial.requestPermissionDevice(false, "serial");\n',
        );
        expect(ids).toContain("no-restricted-properties");
    });

    it("reports a DFU permission request", async () => {
        const ids = await ruleIds(
            'import { getDfuProtocol } from "../js/platform";\nvoid getDfuProtocol().requestPermission();\n',
        );
        expect(ids).toContain("no-restricted-syntax");
    });

    it("does not report other permission requests", async () => {
        const ids = await ruleIds(
            "declare const NotificationManager: { requestPermission(): Promise<string> };\nvoid NotificationManager.requestPermission();\n",
        );
        expect(ids).not.toContain("no-restricted-syntax");
        expect(ids).not.toContain("no-restricted-properties");
    });

    // The serial rule shares the block of the lease rules.
    it("still reports a link call past the lease", async () => {
        const ids = await ruleIds('import { serial } from "../js/serial";\nvoid serial.disconnect();\n');
        expect(ids).toContain("no-restricted-properties");
    });
});
