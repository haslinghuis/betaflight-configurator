<!--
This file is part of Betaflight.

Betaflight is free software. You can redistribute this software
and/or modify this software under the terms of the GNU General
Public License as published by the Free Software Foundation,
either version 3 of the License, or (at your option) any later
version.

Betaflight is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.

See the GNU General Public License for more details.

You should have received a copy of the GNU General Public
License along with this software.

If not, see <http://www.gnu.org/licenses/>.
-->

<template>
    <fieldset class="wind-forecast-chart" :aria-label="$t('preflightWindForecast')">
        <div class="wf-plot">
            <span class="wf-axis-title wf-axis-title-wind">{{ $t("preflightCheckWind") }} {{ windUnit }}</span>
            <div class="wf-labels">
                <div v-for="line in lines" :key="line.key">
                    <div :style="{ top: `clamp(8px, ${line.startY ?? 50}%, calc(100% - 8px))` }">
                        <span>{{ seriesLabel(line) }}</span>
                        <strong :style="{ color: severity(hour[line.key]) }">{{ formatWind(hour[line.key]) }}</strong>
                    </div>
                </div>
            </div>
            <div
                class="wf-track"
                :class="{ 'wf-pointer-focus': pointerFocus }"
                @pointerdown="startInspect"
                @pointermove="inspect"
            >
                <div v-for="line in lines" :key="line.key" class="wf-lane">
                    <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                        <defs>
                            <linearGradient
                                :id="line.gradientId"
                                gradientUnits="userSpaceOnUse"
                                x1="0"
                                x2="100"
                                y1="0"
                                y2="0"
                            >
                                <stop
                                    v-for="stop in line.stops"
                                    :key="stop.offset"
                                    :offset="`${stop.offset}%`"
                                    :style="{ stopColor: stop.color }"
                                />
                            </linearGradient>
                        </defs>
                        <path :d="line.path" :stroke="`url(#${line.gradientId})`" :stroke-dasharray="line.dash" />
                    </svg>
                    <span
                        v-if="Number.isFinite(hour[line.key])"
                        class="wf-dot"
                        :style="{ left: `${x(index)}%`, top: `${y(hour[line.key])}%` }"
                    />
                </div>
                <svg class="wf-rain" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                    <path :d="rainArea" />
                    <path :d="rainLine" class="wf-rain-line" />
                </svg>
                <span
                    v-if="rain !== null && rain > 0"
                    class="wf-rain-dot"
                    :style="{ left: `${x(index)}%`, top: `${rainY(rain)}%` }"
                    aria-hidden="true"
                />
                <span
                    v-if="rain !== null && !dryForecast"
                    class="wf-rain-label"
                    :class="{ 'wf-rain-label-flip': x(index) > 70 }"
                    :style="{ left: `${x(index)}%`, top: `clamp(9px, ${rainY(rain)}%, calc(100% - 9px))` }"
                    aria-hidden="true"
                    >{{ $t("preflightRainLabel", { probability: rain }) }}</span
                >
                <time
                    v-if="nowPosition !== null"
                    class="wf-now-marker"
                    :style="{ left: `${nowPosition}%` }"
                    :datetime="new Date(now).toISOString()"
                >
                    <span
                        class="wf-now-label"
                        :class="{
                            'marker-label-start': labelLayout.now === 'start',
                            'marker-label-end': labelLayout.now === 'end',
                            'wf-now-lowered': labelLayout.nowLowered,
                        }"
                        aria-hidden="true"
                        >{{ $t("preflightNow") }}</span
                    >
                </time>
                <span class="wf-cursor" :style="{ left: `${x(index)}%` }" aria-hidden="true">
                    <span
                        class="wf-cursor-label"
                        :class="{
                            'marker-label-start': labelLayout.cursor === 'start',
                            'marker-label-end': labelLayout.cursor === 'end',
                        }"
                        >{{ formatTime(hour.time) }}</span
                    >
                </span>
                <input
                    ref="slider"
                    type="range"
                    min="0"
                    :max="hours.length - 1"
                    :value="index"
                    :aria-label="$t('preflightWindChartHour')"
                    :aria-valuetext="description"
                    @input="selected = Number(($event.target as HTMLInputElement).value)"
                    @keydown="pointerFocus = false"
                    @blur="pointerFocus = false"
                />
                <span class="wf-focus-ring" aria-hidden="true" />
            </div>
            <div ref="timeAxis" class="wf-time-axis" aria-hidden="true">
                <span
                    v-for="tick in ticks"
                    :key="tick.index"
                    :class="{
                        'time-start': tick.index === 0,
                        'time-end': tick.index === hours.length - 1,
                        'time-tick-minor': !tick.major,
                    }"
                    :style="{ left: `${x(tick.index)}%` }"
                    >{{ tick.major ? formatTime(hours[tick.index].time) : "" }}</span
                >
            </div>
            <div class="wf-chart-footer">
                <span :id="legendId" class="wf-legend-caption">{{ $t("preflightWindLegend") }}</span>
                <ul class="wf-legend" :aria-labelledby="legendId">
                    <li v-for="item in legend" :key="item.level">
                        <i :style="{ background: `var(--severity-${item.level})` }" aria-hidden="true" />
                        {{ $t(item.label) }} {{ item.range }}
                    </li>
                </ul>
                <span v-if="dryForecast" class="wf-dry-note">
                    <UIcon name="i-lucide-sun" class="size-3.5" aria-hidden="true" />
                    {{ $t("preflightNoRainExpected") }}
                </span>
                <span class="wf-chart-hint">
                    <UIcon name="i-lucide-mouse-pointer-click" class="size-3.5" aria-hidden="true" />
                    {{ $t("preflightWindChartHint") }}
                </span>
            </div>
        </div>
    </fieldset>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, useId, useTemplateRef } from "vue";
