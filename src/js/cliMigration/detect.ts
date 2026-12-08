/*
 * Find the firmware version CLI text was written for, from the header that
 * `diff` and `dump` print:
 *
 *   # Betaflight / STM32F405 (S405) 4.5.1 Nov 12 2024 / 10:12:00 (77d01ba3b) MSP API: 1.46
 */

export interface CliTextVersion {
    readonly version: string;
    readonly series: string;
    readonly target: string;
    readonly board: string;
}

// "Betaflight" is the firmware's FC_FIRMWARE_NAME: a diff from other firmware has no
// route through this data, so its version is not read.
const HEADER = /^#[ \t]*Betaflight[ \t]*\/[ \t]*([^\s(]+)[ \t]*\(([^)\n]*)\)[ \t]+(\d+\.\d+\.\d+)\b/m;

/** "2026.12.1" or "2026.12.1-dev" -> "2026.12"; "4.5.1" -> "4.5". */
export function seriesOf(version: string): string | null {
    const match = /^(\d+)\.(\d+)(?:\.\d+)?/.exec(version.trim());
    return match ? `${match[1]}.${match[2]}` : null;
}

/** Order of two series, by number: "4.5" < "2025.12" < "2026.6". */
export function compareSeries(a: string, b: string): number {
    const [aMajor, aMinor] = a.split(".").map(Number);
    const [bMajor, bMinor] = b.split(".").map(Number);
    return aMajor === bMajor ? aMinor - bMinor : aMajor - bMajor;
}

export function detectCliVersion(text: string): CliTextVersion | null {
    const match = HEADER.exec(text);
    if (!match) {
        return null;
    }
    const series = seriesOf(match[3]);
    return series ? { target: match[1], board: match[2], version: match[3], series } : null;
}
