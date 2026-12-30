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
    <!-- A labelled number field, in the size of the selects in the other tabs. -->
    <SettingRow :label="label" :help="help" :full-width="fullWidth">
        <UInputNumber
            v-model="model"
            v-bind="{ ...(coordinate ? COORDINATE_FIELD : {}), ...$attrs }"
            :aria-label="ariaLabel ?? label"
            orientation="vertical"
            size="xs"
            :class="fullWidth ? 'w-48' : 'w-40'"
        />
    </SettingRow>
</template>

<script setup lang="ts">
import SettingRow from "./SettingRow.vue";
import { COORDINATE_FORMAT } from "@/js/flight_plan_limits";

defineOptions({ inheritAttrs: false });
const model = defineModel<number | null>();
withDefaults(
    defineProps<{ label: string; help?: string; fullWidth?: boolean; ariaLabel?: string; coordinate?: boolean }>(),
    { help: "", ariaLabel: undefined },
);
// A position keeps its 7 decimals: without the format the field keeps 3, and snapping would round it.
const COORDINATE_FIELD = { step: 0.000001, stepSnapping: false, formatOptions: COORDINATE_FORMAT };
</script>
