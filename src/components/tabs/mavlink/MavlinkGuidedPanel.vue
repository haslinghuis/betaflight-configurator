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
    <UiBox type="neutral" :title="$t('mavlinkGuidedTitle')" :help="$t('mavlinkGuidedHelp')" class="mavlink-guided">
        <UiBox v-if="clearedReason" role="status" data-testid="mavlink-guided-cleared" highlight>
            <p class="text-sm">{{ $t(clearedReason) }}</p>
        </UiBox>
        <div class="grid grid-cols-[2fr_1fr] max-[1055px]:grid-cols-1 gap-4">
            <div ref="mapContainerRef" class="map-container">
                <!-- A section with a label is a region. useLocatedMap makes it focusable, for the keys. -->
                <section
                    ref="mapRef"
                    class="map"
                    :aria-label="$t('mavlinkGuidedMapLabel')"
                    :aria-describedby="mapKeyboardId"
                    data-testid="mavlink-guided-map"
                ></section>
                <output v-if="isLoading" class="map-loading">{{ $t("flightPlanLoading") }}</output>
            </div>

            <div class="flex flex-col gap-2">
                <!-- First in the column, so on a narrow screen they sit directly below the map. -->
                <div class="grid grid-cols-2 gap-2">
                    <UButton
                        :disabled="!urgentReady"
                        :loading="isRunning('mavlinkGuidedPause')"
                        variant="soft"
                        data-testid="mavlink-pause"
                        @click="run('mavlinkGuidedPause', control.pause)"
                    >
                        {{ $t("mavlinkGuidedPause") }}
                    </UButton>
                    <UButton
                        :disabled="!urgentReady"
                        :loading="isRunning('mavlinkGuidedLand')"
                        color="warning"
                        data-testid="mavlink-land"
                        @click="ask('land')"
                    >
                        {{ $t("mavlinkGuidedLand") }}
                    </UButton>
                </div>

                <!-- The age changes each second: it stays out of the live region, which tells the state. -->
                <p v-show="craftText" class="text-sm text-muted">
                    <output data-testid="mavlink-craft-state">{{ craftText }}</output>
                    <span v-if="craftAgeText" data-testid="mavlink-craft-age">{{ " " + craftAgeText }}</span>
                </p>
                <p :id="mapKeyboardId" class="text-sm text-muted" data-testid="mavlink-guided-map-keyboard">
                    {{ $t("mavlinkGuidedMapKeyboard") }}
                </p>
                <!-- With a target, the two fields below show it. -->
                <p v-if="!target" class="text-sm text-muted" data-testid="mavlink-guided-pick-target">
                    {{ $t("mavlinkGuidedPickTarget") }}
                </p>
                <SettingNumberRow
                    :label="$t('mavlinkGuidedLatitude')"
                    v-model="targetLat"
                    coordinate
                    :min="-90"
                    :max="90"
                    data-testid="mavlink-guided-lat"
                />
                <SettingNumberRow
                    :label="$t('mavlinkGuidedLongitude')"
                    v-model="targetLon"
                    coordinate
                    :min="-180"
                    :max="180"
                    data-testid="mavlink-guided-lon"
                />
                <SettingNumberRow
                    :label="$t('mavlinkGuidedAltitude')"
                    v-model="altitude"
                    :help="$t('mavlinkGuidedAltitudeHelp')"
                    :min="0"
                    :max="500"
                />
                <SettingNumberRow
                    :label="$t('mavlinkGuidedSpeed')"
                    v-model="speed"
                    :help="$t('mavlinkGuidedSpeedHelp')"
                    :min="0.5"
                    :max="30"
                    :step="0.5"
                />
                <SettingNumberRow
                    :label="$t('mavlinkGuidedOrbitRadius')"
                    v-model="radius"
                    :help="$t('mavlinkGuidedOrbitRadiusHelp')"
                    :min="1"
                    :max="500"
                />

                <div class="grid grid-cols-2 gap-2">
                    <UButton
                        :disabled="!ready || altitude === null || inAir"
                        :loading="isRunning('mavlinkGuidedTakeoff')"
                        data-testid="mavlink-takeoff"
                        @click="ask('takeoff')"
                    >
                        {{ $t("mavlinkGuidedTakeoff") }}
                    </UButton>
                    <UButton
                        :disabled="!ready || !target || onGround"
                        :loading="isRunning('mavlinkGuidedGoTo')"
                        data-testid="mavlink-goto"
                        @click="ask('goTo')"
                    >
                        {{ $t("mavlinkGuidedGoTo") }}
                    </UButton>
                    <UButton
                        :disabled="!ready || !target || onGround"
                        :loading="isRunning('mavlinkGuidedOrbit')"
                        data-testid="mavlink-orbit"
                        @click="ask('orbit')"
                    >
                        {{ $t("mavlinkGuidedOrbit") }}
                    </UButton>
                    <UButton
                        :disabled="!ready || !control.missionPaused"
                        :loading="isRunning('mavlinkGuidedResume')"
                        variant="soft"
                        data-testid="mavlink-resume"
                        @click="ask('resume')"
                    >
                        {{ $t("mavlinkGuidedResume") }}
                    </UButton>
                    <UButton
                        :disabled="!ready || !mission.vehicleTotal || mavlink.missionUnsupported"
                        :loading="isRunning('mavlinkGuidedStartMission')"
                        variant="soft"
                        data-testid="mavlink-mission"
                        @click="ask('startMission')"
                    >
                        {{ $t("mavlinkGuidedStartMission") }}
                    </UButton>
                    <UButton
                        :disabled="!ready"
                        :loading="isRunning('mavlinkGuidedSetSpeed') || isRunning('mavlinkGuidedResetSpeed')"
                        variant="soft"
                        data-testid="mavlink-speed"
                        @click="run(speedCommand, () => control.changeSpeed(speed))"
                    >
                        {{ $t(speedCommand) }}
                    </UButton>
                </div>

                <!-- Why buttons are off: one reason for all of them, or the ones for single buttons. -->
                <MavlinkWarningNote v-if="blockedNote" data-testid="mavlink-guided-blocked">
                    {{ $t(blockedNote) }}
                </MavlinkWarningNote>
                <ul
                    v-else-if="flightStateNote || buttonNotes.length > 0"
                    class="text-sm text-muted flex flex-col gap-1"
                    data-testid="mavlink-guided-notes"
                >
                    <li v-if="flightStateNote" data-testid="mavlink-flight-state-note">{{ $t(flightStateNote) }}</li>
                    <li v-for="note in buttonNotes" :key="note">{{ $t(note) }}</li>
                </ul>

                <output v-if="outcome" :class="['block text-sm', outcome.ok ? 'text-muted' : 'text-error']">
                    {{ outcome.text }}
                </output>
            </div>
        </div>
        <!-- Below the controls, so that Pause and Land stay directly under the map on a narrow screen. -->
        <p v-if="mavlink.vehicle" class="text-sm text-muted" data-testid="mavlink-guided-legend">
            {{ $t("mavlinkGuidedMapLegend") }}
        </p>

        <!-- No confirm while the read that was asked for runs: its result belongs in the answer. -->
        <ConfirmDialog
            :open="confirming !== null"
            :title="$t('mavlinkConfirmTitle', { action: confirmTitle })"
            :confirm-label="confirmTitle"
            :color="shown === 'land' ? 'warning' : 'primary'"
            :disabled="offerRead && mission.busy"
            confirm-testid="mavlink-guided-confirm"
            @cancel="cancel()"
            @confirm="confirm"
        >
            <p>{{ confirmBody }}</p>
            <ul
                v-if="confirmDetails.length"
                class="list-disc ps-5 mt-2"
                aria-live="polite"
                data-testid="mavlink-guided-details"
            >
                <li
                    v-for="detail in confirmDetails"
                    :key="detail.text"
                    :class="{ 'text-[var(--warning-700)]': detail.warning }"
                >
                    {{ detail.text }}
                </li>
            </ul>
            <template v-if="offerRead" #actions>
                <UButton
                    variant="soft"
                    :loading="mission.reading"
                    :disabled="mission.busy"
                    data-testid="mavlink-guided-read-first"
                    @click="mission.download()"
                >
                    {{ $t("mavlinkGuidedReadFirst") }}
                </UButton>
            </template>
        </ConfirmDialog>
    </UiBox>
