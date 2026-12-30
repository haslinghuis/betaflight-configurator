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
    <UiBox type="neutral" :title="$t('mavlinkMissionTitle')" :help="$t('mavlinkMissionPlanHelp')">
        <MavlinkMissionNotice />

        <MavlinkMissionList />

        <template v-if="mavlink.vehicle">
            <div v-if="report" class="text-sm flex flex-col gap-1" data-testid="mavlink-mission-report">
                <output :class="['block', report.result === ACCEPTED ? 'text-muted' : 'text-error']">
                    {{ report.empty ? $t("mavlinkMissionNothingToSend") : resultText(report.result) }}
                </output>
                <UiBox v-if="(report.result === ACCEPTED && !report.verified) || notes.length" highlight>
                    <p v-if="report.result === ACCEPTED && !report.verified">{{ $t("mavlinkMissionUnverified") }}</p>
                    <ul v-if="notes.length" class="list-disc ps-5">
                        <li v-for="note in notes" :key="note">{{ note }}</li>
                    </ul>
                </UiBox>
            </div>
            <output
                v-if="mission.lastClear"
                :class="['block text-sm', mission.lastClear.result === ACCEPTED ? 'text-muted' : 'text-error']"
                data-testid="mavlink-mission-clear-report"
            >
                {{ clearText(mission.lastClear.result) }}
            </output>

            <p v-if="unavailableNote" class="text-sm text-muted" data-testid="mavlink-mission-unavailable">
                {{ $t(unavailableNote) }}
            </p>
            <!-- Not during an exchange over USB/MSP: both work on the same stored plan. -->
            <!-- In the order of the tab's toolbar below: clear, read, write. -->
            <div class="flex flex-wrap gap-2 justify-end">
                <UButton
                    color="error"
                    variant="soft"
                    :loading="mission.clearing"
                    :disabled="unavailable"
                    data-testid="mavlink-mission-clear"
                    @click="ask('clear')"
                >
                    {{ $t("mavlinkMissionClear") }}
                </UButton>
                <UButton
                    variant="soft"
                    :loading="mission.reading"
                    :disabled="unavailable"
                    data-testid="mavlink-mission-read"
                    @click="planRead.readIntoEditor()"
                >
                    {{ $t("mavlinkMissionRead") }}
                </UButton>
                <UButton
                    :loading="mission.uploading"
                    :disabled="unavailable || plan.length === 0"
                    data-testid="mavlink-mission-upload"
                    @click="ask('upload')"
                >
                    {{ $t("mavlinkMissionUpload", { count: plan.length }) }}
                </UButton>
            </div>
        </template>

        <!-- With nothing to confirm, the one button closes. -->
        <ConfirmDialog
            :open="confirming !== null"
            :title="confirmTitle"
            :confirm-label="control.missionActive ? undefined : confirmLabel"
            :cancel-label="control.missionActive ? $t('close') : undefined"
            :color="shown === 'clear' ? 'error' : 'primary'"
            cancel-testid="mavlink-mission-cancel"
            confirm-testid="mavlink-mission-confirm"
            @cancel="cancel()"
            @confirm="confirm"
        >
            <!-- The firmware refuses a change to the mission it flies, and accepts it while paused. -->
            <p v-if="control.missionActive" data-testid="mavlink-mission-pause-first">
                {{ $t("mavlinkMissionPauseFirst") }}
            </p>
            <template v-else>
                <p>
                    {{ shown === "upload" ? $t("mavlinkMissionUploadPlanConfirm") : $t("mavlinkMissionClearConfirm") }}
                </p>
                <div
                    v-if="shown === 'upload' && pendingLosses.length"
                    class="mt-2"
                    data-testid="mavlink-mission-losses"
                >
                    <p>{{ $t("mavlinkMissionUploadLosses") }}</p>
                    <ul class="list-disc ps-5">
                        <li v-for="loss in pendingLosses" :key="loss">{{ loss }}</li>
                    </ul>
                </div>
                <p
                    v-if="control.missionPaused"
                    class="mt-2 text-[var(--warning-700)]"
                    data-testid="mavlink-mission-paused-note"
                >
                    {{
                        shown === "upload" ? $t("mavlinkMissionUploadPausedNote") : $t("mavlinkMissionClearPausedNote")
                    }}
                </p>
            </template>
        </ConfirmDialog>

        <ConfirmDialog
            :open="planRead.question !== null"
            :title="$t('mavlinkPlanReplaceTitle')"
            :confirm-label="$t('mavlinkPlanReplace')"
            :cancel-label="$t('mavlinkPlanKeep')"
            cancel-testid="mavlink-plan-keep"
            confirm-testid="mavlink-plan-replace"
            @cancel="planRead.cancel()"
            @confirm="planRead.confirm()"
        >
            <template v-if="planRead.question">
                <p>
                    {{
                        $t("mavlinkPlanReplaceConfirm", {
                            current: plan.length,
                            count: planRead.question.waypoints.length,
                        })
                    }}
                </p>
                <div class="mt-2 space-y-2"><MavlinkPlanUnreadable :entries="planRead.question.unreadable" /></div>
            </template>
        </ConfirmDialog>
    </UiBox>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { storeToRefs } from "pinia";
