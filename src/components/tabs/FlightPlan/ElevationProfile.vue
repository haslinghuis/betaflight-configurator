<template>
    <UiBox :title="$t('flightPlanElevationProfile')" type="neutral" collapsible class="elevation-profile">
        <template v-if="waypoints.length > 0">
            <div class="profile-stats">
                <span class="stat">
                    <strong>{{ $t("flightPlanDistance") }}:</strong> {{ formatDistance(totalDistance) }}
                </span>
                <span class="stat">
                    <strong>{{ $t("flightPlanFlightTime") }}:</strong> {{ totalFlightTime }}
                </span>
                <span class="stat">
                    <strong>{{ $t("flightPlanMinAlt") }}:</strong> {{ formatAltitude(minAltitude) }}
                    {{ $t("flightPlanAmsl") }}
                </span>
                <span class="stat">
                    <strong>{{ $t("flightPlanMaxAlt") }}:</strong> {{ formatAltitude(maxAltitude) }}
                    {{ $t("flightPlanAmsl") }}
                </span>
                <span class="stat">
                    <strong>{{ $t("flightPlanGroundElev") }}:</strong>
                    {{ groundText(groundElevation) }}
                </span>
                <span class="stat">
                    <strong>{{ $t("flightPlanMaxGroundElev") }}:</strong>
                    {{ groundText(maxGroundElevation) }}
                </span>
            </div>
            <!-- A lookup starts with every edit that changes a leg, so its start is shown and not told. -->
            <p v-if="isFetchingElevation" class="text-sm text-muted" data-testid="elevation-ground-loading">
                {{ $t("flightPlanGroundLoading") }}
            </p>
            <!-- Always there, so that a screen reader is told when a lookup fails. -->
            <output class="block text-sm text-muted" data-testid="elevation-ground-state">
                <span v-if="!isFetchingElevation && groundLookupFailed" data-testid="elevation-ground-unavailable">
                    {{ $t("flightPlanGroundUnavailable") }}
                </span>
            </output>

            <!-- On a narrow screen it scrolls sideways, with the arrow keys too: then it is a keyboard
                 stop with a name. Where the chart fits there is nothing to stop for. -->
            <div
                ref="chartScroller"
                class="profile-chart-container"
                :role="chartScrolls ? 'group' : undefined"
                :tabindex="chartScrolls ? 0 : undefined"
                :aria-label="chartScrolls ? $t('flightPlanElevationChartScroll') : undefined"
                data-testid="elevation-chart-scroll"
            >
                <svg
                    :viewBox="`0 0 ${chartWidth} ${chartHeight}`"
                    class="profile-chart"
                    role="img"
                    :aria-label="$t('flightPlanElevationChartLabel')"
                    @mouseleave="handleMouseLeave"
                >
                    <!-- Y-axis grid lines and labels -->
                    <g class="y-axis">
                        <line
                            v-for="tick in yAxisTicks"
                            :key="`y-${tick.value}`"
                            :x1="padding.left"
                            :y1="tick.y"
                            :x2="chartWidth - padding.right"
                            :y2="tick.y"
                            class="grid-line"
                        />
                        <text
                            v-for="tick in yAxisTicks"
                            :key="`y-label-${tick.value}`"
                            :x="padding.left - 9"
                            :y="tick.y + 3"
                            class="axis-label"
                            text-anchor="end"
                        >
                            {{ tick.value }} {{ altitudeUnit }}
                        </text>
                    </g>

                    <!-- X-axis grid lines and labels -->
                    <g class="x-axis">
                        <line
                            v-for="(point, index) in scaledProfilePoints"
                            :key="`x-${index}`"
                            :x1="point.x"
                            :y1="padding.top"
                            :x2="point.x"
                            :y2="chartHeight - padding.bottom"
                            class="grid-line-light"
                        />
                        <text
                            v-for="(point, index) in scaledProfilePoints"
                            :key="`x-label-${index}`"
                            :x="point.x"
                            :y="chartHeight - padding.bottom + 18"
                            class="axis-label"
                            text-anchor="middle"
                        >
                            {{ formatDistance(point.distance) }}
                        </text>
                    </g>

                    <!-- Terrain area fill (ground elevation at each waypoint) -->
                    <path v-if="terrainAreaPath" :d="terrainAreaPath" class="terrain-area" />

                    <!-- Terrain line (ground elevation profile) -->
                    <path v-if="terrainLinePath" :d="terrainLinePath" class="terrain-line" />

                    <!-- Average and maximum ground elevation reference lines -->
                    <template v-for="line in groundLines" :key="line.name">
                        <line
                            :x1="padding.left"
                            :y1="scaleY(line.elevation)"
                            :x2="chartWidth - padding.right"
                            :y2="scaleY(line.elevation)"
                            :class="`${line.name}-line`"
                        />
                        <text
                            :x="chartWidth - padding.right - 5"
                            :y="scaleY(line.elevation) - 3"
                            class="ground-label"
                            text-anchor="end"
                        >
                            {{ $t(line.label) }}
                        </text>
                    </template>

                    <!-- Elevation area fill -->
                    <path :d="areaPath" class="elevation-area" />

                    <!-- Elevation line -->
                    <path :d="linePath" class="elevation-line" />

                    <!-- Waypoint markers -->
                    <g class="waypoint-markers">
                        <circle
                            v-for="(point, index) in scaledProfilePoints"
                            :key="`marker-${index}`"
                            :cx="point.x"
                            :cy="point.y"
                            :r="point.uid === selectedWaypointUid ? 5 : 3"
                            :class="['waypoint-marker', { selected: point.uid === selectedWaypointUid }]"
                            @click="selectWaypoint(point.uid)"
                            @mouseenter="handleMarkerHover(point)"
                        />
                        <text
                            v-for="(point, index) in scaledProfilePoints"
                            :key="`label-${index}`"
                            :x="point.x"
                            :y="point.y - 10"
                            class="waypoint-label"
                            text-anchor="middle"
                        >
                            {{ waypointLabel(point) }}
                        </text>
                    </g>

                    <!-- The figures of the waypoint under the pointer, or else of the selected one: a waypoint
                         can be selected from the list with the keyboard and on the chart by touch. -->
                    <g v-if="detailPoint && detailBox" data-testid="elevation-detail">
                        <rect
                            :x="detailBox.x"
                            :y="detailBox.y"
                            :width="DETAIL_BOX.width"
                            :height="DETAIL_BOX.height"
                            class="tooltip-bg"
                            rx="3"
                        />
                        <text
                            v-for="(line, index) in detailBox.lines"
                            :key="index"
                            :x="detailBox.x + DETAIL_BOX.width / 2"
                            :y="detailBox.y + DETAIL_BOX.firstLine + index * DETAIL_BOX.lineHeight"
                            class="tooltip-text"
                            text-anchor="middle"
                        >
                            {{ line }}
                        </text>
                    </g>
                </svg>
            </div>
            <!-- The chart is one image to a screen reader: the selected waypoint's figures, in text. -->
            <p v-if="selectedText" class="sr-only" data-testid="elevation-selected-text">{{ selectedText }}</p>
        </template>

        <p v-else class="text-sm text-muted">{{ $t("flightPlanNoWaypointsForProfile") }}</p>
    </UiBox>