</template>

<script setup lang="ts">
import MavlinkWarningNote from "./MavlinkWarningNote.vue";
import { computed, ref, useId, watch, type Ref } from "vue";
import { useTranslation } from "i18next-vue";
import { Feature } from "ol";
import type MapBrowserEvent from "ol/MapBrowserEvent";
import { LineString, Point } from "ol/geom";
import { Vector as LayerVector } from "ol/layer";
import { fromLonLat, toLonLat } from "ol/proj";
import { getDistance } from "ol/sphere";
import { Vector as SourceVector } from "ol/source";
import { Circle, Fill, RegularShape, Stroke, Style, Text } from "ol/style";
import UiBox from "@/components/elements/UiBox.vue";
import SettingNumberRow from "@/components/elements/SettingNumberRow.vue";
import ConfirmDialog from "@/components/elements/ConfirmDialog.vue";
import { useLocatedMap, type LocatedMapInstance } from "@/composables/useLocatedMap";
import { useMavlinkCommandOutcome } from "@/composables/useMavlinkCommandOutcome";
import { useMavlinkConfirmation } from "@/composables/useMavlinkConfirmation";
import { getCssVar } from "@/js/utils/cssVar";
import { useMavlinkStore } from "@/stores/mavlink";
import { useMavlinkControlStore, type GuidedTarget } from "@/stores/mavlinkControl";
import { useMavlinkTelemetryStore } from "@/stores/mavlinkTelemetry";
import { useMavlinkMissionStore } from "@/stores/mavlinkMission";
import { COORDINATE_DECIMALS } from "@/js/flight_plan_limits";
import { MAV_LANDED_STATE } from "@/js/protocols/mavlink/definitions";
import { isPositionalItem, type MissionItem } from "@/js/protocols/mavlink/missionItems";

