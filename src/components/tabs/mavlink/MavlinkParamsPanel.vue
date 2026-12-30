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
    <UiBox type="neutral" :title="$t('mavlinkParamsTitle')" :help="$t('mavlinkParamsHelp')">
        <template #title>
            <UBadge v-if="params.loadedFrom" variant="subtle" size="sm" color="neutral">
                {{ params.loadedFrom === "mavlink" ? $t("mavlinkParamsViaMavlink") : $t("mavlinkParamsViaCli") }}
            </UBadge>
        </template>

        <p v-if="!params.backend" class="text-sm text-muted">{{ $t("mavlinkParamsUnavailable") }}</p>
        <UiBox v-else-if="params.loadedFrom && params.loadedFrom !== params.backend" highlight>
            <p class="text-sm">
                {{ $t("mavlinkParamsBackendChanged") }}
            </p>
        </UiBox>
        <UiBox v-if="params.loadedFrom === 'mavlink' && !params.complete" role="alert" highlight>
            <p class="text-sm">
                {{ $t("mavlinkParamsIncomplete") }}
            </p>
        </UiBox>
        <p v-if="params.loadedFrom && params.params.length === 0" class="text-sm text-muted">
            {{ $t("mavlinkParamsNone") }}
        </p>
        <p
            v-else-if="params.backend && !params.loadedFrom && !params.loading && !params.loadFailed"
            class="text-sm text-muted"
            data-testid="mavlink-params-not-read"
        >
            {{ $t("mavlinkParamsNotRead") }}
        </p>

        <div v-for="group in groups" :key="group.key" class="flex flex-col gap-1">
            <!-- Level 2: under the tab's title, which is the page's only other heading. -->
            <h2 class="text-sm font-semibold mt-2">{{ $t(group.label) }}</h2>
            <SettingRow
                v-for="param in group.params"
                :key="param.id"
                :label="label(param.id)"
                :help="param.cliName ? $t('mavlinkParamCliName', { name: param.cliName }) : ''"
            >
                <div class="flex items-center gap-2">
                    <USelect
                        v-if="param.options"
                        :model-value="shown(param)"
                        :items="param.options.map((name, value) => ({ label: name, value }))"
                        :disabled="fieldsOff"
                        size="xs"
                        class="min-w-40"
                        :aria-label="label(param.id)"
                        @update:model-value="write(param.id, Number($event))"
                    />
                    <UInputNumber
                        v-else
                        :model-value="shown(param)"
                        :min="param.min ?? undefined"
                        :max="param.max ?? undefined"
                        :disabled="fieldsOff"
                        size="xs"
                        orientation="vertical"
                        class="w-40"
                        :aria-label="label(param.id)"
                        :data-testid="`mavlink-param-${param.id}`"
                        @update:model-value="$event !== null && $event !== undefined && write(param.id, $event)"
                    />
                    <span v-if="rowErrors[param.id]" class="text-xs text-error" role="alert">
                        {{ rowErrors[param.id] }}
                    </span>
                </div>
            </SettingRow>
        </div>

        <div class="flex flex-wrap gap-2 justify-end items-center">
            <!-- How the last read or save ended; the log, which has it too, is not always on screen. -->
            <!-- Always there, so that "unsaved changes" is told as well when it appears. -->
            <output :class="['text-sm', failed ? 'text-error' : 'text-muted']">
                <span v-if="params.loadFailed" data-testid="mavlink-params-load-failed">
                    {{ $t("mavlinkParamsLoadFailed") }}
                </span>
                <span v-else-if="saveOutcome" data-testid="mavlink-params-save-outcome">{{ saveOutcome.text }}</span>
                <span v-else-if="params.unsaved" data-testid="mavlink-params-unsaved">
                    {{ $t("mavlinkParamsUnsaved") }}
                </span>
            </output>
            <UButton
                variant="soft"
                :disabled="!params.backend"
                :loading="params.loading"
                data-testid="mavlink-params-load"
                @click="params.load()"
            >
                {{ params.loadedFrom ? $t("mavlinkParamsReload") : $t("mavlinkParamsLoad") }}
            </UButton>
            <UButton
                :disabled="!params.unsaved || busy"
                :loading="saving"
                data-testid="mavlink-params-save"
                @click="save"
            >
                {{ $t("mavlinkParamsSave") }}
            </UButton>
        </div>
    </UiBox>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import { useTranslation } from "i18next-vue";
import UiBox from "@/components/elements/UiBox.vue";
import SettingRow from "@/components/elements/SettingRow.vue";
import { gui_log } from "@/js/gui_log";
import { useMavlinkParamsStore, type MavlinkParamEntry, type ParamWriteResult } from "@/stores/mavlinkParams";