</template>

<script setup lang="ts">
import { ref, computed, watch } from "vue";
import { useTranslation } from "i18next-vue";
import { useResizeObserver } from "@vueuse/core";
import UiBox from "@/components/elements/UiBox.vue";
import { useFlightPlan, type Waypoint } from "@/composables/useFlightPlan";
import { useFlightPlanUnits } from "@/composables/useFlightPlanUnits";
import { METERS_TO_FEET } from "@/js/utils/common";
import { getDistance } from "ol/sphere";
import { HOURS_UNIT, METERS_TO_NAUTICAL_MILES, MINUTES_UNIT } from "@/js/flight_plan_limits";

interface LatLon {
    lat: number;
    lon: number;
}

/** A terrain sample along one segment, positioned relative to the segment start. */
interface SegmentSample {
    latitude: number;
    longitude: number;
    relativeDistance: number;
    elevation: number;
}

/** A terrain sample positioned along the whole route. */
interface TerrainSample {
    latitude: number;
    longitude: number;
    distance: number;
    elevation: number;
}

interface CachedSegment {
    samples: SegmentSample[];
    fromPos: LatLon;
    toPos: LatLon;
}

interface SegmentToFetch {
    key: string;
    /** Copies: a waypoint moved while the lookup runs must not give its new place to the old samples. */
    fromPos: LatLon;
    toPos: LatLon;
    segmentDistance: number;
    startDistance: number;
}