type Action = "takeoff" | "land" | "goTo" | "orbit" | "resume" | "startMission";

const { t } = useTranslation();
const mavlink = useMavlinkStore();
const control = useMavlinkControlStore();
const telemetry = useMavlinkTelemetryStore();
const mission = useMavlinkMissionStore();
const { busy, outcome, run, isRunning } = useMavlinkCommandOutcome();

/** A number field's value. A cleared field emits undefined; it is kept as null, "no value". */
function numberField(initial: number | null) {
    const value = ref<number | null>(initial);
    return computed<number | null, number | null | undefined>({
        get: () => value.value,
        set: (next) => (value.value = next ?? null),
    });
}

const DEFAULT_ALTITUDE_M = 10;
const DEFAULT_RADIUS_M = 10;
/** Metres above home; null keeps the current altitude for Go to and Orbit. */
const altitude = numberField(DEFAULT_ALTITUDE_M);
/** m/s; null uses the vehicle's default. */
const speed = numberField(null);
const radius = numberField(DEFAULT_RADIUS_M);
/** The target, picked on the map or typed in (degrees). */
const targetLat = numberField(null);
const targetLon = numberField(null);
const target = computed(() =>
    targetLat.value === null || targetLon.value === null ? null : { lat: targetLat.value, lon: targetLon.value },
);
/** The speed button sets the typed speed, or goes back to the vehicle's default with none typed. */
const speedCommand = computed(() => (speed.value === null ? "mavlinkGuidedResetSpeed" : "mavlinkGuidedSetSpeed"));
// A confirmation belongs to the vehicle it was asked about; another vehicle taking over withdraws it.
const { confirming, shown, ask, cancel, take } = useMavlinkConfirmation<Action>();