import { useTranslation } from "i18next-vue";
import UiBox from "@/components/elements/UiBox.vue";
import ConfirmDialog from "@/components/elements/ConfirmDialog.vue";
import MavlinkMissionList from "./MavlinkMissionList.vue";
import MavlinkMissionNotice from "./MavlinkMissionNotice.vue";
import MavlinkPlanUnreadable from "./MavlinkPlanUnreadable.vue";
import { useMavlinkConfirmation } from "@/composables/useMavlinkConfirmation";
import { useFlightPlan } from "@/composables/useFlightPlan";
import { MAV_MISSION_RESULT } from "@/js/protocols/mavlink/definitions";
import { mavlinkEnumName } from "@/js/protocols/mavlink/enumName";
import { useMavlinkStore } from "@/stores/mavlink";
import { useMavlinkControlStore } from "@/stores/mavlinkControl";
import { useMavlinkMissionStore } from "@/stores/mavlinkMission";
import { useMavlinkPlanReadStore } from "@/stores/mavlinkPlanRead";

const { t } = useTranslation();
const mavlink = useMavlinkStore();
const mission = useMavlinkMissionStore();
const control = useMavlinkControlStore();
const planRead = useMavlinkPlanReadStore();
const { sortedWaypoints: plan } = useFlightPlan();
const { lastUpload: report } = storeToRefs(mission);

const ACCEPTED = MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED;
// A confirmation belongs to the vehicle it was asked about; another vehicle taking over withdraws it.
const { confirming, shown, ask, cancel, take } = useMavlinkConfirmation<"upload" | "clear">();

const props = defineProps<{
    /** The plan is being loaded from, saved to or cleared on the flight controller over USB/MSP. */
    mspBusy?: boolean;
}>();

/** No transfer can start: one runs, the vehicle is silent or has no mission protocol, or the plan is exchanged over MSP. */
const unavailable = computed(
    () => mission.busy || mavlink.missionUnsupported || !mavlink.vehicleAlive || props.mspBusy === true,
);
/** Why, where the buttons do not show it themselves (a running transfer shows its progress). */
const unavailableNote = computed(() => {
    if (mavlink.missionUnsupported) {
        return null;
    }
    if (!mavlink.vehicleAlive) {
        return "mavlinkVehicleSilentNote";
    }
    return props.mspBusy === true ? "mavlinkMissionMspBusy" : null;
});

// From the action last asked about, so the dialog keeps its text while it closes.
const confirmTitle = computed(() =>
    shown.value === "upload" ? t("mavlinkMissionUploadTitle") : t("mavlinkMissionClearTitle"),
);
const confirmLabel = computed(() =>
    shown.value === "upload" ? t("mavlinkMissionUpload", { count: plan.value.length }) : t("mavlinkMissionClear"),
);

function answerText(result: number | null, accepted: string, refused: string): string {
    switch (result) {
        case MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED:
            return t(accepted);
        case MAV_MISSION_RESULT.MAV_MISSION_DENIED:
            return t("mavlinkMissionDenied");
        case null:
            return t("mavlinkResultNoAnswer");
        default:
            return t(refused, { reason: mavlinkEnumName(MAV_MISSION_RESULT, result, "MAV_MISSION_") });
    }
}
const clearText = (result: number | null) => answerText(result, "mavlinkMissionCleared", "mavlinkMissionClearRefused");
// Only an upload can find the vehicle's mission store full.
const resultText = (result: number | null) =>
    result === MAV_MISSION_RESULT.MAV_MISSION_NO_SPACE
        ? t("mavlinkMissionNoSpace")
        : answerText(result, "mavlinkMissionUploaded", "mavlinkMissionRefused");

const NOTE_KEYS: Record<string, string> = {
    figure8: "mavlinkMissionLossFigure8",
    wingOrbit: "mavlinkMissionLossWingOrbit",
    orbitSettings: "mavlinkMissionLossOrbitSettings",
    stationDuration: "mavlinkMissionLossStationDuration",
    flyover: "mavlinkMissionDiffFlyover",
    yaw_rate: "mavlinkMissionLossYawRate",
    vertRate: "mavlinkMissionLossVertRate",
    yawBehaviour: "mavlinkMissionLossYawBehaviour",
    speed: "mavlinkMissionDiffSpeed",
    duration: "mavlinkMissionDiffDuration",
    missing: "mavlinkMissionDiffMissing",
    position: "mavlinkMissionDiffPosition",
    altitude: "mavlinkMissionDiffAltitude",
    extra: "mavlinkMissionDiffExtra",
};

/** What the vehicle didn't keep, one line per waypoint and kind, numbered as in the waypoint list; an item that
 * was not sent has no waypoint and carries its number in the mission list. */
const notes = computed(() => {
    const value = report.value;
    if (!value) {
        return [];
    }
    return [...value.losses, ...value.differences].map((entry) =>
        t(NOTE_KEYS[entry.kind], { waypoint: entry.waypoint + 1 }),
    );
});

/** What MAVLink cannot carry of the plan as it is now, for the upload confirmation. */
const pendingLosses = computed(() =>
    mission.planAsItems(plan.value).losses.map((loss) => t(NOTE_KEYS[loss.kind], { waypoint: loss.waypoint + 1 })),
);

function confirm(): void {
    const action = take();
    if (action === "upload") {
        void mission.uploadPlan(plan.value);
    } else if (action === "clear") {
        void mission.clear();
    }
}
</script>