type SampleToFetch = Omit<SegmentSample, "elevation">;

interface SegmentSampleRange {
    segment: SegmentToFetch;
    startIdx: number;
    endIdx: number;
}

interface ScaledProfilePoint {
    uid: string;
    order: number;
    altitude: number;
    distance: number;
    latitude: number;
    longitude: number;
    x: number;
    y: number;
}

const { t } = useTranslation();
const { positionalWaypoints, sortedWaypoints, selectedWaypointUid, selectWaypoint, hasWaypointPosition } =
    useFlightPlan();
const { altitudeUnit, altitudeToDisplay, altitudeFromDisplay, formatAltitude, formatDistance } = useFlightPlanUnits();
// Modifier waypoints (lat/lon = 0) would otherwise skew distance and altitude.
const waypoints = positionalWaypoints;

const hoveredPoint = ref<ScaledProfilePoint | null>(null);

// Chart dimensions, in units of the svg. The chart is never drawn smaller than one pixel per unit
// (.profile-chart), so the font sizes below are at least that many pixels.
const chartWidth = 800;
const chartHeight = 190;
const padding = {
    top: 28,
    right: 28,
    bottom: 40,
    left: 58,
};

// Ground elevation in feet AMSL (fetched from API)
const groundElevation = ref(0); // Average ground elevation for display
const terrainSamples = ref<TerrainSample[]>([]); // Terrain samples with {distance, elevation, lat, lon}
const isFetchingElevation = ref(false);
/** The last lookup of the ground gave no usable answer: said under the figures, which show no ground then. */
const groundLookupFailed = ref(false);
const elevationFetchSeq = ref(0); // Monotonic sequence to prevent race conditions

// Segment-level caching for terrain data
// Key: "uid1-uid2", Value: { samples: [...], fromPos: {lat, lon}, toPos: {lat, lon} }
const segmentCache = ref(new Map<string, CachedSegment>());
/** Whether the chart is wider than its box, which then scrolls sideways. */
const chartScroller = ref<HTMLElement | null>(null);
const chartScrolls = ref(false);
useResizeObserver(chartScroller, () => {
    const box = chartScroller.value;
    chartScrolls.value = box !== null && box.scrollWidth > box.clientWidth;
});

// Terrain sampling configuration
const MIN_SAMPLE_INTERVAL_METERS = 50; // Minimum distance between samples (50m resolution)
const MAX_SAMPLES_PER_SEGMENT = 50; // Maximum samples between waypoints

// Generate cache key for a segment between two waypoints
const getSegmentKey = (fromUid: string, toUid: string) => `${fromUid}-${toUid}`;

/** Metres between two positions, along the great circle. */
const calculateDistance = (lat1: number, lon1: number, lat2: number, lon2: number) =>
    getDistance([lon1, lat1], [lon2, lat2]);

// Interpolate a point along a great circle path
// fraction is between 0 (start) and 1 (end)
const interpolatePoint = (lat1: number, lon1: number, lat2: number, lon2: number, fraction: number) => {
    // Calculate distance first to check for zero/near-zero case
    const distance = calculateDistance(lat1, lon1, lat2, lon2);

    // Guard against division by zero for identical or very close waypoints
    if (distance < 0.001) {
        // Less than 1mm - return start coordinates
        return {
            latitude: lat1,
            longitude: lon1,
        };
    }

    const φ1 = (lat1 * Math.PI) / 180;
    const λ1 = (lon1 * Math.PI) / 180;
    const φ2 = (lat2 * Math.PI) / 180;
    const λ2 = (lon2 * Math.PI) / 180;

    const d = distance / 6371000; // Angular distance in radians

    const a = Math.sin((1 - fraction) * d) / Math.sin(d);
    const b = Math.sin(fraction * d) / Math.sin(d);

    const x = a * Math.cos(φ1) * Math.cos(λ1) + b * Math.cos(φ2) * Math.cos(λ2);
    const y = a * Math.cos(φ1) * Math.sin(λ1) + b * Math.cos(φ2) * Math.sin(λ2);
    const z = a * Math.sin(φ1) + b * Math.sin(φ2);

    const φ = Math.atan2(z, Math.hypot(x, y));
    const λ = Math.atan2(y, x);

    return {
        latitude: (φ * 180) / Math.PI,
        longitude: (λ * 180) / Math.PI,
    };
};