const ready = computed(() => mavlink.vehicleAlive && !busy.value);
/** Pause and Land do not wait for the answer to another command: they are what stops a flight. */
const urgentReady = computed(() => mavlink.vehicleAlive);

// Actions by flight state, as the vehicle reports it. An unknown state disables nothing, and Pause and Land
// are never disabled by it: the report could be wrong.
/** The firmware refuses Go to and Orbit on the ground. */
const onGround = computed(() => telemetry.landedState === MAV_LANDED_STATE.ON_GROUND);
const inAir = computed(() => telemetry.landedState === MAV_LANDED_STATE.IN_AIR);
const flightStateNote = computed(() => {
    if (onGround.value) {
        return "mavlinkGuidedOnGround";
    }
    return inAir.value ? "mavlinkGuidedInAir" : null;
});
/** Why nothing at all can be sent, or null. */
const blockedNote = computed(() => {
    if (mavlink.noVehicleNote) {
        return mavlink.noVehicleNote;
    }
    return mavlink.vehicleAlive ? null : "mavlinkVehicleSilentNote";
});
/** Why single buttons are off, where their own state does not show it. */
const buttonNotes = computed(() => {
    const notes: string[] = [];
    if (altitude.value === null && !inAir.value) {
        notes.push("mavlinkGuidedTakeoffNeedsAltitude");
    }
    if (!control.missionPaused) {
        notes.push("mavlinkGuidedResumeNeedsPause");
    }
    if (mavlink.missionUnsupported || !mission.vehicleTotal) {
        notes.push("mavlinkGuidedStartNeedsMission");
    }
    return notes;
});

/** Whole seconds since the craft's last position with a fix. */
const craftAgeS = computed(() =>
    telemetry.lastFix ? Math.max(0, Math.floor((mavlink.now - telemetry.lastFix.at) / 1000)) : 0,
);
const craftText = computed(() => {
    if (!mavlink.vehicle) {
        return "";
    }
    if (!telemetry.lastFix) {
        return t("mavlinkCraftNoFix");
    }
    return telemetry.fixCurrent ? t("mavlinkCraftCurrent") : t("mavlinkCraftLastKnown");
});
const craftAgeText = computed(() =>
    mavlink.vehicle && telemetry.lastFix && !telemetry.fixCurrent ? t("mavlinkCraftAge", { age: craftAgeS.value }) : "",
);

/** Why the panel was emptied, until the user picks a target again or a vehicle answers on a new link. */
const clearedReason = ref<string | null>(null);

// A target and its values were chosen for one vehicle: they go when the link closes or the link adopts
// another vehicle. A target picked before any vehicle answered stays.
watch(
    () => mavlink.vehicleKey,
    (vehicle, previous) => {
        if (previous === null) {
            clearedReason.value = null;
            return;
        }
        clearedReason.value = vehicle === null ? "mavlinkGuidedClearedLinkClosed" : "mavlinkGuidedClearedOtherVehicle";
        targetLat.value = null;
        targetLon.value = null;
        altitude.value = DEFAULT_ALTITUDE_M;
        speed.value = null;
        radius.value = DEFAULT_RADIUS_M;
    },
);

