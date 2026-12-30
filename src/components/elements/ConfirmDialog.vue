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
    <!-- A question with a way out and one action. A click outside, Escape and the first button all cancel. -->
    <Dialog :model-value="open" :title="title" :closeable="closeable" @update:model-value="$emit('cancel')">
        <slot></slot>
        <template #footer>
            <div class="flex flex-wrap gap-2 justify-end">
                <UButton variant="soft" color="neutral" :data-testid="cancelTestid" @click="$emit('cancel')">
                    {{ cancelLabel ?? $t("cancel") }}
                </UButton>
                <slot name="actions"></slot>
                <!-- Without a label there is nothing to confirm, and the one button closes. -->
                <UButton
                    v-if="confirmLabel"
                    :color="color"
                    :disabled="disabled"
                    :data-testid="confirmTestid"
                    @click="$emit('confirm')"
                >
                    {{ confirmLabel }}
                </UButton>
            </div>
        </template>
    </Dialog>
</template>

<script setup lang="ts">
import Dialog from "./Dialog.vue";

withDefaults(
    defineProps<{
        open: boolean;
        title: string;
        confirmLabel?: string;
        cancelLabel?: string;
        color?: "primary" | "error" | "warning";
        disabled?: boolean;
        closeable?: boolean;
        cancelTestid?: string;
        confirmTestid?: string;
    }>(),
    { color: "primary", closeable: true, confirmLabel: undefined, cancelLabel: undefined },
);
defineEmits<{ cancel: []; confirm: [] }>();
</script>