// Calculate profile points with cumulative distance
const profilePoints = computed(() => {
    if (waypoints.value.length === 0) {
        return [];
    }

    let cumulativeDistance = 0;
    const points = waypoints.value.map((wp, index) => {
        if (index > 0) {
            const prevWp = waypoints.value[index - 1];
            cumulativeDistance += calculateDistance(prevWp.latitude, prevWp.longitude, wp.latitude, wp.longitude);
        }

        return {
            uid: wp.uid,
            order: wp.order,
            altitude: wp.altitude,
            distance: cumulativeDistance,
            latitude: wp.latitude,
            longitude: wp.longitude,
        };
    });

    return points;
});

// Total distance
const totalDistance = computed(() => {
    if (profilePoints.value.length === 0) {
        return 0;
    }
    return profilePoints.value[profilePoints.value.length - 1].distance;
});

// Min and max altitude (already in feet from waypoint data)
const minAltitude = computed(() => {
    if (waypoints.value.length === 0) {
        return 0;
    }
    return Math.round(Math.min(...waypoints.value.map((wp) => wp.altitude)));
});

const maxAltitude = computed(() => {
    if (waypoints.value.length === 0) {
        return 0;
    }
    return Math.round(Math.max(...waypoints.value.map((wp) => wp.altitude)));
});

// Ground at or below sea level is ground too: whether it is known is not read from its value.
const groundKnown = computed(() => terrainSamples.value.length > 0);
const groundLines = computed(() =>
    groundKnown.value
        ? [
              { name: "ground", elevation: groundElevation.value, label: "flightPlanAvgGround" },
              { name: "max-ground", elevation: maxGroundElevation.value, label: "flightPlanMaxGround" },
          ]
        : [],
);
const groundText = (elevation: number) =>
    groundKnown.value ? `${formatAltitude(elevation)} ${t("flightPlanAmsl")}` : t("flightPlanNoValue");

// Max ground elevation from terrain samples
const maxGroundElevation = computed(() => {
    if (terrainSamples.value.length === 0) {
        return 0;
    }
    return Math.round(Math.max(...terrainSamples.value.map((sample) => sample.elevation)));
});

// Total flight time, as the firmware flies the plan (flight_plan_nav.c): each leg at the speed of the
// waypoint it flies to (legCruiseMpsFor), plus the time a waypoint holds or stays. A delay is not added
// to that: it slows the leg after it so that the leg takes at least the delay (legCruiseCapMps). A
// waypoint with speed 0 is flown at the vehicle's default speed, which the plan does not know: no time
// is given then.
/** A time in minutes as text: whole minutes, with hours from 60 on. */
function minutesText(minutes: number): string {
    const rounded = Math.round(minutes);
    if (rounded < 1) {
        return minutes > 0 ? `< 1 ${MINUTES_UNIT}` : `0 ${MINUTES_UNIT}`;
    }
    return rounded < 60
        ? `${rounded} ${MINUTES_UNIT}`
        : `${Math.floor(rounded / 60)} ${HOURS_UNIT} ${rounded % 60} ${MINUTES_UNIT}`;
}
const totalFlightTime = computed(() => {
    let minutes = 0;
    let delay = 0;
    let from: Waypoint | null = null;
    for (const wp of sortedWaypoints.value) {
        // `|| 0`: a duration that is not a number counts as none.
        const wait = Math.max(wp.duration || 0, 0);
        if (wp.type === "delay") {
            // Of several delays before one leg the firmware keeps the last (drainModifiers).
            delay = wait;
            continue;
        }
        if (!hasWaypointPosition(wp.type)) {
            continue;
        }
        if (from) {
            // `|| 0`: a speed that is not a number counts as the default speed.
            const speed = wp.speed || 0;
            if (speed <= 0) {
                return t("flightPlanFlightTimeDefaultSpeed");
            }
            const distanceNM =
                calculateDistance(from.latitude, from.longitude, wp.latitude, wp.longitude) * METERS_TO_NAUTICAL_MILES;
            minutes += Math.max((distanceNM / speed) * 60, delay);
        }
        delay = 0;
        minutes += wait;
        from = wp;
    }
    return minutesText(minutes);
});

// Combined maximum for y-axis scaling (considers both flight path and terrain)
const combinedMax = computed(() => {
    return groundKnown.value ? Math.max(maxAltitude.value, maxGroundElevation.value) : maxAltitude.value;
});