// A command is named by its title, which is also the text of its button.
const ACTIONS: Record<Action, { title: string; body: string; send: () => Promise<unknown> }> = {
    takeoff: {
        title: "mavlinkGuidedTakeoff",
        body: "mavlinkGuidedTakeoffConfirm",
        send: () =>
            run("mavlinkGuidedTakeoff", () => control.takeoff(altitude.value ?? 0), "mavlinkTakeoffUnsupported"),
    },
    land: {
        title: "mavlinkGuidedLand",
        body: "mavlinkGuidedLandConfirm",
        send: () => run("mavlinkGuidedLand", control.land),
    },
    goTo: {
        title: "mavlinkGuidedGoTo",
        body: "mavlinkGuidedGoToTargetConfirm",
        send: () => run("mavlinkGuidedGoTo", () => control.goTo(guidedTarget(), speed.value)),
    },
    orbit: {
        title: "mavlinkGuidedOrbit",
        body: "mavlinkGuidedOrbitTargetConfirm",
        send: () => run("mavlinkGuidedOrbit", () => control.orbit(guidedTarget(), radius.value, speed.value)),
    },
    resume: {
        title: "mavlinkGuidedResume",
        body: "mavlinkGuidedResumeConfirm",
        send: () => run("mavlinkGuidedResume", control.resume),
    },
    startMission: {
        title: "mavlinkGuidedStartMission",
        body: "mavlinkGuidedStartMissionConfirm",
        send: () => {
            // The count may have changed while the confirmation was open.
            const total = mission.vehicleTotal;
            if (!total) {
                outcome.value = { ok: false, text: t("mavlinkGuidedNoMission") };
                return Promise.resolve();
            }
            // The whole mission: MISSION_START's last item is the last one run.
            return run(
                "mavlinkGuidedStartMission",
                () => control.startMission(total - 1),
                undefined,
                mavlink.armed ? undefined : "mavlinkGuidedStartAcceptedDisarmed",
            );
        },
    },
};

// From the action last asked about, so the dialog keeps its text while it closes.
const confirmTitle = computed(() => (shown.value ? t(ACTIONS[shown.value].title) : ""));
const confirmBody = computed(() =>
    shown.value
        ? // Only Take off names the altitude here; Go to and Orbit list it with the target.
          t(ACTIONS[shown.value].body, { altitude: altitude.value })
        : "",
);

interface ConfirmDetail {
    text: string;
    warning?: boolean;
}

interface MapPosition {
    lat: number;
    lon: number;
}

/** Where a mission item is drawn; null for one without a position (0, 0 is "no position" on the wire). */
function drawnAt(item: MissionItem): MapPosition | null {
    return isPositionalItem(item.command) && (item.x !== 0 || item.y !== 0)
        ? { lat: item.x / 1e7, lon: item.y / 1e7 }
        : null;
}

/** Metres between the craft's last position with a fix and a point, or null with no such position. */
function distanceFromCraft(point: { lat: number; lon: number }): number | null {
    const craft = telemetry.lastFix;
    return craft ? getDistance([craft.lon, craft.lat], [point.lon, point.lat]) : null;
}

/** An old craft position makes every distance from it doubtful. */
function stalePositionDetail(): ConfirmDetail[] {
    return telemetry.lastFix && !telemetry.fixCurrent
        ? [{ text: t("mavlinkGuidedConfirmStalePosition", { age: craftAgeS.value }), warning: true }]
        : [];
}

/** What is sent with the target besides its position: the speed, and for an orbit its radius. */
function flownDetails(orbit: boolean): ConfirmDetail[] {
    const speedDetail = {
        text:
            speed.value === null
                ? t("mavlinkGuidedConfirmSpeedDefault")
                : t("mavlinkGuidedConfirmSpeed", { speed: speed.value }),
    };
    if (!orbit) {
        return [speedDetail];
    }
    const radiusDetail = {
        text:
            radius.value === null
                ? t("mavlinkGuidedConfirmRadiusDefault")
                : t("mavlinkGuidedConfirmRadius", { radius: radius.value }),
    };
    return [radiusDetail, speedDetail];
}