const { t, i18next } = useTranslation();
const params = useMavlinkParamsStore();

const GROUPS = [
    { key: "GCS_", label: "mavlinkParamGroupGcs" },
    { key: "AP_", label: "mavlinkParamGroupAutopilot" },
    { key: "WP_", label: "mavlinkParamGroupWaypoint" },
    { key: "SR_", label: "mavlinkParamGroupStreamRate" },
];

const groups = computed(() => {
    const result = GROUPS.map((g) => ({ ...g, params: [] as MavlinkParamEntry[] }));
    const other = { key: "", label: "mavlinkParamGroupOther", params: [] as MavlinkParamEntry[] };
    for (const param of params.params) {
        (result.find((g) => param.id.startsWith(g.key)) ?? other).params.push(param);
    }
    return [...result, other].filter((g) => g.params.length > 0);
});

const pending = ref(0);
const saving = ref(false);
const busy = computed(() => pending.value > 0 || saving.value || params.loading);
/**
 * The fields stay on while a value is written: a field that is turned off loses the keyboard's focus,
 * in the middle of stepping its value. They are off while the list is read or saved, which no field starts.
 */
const fieldsOff = computed(() => saving.value || params.loading);
const rowErrors = reactive<Record<string, string>>({});
/** The value asked for and not yet answered, by setting: the field shows it, so the next step starts from it. */
const requested = reactive<Record<string, number>>({});
/** Counts the writes of each setting: only the newest one says how the row ended. */
const writeCount: Record<string, number> = {};
const shown = (param: MavlinkParamEntry) => requested[param.id] ?? param.value;

function clearRecord(record: Record<string, unknown>): void {
    for (const key of Object.keys(record)) {
        delete record[key];
    }
}

/** A setting's translated label, or its MAVLink id for one this version doesn't know. */
function label(id: string): string {
    const key = `mavlinkParam_${id}`;
    return i18next.exists(key) ? t(key) : id;
}

function failure(id: string, result: ParamWriteResult): string {
    if (result.ok) {
        return "";
    }
    if (result.reason === "timeout") {
        return t("mavlinkParamTimeout", { id });
    }
    return result.reason === "unavailable" ? t("mavlinkParamsBackendChanged") : t("mavlinkParamRejected", { id });
}

async function write(id: string, value: number): Promise<void> {
    const count = (writeCount[id] = (writeCount[id] ?? 0) + 1);
    delete rowErrors[id];
    requested[id] = value;
    saveOutcome.value = null;
    pending.value++;
    try {
        const result = await params.set(id, value);
        // An earlier write of the same setting ends after a later one has started: the row is the later one's.
        if (writeCount[id] !== count) {
            return;
        }
        if (!result.ok) {
            rowErrors[id] = failure(id, result);
        }
    } finally {
        pending.value--;
        if (writeCount[id] === count) {
            delete requested[id];
        }
    }
}

/** How the last save ended, until a setting changes or the list is replaced. */
const saveOutcome = ref<{ ok: boolean; text: string } | null>(null);
/** Counts the lists there were: a save that ends after its list was replaced says nothing about the new one. */
let listCount = 0;
// A read, and the end of a session, replace the list: what was said about the old one goes with it.
watch(
    () => params.params,
    () => {
        listCount++;
        saveOutcome.value = null;
        clearRecord(rowErrors);
        clearRecord(requested);
        clearRecord(writeCount);
    },
);
const failed = computed(() => params.loadFailed || saveOutcome.value?.ok === false);
// The log has every outcome of this box; a read that failed goes there as the save does.
watch(
    () => params.loadFailed,
    (loadFailed) => {
        if (loadFailed) {
            gui_log(t("mavlinkParamsLoadFailed"));
        }
    },
);
/** Why a save failed, as far as its result tells. */
function saveFailure(result: Extract<ParamWriteResult, { ok: false }>): string {
    if (result.reason === "timeout") {
        return t("mavlinkParamsSaveTimeout");
    }
    return result.reason === "unavailable" ? t("mavlinkParamsBackendChanged") : t("mavlinkParamsSaveFailed");
}

async function save(): Promise<void> {
    saving.value = true;
    saveOutcome.value = null;
    const list = listCount;
    try {
        const result = await params.save();
        const text = result.ok ? t("mavlinkParamsSaved") : saveFailure(result);
        // The log keeps the outcome also when another vehicle's list is shown by now.
        if (list === listCount) {
            saveOutcome.value = { ok: result.ok, text };
        }
        gui_log(text);
    } finally {
        saving.value = false;
    }
}
</script>