// The chart starts at sea level, or below it when a waypoint or the ground is lower.
const combinedMin = computed(() => {
    const lowestGround = groundKnown.value ? Math.min(...terrainSamples.value.map((sample) => sample.elevation)) : 0;
    return Math.min(0, minAltitude.value, Math.floor(lowestGround));
});

// The altitudes the chart shows, in feet: from the lowest value to a tenth above the highest. A plan
// at one altitude gets 100 ft of height, so that its line is not the whole chart.
const axisRange = computed(() => {
    const min = combinedMin.value;
    const range = combinedMax.value - min || 100;
    return { min, max: min + range * 1.1 };
});

// Y-axis ticks. Tick values are round numbers in the selected display unit, within what the chart
// shows; the chart itself is scaled in feet, so each tick converts back for its y position.
const yAxisTicks = computed(() => {
    const min = altitudeToDisplay(axisRange.value.min);
    const max = altitudeToDisplay(axisRange.value.max);
    const tickCount = 5;
    const step = Math.ceil((max - min) / (tickCount - 1) / 10) * 10 || 10;

    const ticks = [];
    // From the first round value at or above the lowest: sea level unless the chart goes below it.
    for (let value = Math.ceil(min / step) * step; value <= max; value += step) {
        ticks.push({ value, y: scaleY(altitudeFromDisplay(value)) });
    }
    return ticks;
});

// Scale functions
const scaleX = (distance: number) => {
    const total = totalDistance.value || 1;
    const plotWidth = chartWidth - padding.left - padding.right;
    return padding.left + (distance / total) * plotWidth;
};

const scaleY = (altitude: number) => {
    const { min, max } = axisRange.value;
    const plotHeight = chartHeight - padding.top - padding.bottom;
    return chartHeight - padding.bottom - ((altitude - min) / (max - min)) * plotHeight;
};

// Profile points with scaled x/y coordinates for rendering
const scaledProfilePoints = computed(() => {
    return profilePoints.value.map((point) => ({
        ...point,
        x: scaleX(point.distance),
        y: scaleY(point.altitude),
    }));
});

interface ChartPoint {
    x: number;
    y: number;
}

/** An SVG path through the points; empty for none. */
const linePathOf = (points: ChartPoint[]) =>
    points.map((point, index) => `${index === 0 ? "M" : "L"} ${point.x} ${point.y}`).join(" ");

/** The path through the points, closed along the chart's bottom edge. */
const areaPathOf = (points: ChartPoint[]) => {
    if (points.length === 0) {
        return "";
    }
    const baseY = chartHeight - padding.bottom;
    return `${linePathOf(points)} L ${points.at(-1)!.x} ${baseY} L ${points[0].x} ${baseY} Z`;
};

// The route's line and the fill below it
const linePath = computed(() => linePathOf(scaledProfilePoints.value));
const areaPath = computed(() => areaPathOf(scaledProfilePoints.value));

// The ground's line and fill, from the sampled elevations
const terrainPoints = computed(() =>
    terrainSamples.value.map((sample) => ({ x: scaleX(sample.distance), y: scaleY(sample.elevation) })),
);
const terrainLinePath = computed(() => linePathOf(terrainPoints.value));
const terrainAreaPath = computed(() => areaPathOf(terrainPoints.value));

/** The waypoint whose figures the chart shows: the hovered one, or else the selected one. */
const detailPoint = computed<ScaledProfilePoint | null>(
    () =>
        hoveredPoint.value ??
        scaledProfilePoints.value.find((point) => point.uid === selectedWaypointUid.value) ??
        null,
);
/** A waypoint's short name on the chart, numbered as in the list. */
const waypointLabel = (point: ScaledProfilePoint) => t("flightPlanWaypointShort", { number: point.order + 1 });

/** The box of figures: its size, and where its lines of text sit in it. */
const DETAIL_BOX = { width: 130, height: 54, gap: 10, firstLine: 16, lineHeight: 15 };
/**
 * Where the figures are drawn: above their marker and clear of it, below it when there is no room
 * above, and inside the chart at either end.
 */