function targetDetails(orbit: boolean): ConfirmDetail[] {
    const point = target.value;
    if (!point) {
        return [];
    }
    const distance = distanceFromCraft(point);
    return [
        {
            text: t("mavlinkGuidedTarget", {
                lat: point.lat.toFixed(COORDINATE_DECIMALS),
                lon: point.lon.toFixed(COORDINATE_DECIMALS),
            }),
        },
        {
            text:
                distance === null
                    ? t("mavlinkGuidedConfirmDistanceUnknown")
                    : t("mavlinkGuidedConfirmDistance", { distance: distance.toFixed(0) }),
            warning: distance === null,
        },
        {
            text:
                altitude.value === null
                    ? t("mavlinkGuidedConfirmAltitudeKept")
                    : t("mavlinkGuidedConfirmAltitude", { altitude: altitude.value }),
        },
        ...flownDetails(orbit),
        ...stalePositionDetail(),
    ];
}

/** The mission shown here is not known to be the one the vehicle would start. */
const missionDoubtful = computed(
    () => mission.items === null || mission.stale || mission.readFailed || mission.possiblyOutdated,
);

function startMissionDetails(): ConfirmDetail[] {
    const details: ConfirmDetail[] = [];
    if (!mavlink.armed) {
        details.push({ text: t("mavlinkGuidedStartDisarmed"), warning: true });
    } else if (control.missionActive) {
        details.push({ text: t("mavlinkGuidedStartActive"), warning: true });
    }
    if (mission.items === null) {
        details.push({ text: t("mavlinkGuidedMissionUnread"), warning: true });
    } else if (missionDoubtful.value) {
        details.push({ text: t("mavlinkGuidedMissionMayDiffer"), warning: true });
    }
    const first = mission.items?.map(drawnAt).find((position) => position !== null);
    const distance = first ? distanceFromCraft(first) : null;
    details.push({
        text:
            distance === null
                ? t("mavlinkGuidedFirstWaypointUnknown")
                : t("mavlinkGuidedFirstWaypointDistance", { distance: distance.toFixed(0) }),
    });
    return [...details, ...(distance === null ? [] : stalePositionDetail())];
}

const confirmDetails = computed<ConfirmDetail[]>(() => {
    switch (shown.value) {
        case "goTo":
            return targetDetails(false);
        case "orbit":
            return targetDetails(true);
        case "startMission":
            return startMissionDetails();
        default:
            return [];
    }
});
/** Start mission offers to read the mission first when what is shown may not be what the vehicle has. */
const offerRead = computed(
    () => shown.value === "startMission" && missionDoubtful.value && !mavlink.missionUnsupported,
);

function guidedTarget(): GuidedTarget {
    return { lat: target.value!.lat, lon: target.value!.lon, alt: altitude.value };
}

function confirm(): void {
    const action = take();
    if (action) {
        void ACTIONS[action].send();
    }
}

// Map: the craft (the GPS tab's icon, from initMap), home, and the picked target.
const markers = new SourceVector<Feature<Point>>();
const homeFeature = new Feature<Point>();
const targetFeature = new Feature<Point>();
const instance = ref(null) as Ref<LocatedMapInstance | null>;
let centredOnVehicle = false;

function setupLayers(map: LocatedMapInstance): void {
    instance.value = map;
    homeFeature.setStyle(homeStyle());
    targetFeature.setStyle(targetStyle());
    markers.addFeatures([homeFeature, targetFeature]);
    // The mission renders under the markers.
    map.map.addLayer(new LayerVector({ source: missionSource }));
    map.map.addLayer(new LayerVector({ source: markers }));
    map.map.on("click", (event: MapBrowserEvent) => {
        const [lon, lat] = toLonLat(event.coordinate);
        targetLat.value = lat;
        targetLon.value = lon;
    });
    // initMap puts the craft at the map centre; this hides it until the vehicle reports a position.
    updateVehicle();
    updateHome();
    updateMission();
}

// The vehicle's mission as last read: its positional items, numbered by item, joined by the route.
const missionSource = new SourceVector();

