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
    <UiBox v-if="reasons.length" role="status" data-testid="mavlink-mission-notice" highlight>
        <ul :class="['text-sm', { 'list-disc ps-5': reasons.length > 1 }]">
            <li v-for="reason in reasons" :key="reason" :data-testid="`mavlink-mission-notice-${reason}`">
                {{ $t(REASON_KEYS[reason]) }}
            </li>
        </ul>
        <div v-if="readAction" class="flex justify-end">
            <UButton
                variant="soft"
                size="xs"
                :loading="mission.reading"
                :disabled="mission.busy || !mavlink.vehicleAlive"
                data-testid="mavlink-mission-notice-read"
                @click="mission.download()"
            >
                {{ $t("mavlinkMissionRead") }}
            </UButton>
        </div>
    </UiBox>
</template>

<script setup lang="ts">
import { computed } from "vue";
import UiBox from "@/components/elements/UiBox.vue";
import { useMavlinkStore } from "@/stores/mavlink";
import { useMavlinkMissionStore } from "@/stores/mavlinkMission";

/** Says when the mission listed may not be the vehicle's mission, and why. */
defineProps<{
    /** Offer the read here, where no other control does. */
    readAction?: boolean;
}>();

type Reason = "failed" | "stale" | "outdated" | "noId";

const REASON_KEYS: Record<Reason, string> = {
    failed: "mavlinkMissionReadFailed",
    stale: "mavlinkMissionStale",
    outdated: "mavlinkMissionPossiblyOutdated",
    noId: "mavlinkMissionNoId",
};

const mavlink = useMavlinkStore();
const mission = useMavlinkMissionStore();

const reasons = computed<Reason[]>(() => {
    if (!mavlink.vehicle || mavlink.missionUnsupported) {
        return [];
    }
    const found: Reason[] = [];
    if (mission.readFailed) {
        found.push("failed");
    }
    if (mission.stale) {
        found.push("stale");
    }
    if (mission.items !== null && mission.possiblyOutdated) {
        found.push("outdated");
    }
    // Without a mission id only the item count can show a change.
    if (found.length && mission.items?.length && mission.loadedMissionId === 0) {
        found.push("noId");
    }
    return found;
});
</script>