const detailBox = computed(() => {
    const point = detailPoint.value;
    if (!point) {
        return null;
    }
    const above = point.y - DETAIL_BOX.gap - DETAIL_BOX.height;
    return {
        x: Math.min(Math.max(point.x - DETAIL_BOX.width / 2, 0), chartWidth - DETAIL_BOX.width),
        y: above >= 0 ? above : point.y + DETAIL_BOX.gap,
        lines: detailLines(point),
    };
});
/** A waypoint's figures, as short as the chart needs them: its name, altitude and distance along the route. */
const detailLines = (point: ScaledProfilePoint) => [
    waypointLabel(point),
    `${t("flightPlanAlt")}: ${formatAltitude(point.altitude)}`,
    `${t("flightPlanDist")}: ${formatDistance(point.distance)}`,
];
const selectedText = computed(() => {
    const selected = scaledProfilePoints.value.find((point) => point.uid === selectedWaypointUid.value);
    // Read out, not looked at: whole words in place of the chart's abbreviations.
    return selected
        ? t("flightPlanElevationSelected", {
              number: selected.order + 1,
              altitude: formatAltitude(selected.altitude),
              distance: formatDistance(selected.distance),
          })
        : "";
});

const handleMarkerHover = (point: ScaledProfilePoint) => {
    hoveredPoint.value = point;
};

const handleMouseLeave = () => {
    hoveredPoint.value = null;
};

// Check if a segment's waypoints have moved (positions changed)
const hasSegmentMoved = (segmentKey: string, fromPos: LatLon, toPos: LatLon) => {
    const cached = segmentCache.value.get(segmentKey);
    if (!cached) {
        return true; // Not cached, needs fetching
    }

    // Check if positions match (with small tolerance for floating point comparison)
    const tolerance = 0.000001; // ~0.1m tolerance
    const fromMoved =
        Math.abs(cached.fromPos.lat - fromPos.lat) > tolerance ||
        Math.abs(cached.fromPos.lon - fromPos.lon) > tolerance;
    const toMoved =
        Math.abs(cached.toPos.lat - toPos.lat) > tolerance || Math.abs(cached.toPos.lon - toPos.lon) > tolerance;

    return fromMoved || toMoved;
};

// Partition waypoint segments into cached and uncached
const partitionSegments = () => {
    const segmentsToFetch: SegmentToFetch[] = [];
    const cachedSamples: TerrainSample[] = [];
    const planKeys = new Set<string>();
    let cumulativeDistance = 0;

    for (let i = 1; i < waypoints.value.length; i++) {
        const prevWp = waypoints.value[i - 1];
        const wp = waypoints.value[i];
        const segmentKey = getSegmentKey(prevWp.uid, wp.uid);
        const segmentDistance = calculateDistance(prevWp.latitude, prevWp.longitude, wp.latitude, wp.longitude);
        const fromPos = { lat: prevWp.latitude, lon: prevWp.longitude };
        const toPos = { lat: wp.latitude, lon: wp.longitude };

        if (hasSegmentMoved(segmentKey, fromPos, toPos)) {
            segmentsToFetch.push({
                key: segmentKey,
                fromPos,
                toPos,
                segmentDistance,
                startDistance: cumulativeDistance,
            });
        } else {
            // hasSegmentMoved() returned false, so the segment is cached.
            const cached = segmentCache.value.get(segmentKey);
            cachedSamples.push(
                ...(cached?.samples ?? []).map((s) => ({ ...s, distance: cumulativeDistance + s.relativeDistance })),
            );
        }

        cumulativeDistance += segmentDistance;
        planKeys.add(segmentKey);
    }
    // The ground under a leg that is no longer in the plan is not kept.
    for (const key of segmentCache.value.keys()) {
        if (!planKeys.has(key)) {
            segmentCache.value.delete(key);
        }
    }

    return { segmentsToFetch, cachedSamples };
};

// Generate sample points along segments that need elevation data
const generateSegmentSamples = (segmentsToFetch: SegmentToFetch[]) => {
    const samplesToFetch: SampleToFetch[] = [];
    const segmentSampleRanges: SegmentSampleRange[] = [];

    for (const segment of segmentsToFetch) {
        const startIdx = samplesToFetch.length;
        const numSamples = Math.max(
            0,
            Math.min(Math.floor(segment.segmentDistance / MIN_SAMPLE_INTERVAL_METERS), MAX_SAMPLES_PER_SEGMENT),
        );

        samplesToFetch.push({
            latitude: segment.fromPos.lat,
            longitude: segment.fromPos.lon,
            relativeDistance: 0,
        });

        for (let j = 1; j <= numSamples; j++) {
            const fraction = j / (numSamples + 1);
            const point = interpolatePoint(
                segment.fromPos.lat,
                segment.fromPos.lon,
                segment.toPos.lat,
                segment.toPos.lon,
                fraction,
            );
            samplesToFetch.push({
                latitude: point.latitude,
                longitude: point.longitude,
                relativeDistance: fraction * segment.segmentDistance,
            });
        }

        samplesToFetch.push({
            latitude: segment.toPos.lat,
            longitude: segment.toPos.lon,
            relativeDistance: segment.segmentDistance,
        });
        segmentSampleRanges.push({ segment, startIdx, endIdx: samplesToFetch.length });
    }

    return { samplesToFetch, segmentSampleRanges };
};

