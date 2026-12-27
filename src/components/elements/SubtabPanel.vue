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
    <div :id="panels.panelId(value)" role="tabpanel" :aria-labelledby="panels.controlId(value)">
        <slot />
    </div>
</template>

<script setup lang="ts">
import { watch } from "vue";
import type { SubtabPanels } from "@/composables/useSubtabPanels";

/**
 * The panel of one SubtabNav item. Hide it with v-show, not v-if, so that the control of a tab
 * that is not selected also has a panel to point to.
 */
const props = defineProps<{
    /** The object that the SubtabNav gets. */
    panels: SubtabPanels;
    /** The `value` of the item that shows this panel. */
    value: string;
}>();

// The id changes when the panel gets another nav or another value: then register again.
watch(
    () => props.panels.panelId(props.value),
    (_id, _previous, onCleanup) => onCleanup(props.panels.register(props.value)),
    { immediate: true },
);
</script>
