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
    <UiBox type="neutral" :title="$t('mavlinkControlTitle')" :help="$t('mavlinkControlHelp')">
        <template #title>
            <UBadge
                v-if="mavlink.vehicle && control.currentMode"
                variant="subtle"
                color="neutral"
                size="sm"
                data-testid="mavlink-current-mode"
            >
                {{ control.currentMode.name }}
            </UBadge>
        </template>
        <MavlinkWarningNote v-if="mavlink.noVehicleNote" data-testid="mavlink-control-no-vehicle">
            {{ $t(mavlink.noVehicleNote) }}
        </MavlinkWarningNote>
        <template v-else>
            <SettingRow :label="$t('mavlinkFlightMode')">
                <USelect
                    :model-value="control.currentMode?.customMode"
                    :items="modeItems"
                    :placeholder="control.currentMode ? undefined : $t('mavlinkModeUnknown')"
                    :disabled="!ready || modeItems.length === 0"
                    :loading="modesReading || isRunning('mavlinkFlightMode')"
                    size="xs"
                    class="min-w-40"
                    :aria-label="$t('mavlinkFlightMode')"
                    data-testid="mavlink-mode"
                    @update:model-value="selectMode(Number($event))"
                />
            </SettingRow>

            <div class="flex flex-wrap gap-2 justify-end">
                <!-- One button that is Arm or Disarm: two that replace each other would take the keyboard's
                     focus away with the one that was pressed. -->
                <UButton
                    :variant="armButton.variant"
                    :color="armButton.color"
                    :disabled="armButton.disabled"
                    :loading="isRunning(armButton.label)"
                    :data-testid="`mavlink-${armButton.action}`"
                    @click="ask(armButton.action)"
                >
                    {{ $t(armButton.label) }}
                </UButton>
                <UButton
                    variant="soft"
                    color="warning"
                    :disabled="!mavlink.armed || !mavlink.vehicleAlive"
                    :loading="isRunning('mavlinkReturnToLaunch')"
                    data-testid="mavlink-rtl"
                    @click="ask('rtl')"
                >
                    {{ $t("mavlinkReturnToLaunch") }}
                </UButton>
            </div>

            <p v-if="!mavlink.vehicleAlive" class="text-sm text-muted" data-testid="mavlink-control-silent">
                {{ $t("mavlinkVehicleSilentNote") }}
            </p>
            <p
                v-else-if="!mavlink.armed"
                :class="['text-sm', mspConnected ? 'text-[var(--warning-700)]' : 'text-muted']"
                data-testid="mavlink-arm-msp-note"
            >
                {{ $t(mspConnected ? "mavlinkArmMspConnected" : "mavlinkArmMspHelp") }}
            </p>

            <!-- Why a control is off, where its own state does not show it. -->
            <p v-if="control.modesUnavailable" class="text-sm text-muted" data-testid="mavlink-modes-unavailable">
                {{ $t("mavlinkModesUnavailable") }}
            </p>
            <p
                v-else-if="control.modesComplete && modeItems.length === 0"
                class="text-sm text-muted"
                data-testid="mavlink-no-modes"
            >
                {{ $t("mavlinkNoModes") }}
            </p>
            <p
                v-if="mavlink.vehicleAlive && !mavlink.armed"
                class="text-sm text-muted"
                data-testid="mavlink-rtl-needs-armed"
            >
                {{ $t("mavlinkReturnToLaunchNeedsArmed") }}
            </p>

            <output v-if="outcome" :class="['block text-sm', outcome.ok ? 'text-muted' : 'text-error']">
                {{ outcome.text }}
            </output>
        </template>

        <!-- In the colour of the button that asked. -->
        <ConfirmDialog
            :open="confirming !== null"
            :title="$t('mavlinkConfirmTitle', { action: confirmTitle })"
            :confirm-label="confirmTitle"
            :color="confirmColor"
            cancel-testid="mavlink-cancel"
            confirm-testid="mavlink-confirm"
            @cancel="cancel()"
            @confirm="confirm"
        >
            <p>{{ confirmBody }}</p>
        </ConfirmDialog>
    </UiBox>
</template>

<script setup lang="ts">
import MavlinkWarningNote from "./MavlinkWarningNote.vue";
import { computed } from "vue";
import { useTranslation } from "i18next-vue";
import UiBox from "@/components/elements/UiBox.vue";
import SettingRow from "@/components/elements/SettingRow.vue";
import ConfirmDialog from "@/components/elements/ConfirmDialog.vue";
import { useMavlinkCommandOutcome } from "@/composables/useMavlinkCommandOutcome";
import { useMavlinkConfirmation } from "@/composables/useMavlinkConfirmation";
import { useConnectionStore } from "@/stores/connection";
import { useMavlinkStore } from "@/stores/mavlink";
import { useMavlinkControlStore } from "@/stores/mavlinkControl";

type Action = "arm" | "disarm" | "rtl";

const { t } = useTranslation();
const mavlink = useMavlinkStore();
const control = useMavlinkControlStore();
/** An MSP connection sets the firmware's arming block, which also refuses an arm over MAVLink. */
const connection = useConnectionStore();
const mspConnected = computed(() => connection.connectionValid);

const { busy, outcome, run, isRunning } = useMavlinkCommandOutcome();
const { confirming, shown, ask, cancel, take } = useMavlinkConfirmation<Action>();
/** Nothing is sent to a vehicle that has gone silent, as in the Guided flight box. */
const ready = computed(() => mavlink.vehicleAlive && !busy.value);
const ACTION_KEYS: Record<Action, { title: string; body: string; color: "primary" | "error" | "warning" }> = {
    arm: { title: "mavlinkArm", body: "mavlinkArmConfirm", color: "primary" },
    disarm: { title: "mavlinkDisarm", body: "mavlinkDisarmConfirm", color: "error" },
    rtl: { title: "mavlinkReturnToLaunch", body: "mavlinkReturnToLaunchConfirm", color: "warning" },
};
const SEND = { arm: () => control.arm(), disarm: () => control.disarm(), rtl: () => control.returnToLaunch() };
/** Disarm is never held back by a command that is still waiting: it replaces it. */
const armButton = computed(() => {
    const action: Action = mavlink.armed ? "disarm" : "arm";
    return {
        action,
        label: ACTION_KEYS[action].title,
        color: ACTION_KEYS[action].color,
        variant: mavlink.armed ? ("solid" as const) : ("soft" as const),
        disabled: mavlink.armed ? !mavlink.vehicleAlive : !ready.value,
    };
});
/** The mode list is still being read; a list the vehicle never completes ends the wait. */
const modesReading = computed(() => !control.modesComplete && !control.modesUnavailable);

const modeItems = computed(() => control.selectableModes.map((m) => ({ label: m.name, value: m.customMode })));

// From the action last asked about, so the dialog keeps its text while it closes.
const confirmTitle = computed(() => (shown.value ? t(ACTION_KEYS[shown.value].title) : ""));
const confirmBody = computed(() => (shown.value ? t(ACTION_KEYS[shown.value].body) : ""));
const confirmColor = computed(() => (shown.value ? ACTION_KEYS[shown.value].color : "primary"));

function selectMode(customMode: number): void {
    const mode = control.modes.find((m) => m.customMode === customMode);
    if (mode && mode.customMode !== control.currentMode?.customMode) {
        void run("mavlinkFlightMode", () => control.setMode(mode));
    }
}

function confirm(): void {
    const action = take();
    if (action) {
        void run(ACTION_KEYS[action].title, SEND[action], action === "arm" ? "mavlinkArmUnsupported" : undefined);
    }
}
</script>