// Fetch elevations from API in batches
const fetchElevationBatches = async (samplesToFetch: SampleToFetch[]) => {
    const allElevations: number[] = [];
    const batchSize = 100;

    for (let i = 0; i < samplesToFetch.length; i += batchSize) {
        const batch = samplesToFetch.slice(i, i + batchSize);
        const locations = batch.map((s) => ({ latitude: s.latitude, longitude: s.longitude }));

        const response = await fetch("https://api.open-elevation.com/api/v1/lookup", {
            method: "POST",
            headers: { Accept: "application/json", "Content-Type": "application/json" },
            body: JSON.stringify({ locations }),
        });

        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }

        // One elevation for each point asked for, or the lookup has failed: a missing one is not sea
        // level, and a short answer would put every later elevation on the wrong point.
        const data: { results?: { elevation: number }[] } = await response.json();
        const elevations = (data.results ?? []).map((result) => result?.elevation);
        if (elevations.length !== batch.length || !elevations.every((elevation) => Number.isFinite(elevation))) {
            throw new Error("Elevation lookup answered without an elevation for every point");
        }
        allElevations.push(...elevations.map((elevation) => Math.round(elevation * METERS_TO_FEET)));

        if (i + batchSize < samplesToFetch.length) {
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
    }

    return allElevations;
};

// Cache fetched segments and produce absolute-distance samples
const cacheAndMergeSamples = (
    segmentSampleRanges: SegmentSampleRange[],
    samplesToFetch: SampleToFetch[],
    allElevations: number[],
) => {
    const samples: TerrainSample[] = [];

    for (const { segment, startIdx, endIdx } of segmentSampleRanges) {
        const segmentSamples: SegmentSample[] = [];

        for (let i = startIdx; i < endIdx; i++) {
            const sample = samplesToFetch[i];
            const elevation = allElevations[i];

            segmentSamples.push({
                latitude: sample.latitude,
                longitude: sample.longitude,
                relativeDistance: sample.relativeDistance,
                elevation,
            });
            samples.push({
                latitude: sample.latitude,
                longitude: sample.longitude,
                distance: segment.startDistance + sample.relativeDistance,
                elevation,
            });
        }

        segmentCache.value.set(segment.key, {
            samples: segmentSamples,
            fromPos: segment.fromPos,
            toPos: segment.toPos,
        });
    }

    return samples;
};

// Fetch ground elevation with segment-level caching
const fetchGroundElevation = async () => {
    elevationFetchSeq.value++;
    const currentSeq = elevationFetchSeq.value;

    if (waypoints.value.length === 0) {
        groundElevation.value = 0;
        terrainSamples.value = [];
        isFetchingElevation.value = false;
        groundLookupFailed.value = false;
        return;
    }

    isFetchingElevation.value = true;

    try {
        const { segmentsToFetch, cachedSamples } = partitionSegments();
        const allSegmentSamples = [...cachedSamples];

        if (segmentsToFetch.length > 0) {
            const { samplesToFetch, segmentSampleRanges } = generateSegmentSamples(segmentsToFetch);
            const allElevations = await fetchElevationBatches(samplesToFetch);
            allSegmentSamples.push(...cacheAndMergeSamples(segmentSampleRanges, samplesToFetch, allElevations));
        }

        if (currentSeq === elevationFetchSeq.value) {
            allSegmentSamples.sort((a, b) => a.distance - b.distance);
            terrainSamples.value = allSegmentSamples;
            groundLookupFailed.value = false;

            if (allSegmentSamples.length > 0) {
                const sum = allSegmentSamples.reduce((acc, sample) => acc + sample.elevation, 0);
                groundElevation.value = Math.round(sum / allSegmentSamples.length);
            }
        }
    } catch (error) {
        console.error("Failed to fetch ground elevation:", error);
        if (currentSeq === elevationFetchSeq.value) {
            groundElevation.value = 0;
            terrainSamples.value = [];
            groundLookupFailed.value = true;
        }
    } finally {
        if (currentSeq === elevationFetchSeq.value) {
            isFetchingElevation.value = false;
        }
    }
};