import { getWindStatus, WIND_STATUS_SCALE, type HourlyWeather } from "@/composables/usePreflight";
import { useDisplayUnits } from "@/composables/useDisplayUnits";
import { i18n } from "@/js/localization";
import {
    buildRainArea,
    buildRainLine,
    buildSeriesPath,
    hourX,
    hoursIntoForecast,
    isDryForecast,
    markerLabelLayout,
    pastHourCount,
    rainY,
    timeAxisMajorTicks,
    windLegend,
    windScale,
    windY,
} from "@/js/utils/windForecast";

const props = defineProps<{
    hours: HourlyWeather[];
    formatTime: (time: number) => string;
    now: number;
}>();
const { formatWind, windUnit, formatElevation } = useDisplayUnits();
const series = [
    { key: "windSpeed120m", height: 120, dash: "" },
    { key: "windSpeed80m", height: 80, dash: "" },
    { key: "windSpeed10m", height: 10, dash: "" },
    { key: "windGusts", height: null, dash: "4 3" },
] as const;
// Heights are metres above ground, shown in the user's length unit
const seriesLabel = (s: (typeof series)[number]) =>
    s.height === null ? i18n.getMessage("preflightGustsShort") : formatElevation(s.height);

const times = computed(() => props.hours.map((row) => row.time));
const position = computed(() => hoursIntoForecast(props.hours[0].time, props.now));

// Follow the current hour until the user picks one
const selected = ref<number | null>(null);
const index = computed(() => {
    const last = props.hours.length - 1;
    return Math.min(selected.value ?? pastHourCount(times.value, props.now), last);
});
const hour = computed(() => props.hours[index.value]);

const x = (i: number) => hourX(i, props.hours.length);
const nowPosition = computed(() =>
    position.value >= 0 && position.value < props.hours.length ? Math.min(100, x(position.value)) : null,
);

const scale = computed(() => windScale(props.hours.flatMap((row) => series.map((s) => row[s.key]))));
// Callers skip missing readings
const y = (speed: number | null) => windY(speed ?? 0, scale.value);
// Same rating as the hourly table, gusts included
const severity = (speed: number | null, gusts = hour.value.windGusts) =>
    `var(--severity-${getWindStatus(speed, gusts).level})`;
const gradientPrefix = `wf-${useId().replaceAll(/\W/g, "")}`;
const legendId = `${gradientPrefix}-legend`;
const lines = computed(() =>
    series.map((s) => {
        const first = props.hours.find((row) => Number.isFinite(row[s.key]));
        const stops = props.hours.flatMap((row, i) =>
            Number.isFinite(row[s.key]) ? [{ offset: x(i), color: severity(row[s.key], row.windGusts) }] : [],
        );
        return {
            ...s,
            path: buildSeriesPath(
                props.hours.map((row) => row[s.key]),
                y,
            ),
            stops,
            gradientId: `${gradientPrefix}-${s.key}`,
            startY: first ? y(first[s.key]) : null,
        };
    }),
);

