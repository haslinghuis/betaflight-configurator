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
    <!-- What a read of the vehicle's mission left out, and what no read can bring in. -->
    <ul v-if="lines.length" class="list-disc ps-5" data-testid="mavlink-plan-unreadable">
        <li v-for="line in lines" :key="line">{{ line }}</li>
    </ul>
    <p>{{ $t("mavlinkPlanReadLimits") }}</p>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useTranslation } from "i18next-vue";
import { MAV_CMD, MAV_FRAME } from "@/js/protocols/mavlink/definitions";
import { mavlinkEnumName } from "@/js/protocols/mavlink/enumName";
import type { MissionUnreadable } from "@/js/protocols/mavlink/missionItems";

const props = defineProps<{ entries: readonly MissionUnreadable[] }>();
const { t } = useTranslation();

const UNREADABLE_KEYS: Record<MissionUnreadable["kind"], string> = {
    command: "mavlinkPlanUnreadableCommand",
    frame: "mavlinkPlanUnreadableFrame",
    position: "mavlinkPlanUnreadablePosition",
    altitude: "mavlinkPlanUnreadableAltitude",
    value: "mavlinkPlanUnreadableValue",
    wingOrbit: "mavlinkPlanUnreadableWingOrbit",
    orbitSettings: "mavlinkPlanUnreadableOrbitSettings",
};

/** Says, per item, why a read of the vehicle's mission left it out; items are numbered as in the mission list. */
const lines = computed(() =>
    props.entries.map((entry) =>
        t(UNREADABLE_KEYS[entry.kind], {
            item: entry.item + 1,
            command: mavlinkEnumName(MAV_CMD, entry.command),
            frame: mavlinkEnumName(MAV_FRAME, entry.frame),
        }),
    ),
);
</script>