// Watch waypoints and fetch ground elevation when they change
watch(
    () => waypoints.value,
    () => {
        fetchGroundElevation();
    },
    { deep: true, immediate: true },
);
</script>

<style lang="less">
.elevation-profile {
    .profile-stats {
        display: flex;
        gap: 1rem;
        flex-wrap: wrap;
        margin-bottom: 0.75rem;
    }

    .profile-stats .stat {
        color: var(--text);
        font-size: 0.75rem;
    }

    .profile-stats .stat strong {
        color: var(--surface-950);
    }

    .profile-chart-container {
        width: 100%;
        overflow-x: auto;
    }

    /* Drawn inside: the box around the chart would cut a ring outside it. */
    .profile-chart-container:focus-visible {
        outline: none;
        box-shadow: inset 0 0 0 2px var(--ui-border-inverted);
    }

    /* Never smaller than one pixel per unit of the svg, which keeps its text at the 11 px it is set in:
       a narrow screen scrolls the chart sideways. */
    .profile-chart {
        width: 100%;
        min-width: 50rem;
        height: auto;
        display: block;
    }

    /* SVG styles */
    .grid-line {
        stroke: var(--surface-500);
        stroke-width: 0.5;
        opacity: 0.3;
    }

    .grid-line-light {
        stroke: var(--surface-500);
        stroke-width: 0.5;
        opacity: 0.15;
    }

    .axis-label {
        fill: var(--text);
        font-size: 11px;
        font-family: sans-serif;
    }

    .terrain-area {
        fill: var(--surface-700);
        opacity: 0.2;
    }

    /* The ground's lines lie under the route's fill and on the ground's fill: this step keeps 3:1 on both. */
    .terrain-line {
        fill: none;
        stroke: var(--surface-800);
        stroke-width: 1.5;
    }

    .elevation-area {
        fill: var(--primary-500);
        opacity: 0.15;
    }

    /* The primary colour is too light for a line on a light background; a darker step of it is used there. */
    .elevation-line {
        fill: none;
        stroke: var(--primary-800);
        stroke-width: 1.5;
    }

    /* Outlined in the text colour, so a marker stands out from the background in every theme. */
    .waypoint-marker {
        fill: var(--primary-500);
        stroke: var(--surface-950);
        stroke-width: 1;
        cursor: pointer;
        transition: all 0.2s;
    }

    .waypoint-marker:hover {
        r: 4;
        fill: var(--primary-600);
    }

    /* Larger and filled in the text colour: the selected marker differs by more than a colour. */
    .waypoint-marker.selected {
        fill: var(--surface-950);
        stroke: var(--primary-500);
        stroke-width: 2;
    }

    @media (prefers-reduced-motion: reduce) {
        .waypoint-marker {
            transition: none;
        }
    }

    .waypoint-label {
        fill: var(--text);
        font-size: 11px;
        font-weight: bold;
        pointer-events: none;
        font-family: sans-serif;
    }

    .ground-line {
        stroke: var(--surface-800);
        stroke-width: 1;
        stroke-dasharray: 4, 2;
    }

    /* Both in the text colour: the error colour is too dim for small text on a dark background. */
    .ground-label {
        fill: var(--surface-900);
        font-size: 11px;
        font-family: sans-serif;
        font-weight: bold;
    }

    .max-ground-line {
        stroke: var(--error-500);
        stroke-width: 1;
        stroke-dasharray: 2, 2;
    }

    .tooltip-bg {
        fill: var(--surface-950);
        opacity: 0.9;
        stroke: var(--primary-500);
        stroke-width: 0.5;
    }

    .tooltip-text {
        fill: var(--surface-50);
        font-size: 11px;
        font-family: sans-serif;
        pointer-events: none;
    }

    /* Responsive */
    @media (max-width: 575px) {
        .profile-stats {
            flex-direction: column;
            gap: 0.5rem;
        }
    }
}

/* On a dark background the primary colour itself has the contrast. */
.dark .elevation-profile .elevation-line {
    stroke: var(--primary-500);
}
</style>