function legendRange(from: number, to: number) {
    const speed = (value: number) => Number(formatWind(value));
    if (!Number.isFinite(to)) return `≥ ${speed(from)}`;
    if (from === 0) return `< ${speed(to)}`;
    return `${speed(from)}–${speed(to)}`;
}
const legend = computed(() =>
    windLegend(WIND_STATUS_SCALE).map((item) => ({ ...item, range: legendRange(item.from, item.to) })),
);

const probabilities = computed(() => props.hours.map((row) => row.precipitationProbability));
const rain = computed(() => {
    const probability = hour.value.precipitationProbability;
    return Number.isFinite(probability) ? probability : null;
});
const dryForecast = computed(() => isDryForecast(probabilities.value));
const rainLine = computed(() => buildRainLine(probabilities.value));
const rainArea = computed(() => buildRainArea(probabilities.value));

const timeAxis = useTemplateRef<HTMLElement>("timeAxis");
const axisWidth = ref(0);
const resizeObserver = new ResizeObserver(([entry]) => (axisWidth.value = entry.contentRect.width));
onMounted(() => timeAxis.value && resizeObserver.observe(timeAxis.value));
onUnmounted(() => resizeObserver.disconnect());

// Rough text widths per character, for the 11px bold marker labels and the 10px tick labels
const MARKER_LABEL_CHAR_PX = 8;
const TICK_LABEL_CHAR_PX = 6;

const labelLayout = computed(() => {
    const px = (percent: number) => (percent * axisWidth.value) / 100;
    const width = (text: string) => text.length * MARKER_LABEL_CHAR_PX;
    return markerLabelLayout(
        axisWidth.value,
        { px: px(x(index.value)), width: width(props.formatTime(hour.value.time)) },
        nowPosition.value === null
            ? null
            : { px: px(nowPosition.value), width: width(i18n.getMessage("preflightNow")) },
    );
});
const ticks = computed(() => {
    const labelWidth = Math.max(...props.hours.map((row) => props.formatTime(row.time).length)) * TICK_LABEL_CHAR_PX;
    return timeAxisMajorTicks(props.hours.length, axisWidth.value, labelWidth).map((major, index) => ({
        index,
        major,
    }));
});

const description = computed(() => {
    const probability = hour.value.precipitationProbability;
    const rainText = Number.isFinite(probability)
        ? i18n.getMessage("preflightRainLabel", { probability })
        : `${i18n.getMessage("preflightRainProb")} –`;
    return [
        props.formatTime(hour.value.time),
        rainText,
        ...series.map((s) => `${seriesLabel(s)} ${formatWind(hour.value[s.key])} ${windUnit.value}`),
    ].join(", ");
});

const slider = useTemplateRef<HTMLInputElement>("slider");
const pointerFocus = ref(false);

function startInspect(event: PointerEvent) {
    const track = event.currentTarget as HTMLElement;
    if (event.pointerType === "mouse") track.setPointerCapture(event.pointerId);
    // Keep focus on the slider
    event.preventDefault();
    pointerFocus.value = true;
    slider.value?.focus({ preventScroll: true });
    inspect(event);
}

function inspect(event: PointerEvent) {
    const track = event.currentTarget as HTMLElement;
    if (event.type === "pointermove" && !track.hasPointerCapture(event.pointerId)) return;
    const rect = track.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    selected.value = Math.round(fraction * (props.hours.length - 1));
}
</script>

<style lang="less">
@import (reference) "./chartAxis.less";

