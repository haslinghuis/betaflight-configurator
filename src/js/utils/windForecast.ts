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

const HOUR = 3_600_000;

/** A forecast reading; the service leaves out values it doesn't have */
type Reading = number | null;
const isKnown = (value: Reading): value is number => Number.isFinite(value);

export function hoursIntoForecast(firstHour: number, now: number) {
    return (now - firstHour) / HOUR;
}

export function pastHourCount(times: number[], now: number) {
    if (!times.length) return 0;
    return Math.max(0, Math.min(Math.floor(hoursIntoForecast(times[0], now)), times.length));
}

export function hourX(index: number, count: number) {
    return (100 * index) / Math.max(1, count - 1);
}

/** Whole-number y range of the speeds, at least 0 and 2 units tall */
export function windScale(speeds: Reading[]) {
    const finite = speeds.filter(isKnown);
    const floor = Math.max(0, Math.floor(finite.length ? Math.min(...finite) : 0));
    const ceiling = Math.max(floor + 2, Math.ceil(Math.max(0, ...finite)));
    return { floor, ceiling };
}

/** Y position in a lane in %, with 8% headroom for the dot */
export function windY(speed: number, { floor, ceiling }: { floor: number; ceiling: number }) {
    return 92 - (84 * (speed - floor)) / (ceiling - floor);
}

export function rainY(probability: number) {
    return 100 - probability;
}

/** SVG path through `values`, with a gap at each missing value */
export function buildSeriesPath(values: Reading[], y: (value: number) => number) {
    let path = "";
    let connected = false;
    for (const [i, value] of values.entries()) {
        const finite = isKnown(value);
        if (finite) path += `${connected ? "L" : "M"}${hourX(i, values.length)} ${y(value)} `;
        connected = finite;
    }
    return path.trimEnd();
}

/** Rain outline, skipping dry stretches */
export function buildRainLine(probabilities: Reading[]) {
    const segments: string[] = [];
    for (let i = 1; i < probabilities.length; i++) {
        const previous = probabilities[i - 1];
        const next = probabilities[i];
        if (isKnown(previous) && isKnown(next) && (previous > 0 || next > 0)) {
            const x = (index: number) => hourX(index, probabilities.length);
            segments.push(`M${x(i - 1)} ${rainY(previous)} L${x(i)} ${rainY(next)}`);
        }
    }
    return segments.join(" ");
}

/** Rain area, split at missing hours */
export function buildRainArea(probabilities: Reading[]) {
    const segments: string[] = [];
    let points: string[] = [];
    let start = 0;
    let last = 0;
    const close = () => {
        if (points.length) segments.push(`M${start} 100 ${points.join(" ")} L${last} 100 Z`);
        points = [];
    };
    for (const [i, probability] of probabilities.entries()) {
        if (!isKnown(probability)) {
            close();
            continue;
        }
        last = hourX(i, probabilities.length);
        if (!points.length) start = last;
        points.push(`L${last} ${rainY(probability)}`);
    }
    close();
    return segments.join(" ");
}

/** Dry only when every hour is known to be 0%; a missing reading could be rain */
export function isDryForecast(probabilities: Reading[]) {
    return probabilities.length > 0 && probabilities.every((probability) => probability === 0);
}

/** Which hourly ticks get a label without overlapping. First and last are always labelled. */
export function timeAxisMajorTicks(count: number, axisWidth: number, labelWidth: number): boolean[] {
    const last = count - 1;
    // Edge labels hang inward, so their neighbour needs 1.5 label widths
    const minGap = 1.5 * labelWidth + 8;
    const hourWidth = axisWidth / Math.max(1, last);
    const step = [1, 2, 3, 4, 6, 12].find((n) => n * hourWidth >= minGap) ?? last;
    return Array.from({ length: count }, (_, i) => i === last || (i % step === 0 && (last - i) * hourWidth >= minGap));
}

export type LabelAlign = "start" | "center" | "end";

/** Aligns the cursor and Now labels under their markers and lowers Now when the two would touch */
export function markerLabelLayout(
    axisWidth: number,
    cursor: { px: number; width: number },
    now: { px: number; width: number } | null,
) {
    const place = ({ px, width }: { px: number; width: number }) => {
        if (px < width / 2) return { align: "start" as LabelAlign, from: px, to: px + width };
        if (axisWidth - px < width / 2) return { align: "end" as LabelAlign, from: px - width, to: px };
        return { align: "center" as LabelAlign, from: px - width / 2, to: px + width / 2 };
    };
    const cursorSpan = place(cursor);
    if (!now) return { cursor: cursorSpan.align, now: null, nowLowered: false };
    const nowSpan = place(now);
    const gap = 6;
    return {
        cursor: cursorSpan.align,
        now: nowSpan.align,
        nowLowered: nowSpan.from < cursorSpan.to + gap && cursorSpan.from < nowSpan.to + gap,
    };
}

/** One legend entry per colour level, named after its strongest rating */
export function windLegend<Level extends string>(
    scale: readonly { below: number; level: Level; label: string }[],
): { level: Level; label: string; from: number; to: number }[] {
    const legend: { level: Level; label: string; from: number; to: number }[] = [];
    let from = 0;
    for (const { below, level, label } of scale) {
        const last = legend.at(-1);
        if (last?.level === level) Object.assign(last, { label, to: below });
        else legend.push({ level, label, from, to: below });
        from = below;
    }
    return legend;
}
