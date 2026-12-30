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
    <UiBox type="neutral" :title="$t('mavlinkLinkTitle')" icon="i-lucide-satellite-dish" :help="$t('mavlinkLinkHelp')">
        <div class="flex flex-wrap items-center gap-x-6 gap-y-2">
            <SettingRow :label="$t('mavlinkTarget')" :help="$t('mavlinkTargetHelp')">
                <!-- The add-port button sits inside the field, so the field is as wide as the select below. -->
                <UInput
                    v-model="target"
                    :aria-label="$t('mavlinkTarget')"
                    :placeholder="defaultTarget"
                    :aria-describedby="targetNote ? targetNoteId : undefined"
                    :disabled="connected || connecting"
                    size="xs"
                    class="w-40"
                    :ui="{ trailing: 'pe-0.5' }"
                    list="mavlink-ports"
                    data-testid="mavlink-target"
                >
                    <template #trailing>
                        <UTooltip :text="$t('mavlinkAddPort')">
                            <UButton
                                size="xs"
                                variant="link"
                                icon="i-lucide-plus"
                                :disabled="connected || connecting"
                                :aria-label="$t('mavlinkAddPort')"
                                @click="requestPort"
                            />
                        </UTooltip>
                    </template>
                </UInput>
                <datalist id="mavlink-ports">
                    <option v-for="port in ports" :key="port.path" :value="port.path">{{ port.displayName }}</option>
                </datalist>
            </SettingRow>

            <SettingRow v-if="isSerialTarget" :label="$t('mavlinkBaudRate')">
                <USelect
                    v-model="baudRate"
                    :aria-label="$t('mavlinkBaudRate')"
                    :items="baudItems"
                    :disabled="connected || connecting"
                    size="xs"
                    class="min-w-40"
                />
            </SettingRow>

            <!-- No link and a lost vehicle are warnings, in the form of MavlinkWarningNote; the rest is a plain state. -->
            <output
                :class="
                    stateWarns
                        ? 'flex items-center gap-2 text-xs px-2 py-1.5 rounded bg-[var(--warning-500)]/15 text-[var(--warning-700)]'
                        : 'text-sm text-muted'
                "
                data-testid="mavlink-link-state"
            >
                <UIcon v-if="stateWarns" name="i-lucide-alert-triangle" class="size-4 shrink-0" aria-hidden="true" />
                <span>{{ $t(stateKey) }}</span>
            </output>

            <div class="flex justify-end ms-auto">
                <!-- One button, not two that replace each other: it keeps the keyboard's focus when its
                     name changes. A button that shows progress drops the focus (betaflight-app issue 5994). -->
                <UButton
                    :color="connected ? 'neutral' : 'primary'"
                    :variant="connected ? 'soft' : 'solid'"
                    :loading="connecting"
                    :disabled="!connected && !targetSupported"
                    :data-testid="connected ? 'mavlink-disconnect' : 'mavlink-connect'"
                    @click="connected ? requestDisconnect() : connect()"
                >
                    {{ connected ? $t("mavlinkDisconnect") : $t("mavlinkConnect") }}
                </UButton>
            </div>
        </div>

        <!-- Why Connect is off. It describes the field: the keyboard skips a button that is off. -->
        <p
            v-if="targetNote === 'empty'"
            :id="targetNoteId"
            class="text-sm text-muted"
            data-testid="mavlink-target-empty"
        >
            {{ $t("mavlinkTargetEmpty") }}
        </p>
        <UiBox v-else-if="targetNote === 'unsupported'" highlight>
            <p :id="targetNoteId" class="text-sm">
                {{ $t("mavlinkTcpUnsupported") }}
            </p>
        </UiBox>
        <p v-if="error" class="text-sm text-error" role="alert">{{ $t("mavlinkConnectFailed", { target: error }) }}</p>
        <UiBox v-if="connected && failsafeState === 'on'" role="note" highlight>
            <p class="text-sm">
                {{ $t("mavlinkGcsFailsafeWarning") }}
            </p>
        </UiBox>

        <!-- Not the neutral colour of the Disconnect button that asked, as the tab's other confirmations
             are: with an armed vehicle this can start its failsafe. -->
        <ConfirmDialog
            :open="confirmOpen"
            :title="$t('mavlinkDisconnectArmedTitle')"
            :confirm-label="$t('mavlinkDisconnect')"
            color="error"
            confirm-testid="mavlink-disconnect-confirm"
            @cancel="confirmOpen = false"
            @confirm="confirmDisconnect"
        >
            <p>{{ $t("mavlinkDisconnectArmedBody") }}</p>
        </ConfirmDialog>
    </UiBox>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, useId } from "vue";
import UiBox from "@/components/elements/UiBox.vue";
import SettingRow from "@/components/elements/SettingRow.vue";
import ConfirmDialog from "@/components/elements/ConfirmDialog.vue";
import { MAVLINK_BAUD_RATES, useMavlinkConnection } from "@/composables/useMavlinkConnection";
import { useMavlinkGcsFailsafe } from "@/composables/useMavlinkGcsFailsafe";
import { useMavlinkStore } from "@/stores/mavlink";

const {
    target,
    defaultTarget,
    baudRate,
    ports,
    error,
    isSerialTarget,
    targetSupported,
    connected,
    connecting,
    refreshPorts,
    requestPort,
    connect,
    disconnect,
} = useMavlinkConnection();
const { failsafeState, disconnectNeedsConfirm } = useMavlinkGcsFailsafe();

const mavlink = useMavlinkStore();

/** The link's state in words, so it is known in either view without the vehicle panel. */
const stateKey = computed(() => {
    if (connecting.value) {
        return "mavlinkConnecting";
    }
    if (mavlink.status !== "connected") {
        return "mavlinkNotConnected";
    }
    if (!mavlink.vehicle) {
        return "mavlinkNoVehicle";
    }
    return mavlink.vehicleAlive ? "mavlinkLinkVehicleConnected" : "mavlinkVehicleLost";
});

const stateWarns = computed(() => stateKey.value === "mavlinkNotConnected" || stateKey.value === "mavlinkVehicleLost");

const targetNoteId = useId();
/** Why Connect is off for what the field holds; null when it is not. */
const targetNote = computed(() => {
    if (target.value.trim() === "") {
        return connected.value || connecting.value ? null : "empty";
    }
    return targetSupported.value ? null : "unsupported";
});

const baudItems = MAVLINK_BAUD_RATES.map((rate) => ({ label: String(rate), value: rate }));
const confirmOpen = ref(false);

function requestDisconnect(): void {
    // Closing the link in flight is what the GCS-loss failsafe acts on, so ask first.
    if (disconnectNeedsConfirm.value) {
        confirmOpen.value = true;
    } else {
        void disconnect();
    }
}

function confirmDisconnect(): void {
    confirmOpen.value = false;
    void disconnect();
}

onMounted(() => {
    void refreshPorts();
});
</script>
