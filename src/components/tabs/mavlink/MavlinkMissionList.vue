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
    <div class="flex flex-col gap-2">
        <MavlinkWarningNote v-if="mavlink.noVehicleNote" data-testid="mavlink-mission-no-vehicle">
            {{ $t(mavlink.noVehicleNote) }}
        </MavlinkWarningNote>
        <MavlinkWarningNote v-else-if="mavlink.missionUnsupported" data-testid="mavlink-mission-unsupported">
            {{ $t("mavlinkMissionUnsupported") }}
        </MavlinkWarningNote>
        <p v-else-if="mission.items === null" class="text-sm text-muted">{{ $t("mavlinkMissionNotRead") }}</p>
        <p v-else-if="mission.items.length === 0" class="text-sm text-muted">{{ $t("mavlinkMissionEmpty") }}</p>
        <template v-else>
            <!-- The item being flown or next, in words as well as in the list's bold row. It is announced
                 as it changes only while the mission is flown: after a read or an upload the vehicle
                 reports the item anew, and that is no news of the flight. -->
            <component
                :is="control.missionActive ? 'output' : 'p'"
                v-if="currentItemText"
                class="block text-sm"
                data-testid="mavlink-mission-current"
            >
                {{ currentItemText }}
            </component>
            <!-- Capped: at the full width of the Plan view a value is too far from its item to follow the row. -->
            <table
                class="text-sm w-full max-w-xl"
                :aria-label="$t('mavlinkMissionTitle')"
                data-testid="mavlink-mission-items"
            >
                <thead>
                    <tr class="text-muted">
                        <th
                            scope="col"
                            class="font-normal text-start pe-2"
                            :aria-label="$t('mavlinkMissionItemNumber')"
                        >
                            #
                        </th>
                        <th scope="col" class="font-normal text-start pe-2">{{ $t("mavlinkMissionItem") }}</th>
                        <th scope="col" class="font-normal text-end">{{ $t("mavlinkMissionValue") }}</th>
                    </tr>
                </thead>
                <tbody>
                    <tr
                        v-for="(item, seq) in mission.items"
                        :key="seq"
                        :class="{ 'font-semibold': seq === mission.currentSeq }"
                        :aria-current="seq === mission.currentSeq ? 'step' : undefined"
                    >
                        <td class="pe-2">{{ seq + 1 }}</td>
                        <td class="pe-2">{{ itemLabel(item) }}</td>
                        <td class="text-end">{{ itemValue(item) }}</td>
                    </tr>
                </tbody>
            </table>
        </template>
    </div>
</template>

<script setup lang="ts">
import MavlinkWarningNote from "./MavlinkWarningNote.vue";
import { computed } from "vue";
import { useTranslation } from "i18next-vue";
import { MAV_CMD, MAV_FRAME } from "@/js/protocols/mavlink/definitions";
import { mavlinkEnumName } from "@/js/protocols/mavlink/enumName";
import { isFlyBy, frameAltitudeReference, type MissionItem } from "@/js/protocols/mavlink/missionItems";
import { useMavlinkStore } from "@/stores/mavlink";
import { useMavlinkControlStore } from "@/stores/mavlinkControl";
import { useMavlinkMissionStore } from "@/stores/mavlinkMission";

/** The vehicle's mission as last read, shown in the Plan and the Fly view. */
const { t } = useTranslation();
const mavlink = useMavlinkStore();
const mission = useMavlinkMissionStore();
const control = useMavlinkControlStore();

const LABELS: Record<number, string> = {
    [MAV_CMD.NAV_LOITER_TIME]: "flightPlanTypeHold",
    [MAV_CMD.NAV_LOITER_TURNS]: "mavlinkMissionOrbit",
    [MAV_CMD.NAV_LOITER_UNLIM]: "flightPlanTypeHold",
    [MAV_CMD.NAV_LAND]: "flightPlanTypeLand",
    [MAV_CMD.NAV_TAKEOFF]: "flightPlanTypeTakeoff",
    [MAV_CMD.NAV_CONTINUE_AND_CHANGE_ALT]: "flightPlanTypeAltChange",
    [MAV_CMD.NAV_DELAY]: "flightPlanTypeDelay",
    [MAV_CMD.NAV_RETURN_TO_LAUNCH]: "flightPlanTypeRtl",
    [MAV_CMD.NAV_SET_YAW_SPEED]: "mavlinkMissionYawSpeed",
    [MAV_CMD.DO_CHANGE_SPEED]: "mavlinkMissionSpeed",
};

const currentItemText = computed(() => {
    const total = mission.items?.length;
    if (!total || mission.currentSeq === null || mission.currentSeq >= total) {
        return "";
    }
    return t("mavlinkMissionCurrentItem", { seq: mission.currentSeq + 1, total });
});

function itemLabel(item: MissionItem): string {
    if (item.command === MAV_CMD.NAV_WAYPOINT) {
        return t(isFlyBy(item) ? "flightPlanTypeFlyby" : "flightPlanTypeFlyover");
    }
    const key = LABELS[item.command];
    return key ? t(key) : mavlinkEnumName(MAV_CMD, item.command);
}

/** The altitude with its reference: an item's frame says whether it is AMSL or above home. */
function altitudeText(item: MissionItem): string {
    const altitude = item.z.toFixed(1);
    switch (frameAltitudeReference(item.frame)) {
        case "amsl":
            return t("mavlinkMissionAltitude", { altitude });
        case "home":
            return t("mavlinkMissionAltitudeHome", { altitude });
        default:
            return t("mavlinkMissionAltitudeFrame", { altitude, frame: mavlinkEnumName(MAV_FRAME, item.frame) });
    }
}

function itemValue(item: MissionItem): string {
    switch (item.command) {
        case MAV_CMD.DO_CHANGE_SPEED:
            // -2 returns to the default speed and -1 keeps the speed: neither is a speed to show.
            if (item.param2 === -2) {
                return t("mavlinkMissionSpeedDefault");
            }
            if (item.param2 === -1) {
                return t("mavlinkMissionSpeedKeep");
            }
            return t("mavlinkMissionSpeedValue", { speed: item.param2.toFixed(1) });
        // NAV_SET_YAW_SPEED's param2 is a vehicle speed too.
        case MAV_CMD.NAV_SET_YAW_SPEED:
            return t("mavlinkMissionSpeedValue", { speed: item.param2.toFixed(1) });
        case MAV_CMD.NAV_DELAY:
            // Stored in tenths of a second.
            return t("mavlinkMissionSeconds", { seconds: item.param1.toFixed(1) });
        // No position and no altitude.
        case MAV_CMD.NAV_RETURN_TO_LAUNCH:
            return "";
        default:
            return altitudeText(item);
    }
}
</script>
