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
    <!-- Above the plan it is about: a first mission loads by itself, and what it left out must be in view. -->
    <UiBox v-if="planRead.loaded" ref="boxRef" role="status" data-testid="mavlink-plan-loaded" highlight>
        <p class="text-sm">{{ $t("mavlinkPlanLoaded", { count: planRead.loaded.waypoints.length }) }}</p>
        <div class="contents text-sm"><MavlinkPlanUnreadable :entries="planRead.loaded.unreadable" /></div>
        <div class="flex justify-end">
            <UButton variant="soft" size="xs" data-testid="mavlink-plan-loaded-dismiss" @click="planRead.dismiss()">
                {{ $t("mavlinkPlanLoadedDismiss") }}
            </UButton>
        </div>
    </UiBox>
</template>

<script setup lang="ts">
import { nextTick, ref, watch, type ComponentPublicInstance } from "vue";
import UiBox from "@/components/elements/UiBox.vue";
import MavlinkPlanUnreadable from "./MavlinkPlanUnreadable.vue";
import { useMavlinkPlanReadStore } from "@/stores/mavlinkPlanRead";

const planRead = useMavlinkPlanReadStore();

// A read is asked for in the Mission box, further down the page: the notice is brought into view.
const boxRef = ref<ComponentPublicInstance | null>(null);
watch(
    () => planRead.loaded,
    async (loaded) => {
        if (loaded) {
            await nextTick();
            const element: unknown = boxRef.value?.$el;
            if (element instanceof HTMLElement) {
                element.scrollIntoView?.({ block: "nearest" });
            }
        }
    },
);
</script>
