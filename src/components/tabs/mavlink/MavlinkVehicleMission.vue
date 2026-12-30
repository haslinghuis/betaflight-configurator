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
    <UiBox type="neutral" :title="$t('mavlinkMissionTitle')" :help="$t('mavlinkVehicleMissionHelp')">
        <MavlinkMissionNotice read-action />
        <p
            v-if="mission.items !== null && mission.readAt !== null"
            class="text-sm text-muted"
            data-testid="mavlink-mission-read-at"
        >
            {{
                $t("mavlinkMissionAsLastRead", { time: new Date(mission.readAt).toLocaleTimeString(i18next.language) })
            }}
        </p>
        <MavlinkMissionList />
        <div v-if="canRead" class="flex justify-end">
            <UButton
                variant="soft"
                :loading="mission.reading"
                :disabled="mission.busy || !mavlink.vehicleAlive"
                data-testid="mavlink-vehicle-mission-read"
                @click="mission.download()"
            >
                {{ $t("mavlinkMissionRead") }}
            </UButton>
        </div>
    </UiBox>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useTranslation } from "i18next-vue";
import UiBox from "@/components/elements/UiBox.vue";
import MavlinkMissionList from "./MavlinkMissionList.vue";
import MavlinkMissionNotice from "./MavlinkMissionNotice.vue";
import { useMavlinkStore } from "@/stores/mavlink";
import { useMavlinkMissionStore } from "@/stores/mavlinkMission";

/** The Fly view's mission: the vehicle's own, as last read. It is tracked here and changed in Plan. */
const { i18next } = useTranslation();
const mavlink = useMavlinkStore();
const mission = useMavlinkMissionStore();

/** A mission never read has no notice to read it from. */
const canRead = computed(
    () => mavlink.vehicle !== null && !mavlink.missionUnsupported && mission.items === null && !mission.readFailed,
);
</script>