.wind-forecast-chart {
    --wf-lane-height: 50px;

    width: 100%;
    min-width: 0;
    margin: 0;
    border: 0;
    padding: 8px 0 0;
    font-variant-numeric: tabular-nums;

    .wf-plot {
        display: grid;
        grid-template-columns: max-content minmax(0, 1fr);
        gap: 0 12px;
    }

    .wf-axis-title {
        padding-bottom: 12px;
        color: var(--surface-600);
        font-size: 11px;
    }

    .wf-axis-title-wind {
        grid-column: 1;
        text-align: end;
    }

    .wf-labels,
    .wf-track {
        display: grid;
        gap: 3px;
    }

    .wf-labels {
        grid-column: 1;

        > div {
            height: var(--wf-lane-height);
            font-size: 12px;

            // Relative rather than absolute so the label still sizes the grid column.
            > div {
                position: relative;
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 4px;
                transform: translateY(-50%);
            }
        }

        strong {
            min-width: 3.5ch;
            text-align: end;
            white-space: nowrap;
        }
    }

    .wf-track {
        position: relative;
        grid-column: 2;
        cursor: crosshair;
        touch-action: pan-y;

        // Keyboard focus only
        &:not(.wf-pointer-focus) input:focus-visible + .wf-focus-ring {
            outline: 2px solid var(--primary-500);
            outline-offset: 3px;
        }

        // Keyboard and screen readers only, the track handles pointer input
        input {
            position: absolute;
            inset: 0;
            z-index: 4;
            width: 100%;
            height: 100%;
            margin: 0;
            opacity: 0;
            pointer-events: none;
        }
    }

    .wf-focus-ring {
        position: absolute;
        inset: 0;
        pointer-events: none;
    }

    .wf-lane {
        position: relative;
        z-index: 3;
        height: var(--wf-lane-height);
        pointer-events: none;

        svg {
            position: absolute;
            inset: 0;
            width: 100%;
            height: 100%;
            overflow: visible;
        }

        path {
            fill: none;
            stroke-width: 2;
            vector-effect: non-scaling-stroke;
        }
    }

    .wf-dot,
    .wf-rain-dot {
        position: absolute;
        width: 6px;
        height: 6px;
        border-radius: 50%;
        transform: translate(-50%, -50%);
        pointer-events: none;
    }

    .wf-dot {
        z-index: 1;
        background: var(--text);
    }

    .wf-rain {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        pointer-events: none;

        path {
            fill: var(--color-blue-500);
            fill-opacity: 0.18;
            stroke: none;
        }

        .wf-rain-line {
            fill: none;
            stroke: var(--color-blue-500);
            stroke-opacity: 0.65;
            stroke-width: 1;
            vector-effect: non-scaling-stroke;
        }
    }

    .wf-rain-dot {
        z-index: 3;
        background: var(--color-blue-500);
    }

    .wf-rain-label {
        position: absolute;
        z-index: 3;
        margin-left: 7px;
        padding: 0 3px;
        border-radius: 3px;
        background: var(--surface-50);
        // Blue text fails AA contrast in light mode
        color: var(--text);
        font-size: 11px;
        font-weight: 600;
        line-height: 1.4;
        white-space: nowrap;
        transform: translateY(-50%);
        pointer-events: none;
    }

    .wf-rain-label-flip {
        margin-left: 0;
        transform: translate(calc(-100% - 7px), -50%);
    }

    .wf-now-marker,
    .wf-cursor {
        position: absolute;
        top: 0;
        bottom: 0;
        pointer-events: none;

        // Centre the 2px line on the marker
        &::after {
            position: absolute;
            top: 0;
            bottom: 0;
            left: -1px;
            content: "";
            filter: drop-shadow(0 0 1px var(--surface-50));
        }
    }

    .wf-now-marker {
        z-index: 1;

        &::after {
            border-inline-start: 2px solid var(--surface-500);
        }
    }

    .wf-cursor {
        z-index: 2;

        &::after {
            border-inline-start: 2px solid var(--text);
        }
    }

    .wf-now-label {
        .preflight-marker-label();

        color: var(--surface-600);

        // Drop "Now" below the cursor label when the two markers are close.
        &.wf-now-lowered {
            padding-top: 16px;
        }
    }

    .wf-cursor-label {
        .preflight-marker-label();

        color: var(--text);
    }

    .wf-time-axis {
        .preflight-time-axis();

        grid-column: 2;
        margin-top: 38px;
    }

    .wf-chart-footer {
        grid-column: 2;
        display: flex;
        flex-wrap: wrap;
        gap: 4px 16px;
        min-height: 24px;
        font-size: 11px;
    }

    .wf-dry-note {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        color: var(--surface-600);
    }

    .wf-chart-hint {
        .preflight-chart-hint();
    }

    .wf-legend-caption {
        color: var(--text);
    }

    .wf-legend {
        display: flex;
        flex-wrap: wrap;
        gap: 4px 12px;
        margin: 0;
        padding: 0;
        list-style: none;
        color: var(--text);

        li {
            display: inline-flex;
            align-items: center;
            gap: 4px;
        }

        i {
            width: 9px;
            height: 3px;
            border-radius: 2px;
        }
    }
}
</style>