function updateMission(): void {
    missionSource.clear();
    const items = mission.items ?? [];
    const points = items
        .map((item, seq) => ({ at: drawnAt(item), seq }))
        .filter((point): point is { at: MapPosition; seq: number } => point.at !== null);
    if (points.length > 1) {
        const route = new Feature(new LineString(points.map(({ at }) => fromLonLat([at.lon, at.lat]))));
        route.setStyle(new Style({ stroke: new Stroke({ color: getCssVar("--map-route"), width: 3 }) }));
        missionSource.addFeature(route);
    }
    for (const { at, seq } of points) {
        const feature = new Feature(new Point(fromLonLat([at.lon, at.lat])));
        const current = seq === mission.currentSeq;
        feature.setStyle(
            new Style({
                image: new Circle({
                    radius: current ? 11 : 9,
                    fill: new Fill({ color: getCssVar(current ? "--map-waypoint-selected" : "--map-waypoint") }),
                    stroke: new Stroke({ color: getCssVar("--map-waypoint-text"), width: 2 }),
                }),
                text: new Text({
                    text: String(seq + 1),
                    fill: new Fill({ color: getCssVar("--map-waypoint-text") }),
                    font: "bold 11px sans-serif",
                }),
            }),
        );
        missionSource.addFeature(feature);
    }
}

// Home and the target share the mission's colours, so each has its own mark: numbered circles are
// mission items, the circle with an H is home, and the diamond is the target.
function homeStyle(): Style {
    return new Style({
        image: new Circle({
            radius: 9,
            fill: new Fill({ color: getCssVar("--map-waypoint") }),
            stroke: new Stroke({ color: getCssVar("--map-waypoint-text"), width: 2 }),
        }),
        text: new Text({
            text: t("mavlinkGuidedHomeMark"),
            fill: new Fill({ color: getCssVar("--map-waypoint-text") }),
            font: "bold 11px sans-serif",
        }),
    });
}

function targetStyle(): Style {
    return new Style({
        image: new RegularShape({
            points: 4,
            radius: 11,
            fill: new Fill({ color: getCssVar("--map-waypoint-selected") }),
            stroke: new Stroke({ color: getCssVar("--map-waypoint-text"), width: 2 }),
        }),
    });
}

function place(feature: Feature<Point>, point: { lat: number; lon: number } | null): void {
    feature.setGeometry(point ? new Point(fromLonLat([point.lon, point.lat])) : undefined);
}

function updateVehicle(): void {
    const map = instance.value;
    const fix = telemetry.lastFix;
    if (!map) {
        return;
    }
    // No position with a fix (the link dropped, another vehicle has yet to report one, or this one never
    // had a fix): hide the craft, and centre on the next one reported. A last known position stays drawn;
    // the text beside the map gives its age.
    if (!fix) {
        map.iconFeature.setStyle(new Style());
        centredOnVehicle = false;
        return;
    }
    const coordinate = fromLonLat([fix.lon, fix.lat]);
    map.iconGeometry.setCoordinates(coordinate);
    map.iconFeature.setStyle(map.iconStyleGPS);
    if (!centredOnVehicle) {
        centredOnVehicle = true;
        map.mapView.setCenter(coordinate);
    }
}

function updateHome(): void {
    place(homeFeature, telemetry.home);
}

const mapKeyboardId = useId();
const { mapRef, mapContainerRef, isLoading } = useLocatedMap({ zoom: 17, onReady: setupLayers });

// Another vehicle is centred on when it first reports a position. Synchronous, so a heartbeat and a first
// position in the same chunk, which the position watcher sees as one change, still recentre.
watch(
    () => mavlink.vehicleId,
    () => (centredOnVehicle = false),
    { flush: "sync" },
);
watch(() => telemetry.lastFix, updateVehicle);
watch(() => telemetry.home, updateHome);
watch(target, () => {
    place(targetFeature, target.value);
    if (target.value) {
        clearedReason.value = null;
    }
});
watch(() => [mission.items, mission.currentSeq], updateMission);
</script>

<style lang="less">
@import (reference) "@/css/located-map.less";

.mavlink-guided {
    .located-map-frame();

    .map-container,
    .map {
        min-height: 22.5rem;
    }
}
</style>
