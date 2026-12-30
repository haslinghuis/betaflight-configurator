<template>
    <BaseTab tab-name="flight_plan">
        <div :class="['content_wrapper flight-plan-content', { 'has-toolbar-text': toolbarText }]">
            <!-- Title and Documentation -->
            <div class="cf_column">
                <h1 class="tab_title" v-html="$t('tabFlightPlan')"></h1>
                <WikiButton docUrl="flight_plan" />
            </div>

            <!-- The box below has its title on its border, half above it: the margin keeps the two apart. -->
            <p class="text-sm text-muted mb-5">{{ $t("flightPlanIntro") }}</p>

            <!-- The MAVLink link is optional and serves both views. -->
            <MavlinkLinkPanel class="mb-4" />

            <SubtabNav v-model="view" :items="viewItems" />

            <!-- Each view stays mounted once opened, so its map and inputs survive a change of view. -->
            <div
                v-show="view === 'plan'"
                role="tabpanel"
                :aria-label="$t('flightPlanViewPlan')"
                class="flex flex-col gap-4"
                data-testid="flight-plan-view-plan"
            >
                <!-- Why Load from FC and Save to FC are off. -->
                <MavlinkWarningNote v-if="isConnected && !fcHasFlightPlan" data-testid="flight-plan-no-msp">
                    {{ $t("flightPlanFCUnsupported") }}
                </MavlinkWarningNote>
                <MavlinkWarningNote v-else-if="!isConnected" data-testid="flight-plan-not-connected">
                    {{ $t("flightPlanFCNotConnected") }}
                </MavlinkWarningNote>

                <UiBox v-if="storageError" role="alert" highlight data-testid="flight-plan-storage-error">
                    <p class="text-sm">{{ storageError }}</p>
                </UiBox>

                <MavlinkPlanLoadedNotice />

                <!-- Top row: Map and Waypoint List (stretch to matching heights) -->
                <div class="grid grid-cols-[1.15fr_1fr] max-[1055px]:grid-cols-1 gap-4">
                    <FlightPlanMap />
                    <WaypointList ref="waypointList" />
                </div>

                <!-- Full-width Elevation Profile -->
                <ElevationProfile />

                <MavlinkMissionPanel :msp-busy="mspBusy" />

                <!-- Bottom toolbar: the MSP transfer, which belongs to the plan. With no flight controller
                     the plan is only in this app, and Clear plan has nothing to clear when it is empty. -->
                <div class="content_toolbar toolbar_fixed_bottom">
                    <!-- How the last load, save or clear ended: here, where it was asked for. The toolbar
                         has one line of text, which the page keeps room for: while MAVLink writes the
                         plan, that line says why the buttons are off. -->
                    <output
                        v-if="fcOutcome && !mavlinkHoldsFC"
                        :class="['w-full max-w-md ms-auto text-sm text-end', fcOutcome.ok ? '' : 'text-error']"
                        data-testid="flight-plan-fc-outcome"
                    >
                        {{ fcOutcome.text }}
                    </output>
                    <p
                        v-if="mavlinkHoldsFC"
                        class="w-full max-w-md ms-auto text-sm text-end text-muted"
                        data-testid="flight-plan-mavlink-busy"
                    >
                        {{ $t("flightPlanMavlinkBusy") }}
                    </p>
                    <UButton
                        variant="soft"
                        color="error"
                        :disabled="fcBusy || (waypoints.length === 0 && !canUseFC)"
                        :loading="fcExchange === 'clear'"
                        data-testid="flight-plan-clear"
                        @click="showClearDialog = true"
                    >
                        {{ $t("flightPlanClearPlan") }}
                    </UButton>
                    <UButton
                        variant="soft"
                        :disabled="!canUseFC || fcBusy"
                        :loading="fcExchange === 'load'"
                        data-testid="flight-plan-load"
                        @click="handleLoad"
                    >
                        {{ $t("flightPlanLoadFromFC") }}
                    </UButton>
                    <!-- An empty plan is not saved: that would erase the stored one, which Clear plan asks about. -->
                    <UButton
                        :disabled="!canUseFC || fcBusy || waypoints.length === 0"
                        :loading="fcExchange === 'save'"
                        data-testid="flight-plan-save"
                        @click="handleSave"
                    >
                        {{ $t("flightPlanSaveToFC") }}
                    </UButton>
                </div>
            </div>

            <!-- Mounted on first use: the Fly map and its location lookup don't start before that. -->
            <div
                v-if="flyOpened"
                v-show="view === 'fly'"
                role="tabpanel"
                :aria-label="$t('flightPlanViewFly')"
                class="flex flex-col gap-4"
                data-testid="flight-plan-view-fly"
            >
                <MavlinkGuidedPanel />
                <div class="grid grid-cols-2 max-[1055px]:grid-cols-1 gap-4">
                    <div class="flex flex-col gap-4">
                        <MavlinkControlPanel />
                        <MavlinkVehicleMission />
                    </div>
                    <div class="flex flex-col gap-4">
                        <MavlinkTelemetryPanel />
                        <MavlinkStatusPanel />
                    </div>
                </div>
            </div>

            <MavlinkParamsPanel collapsible :default-open="false" class="mt-6" />
        </div>

        <!-- Waypoint Editor Dialog -->
        <WaypointEditor />

        <!-- Clear Confirmation Dialog -->
        <ConfirmDialog
            :open="showClearDialog"
            :title="$t('flightPlanClearTitle')"
            :confirm-label="$t('flightPlanClearPlan')"
            color="error"
            :disabled="fcBusy"
            @cancel="showClearDialog = false"
            @confirm="confirmClear"
        >
            <p>{{ $t("flightPlanConfirmClear") }}</p>
            <p v-if="canUseFC" class="mt-2" data-testid="flight-plan-clear-fc">{{ $t("flightPlanConfirmClearFC") }}</p>
        </ConfirmDialog>

        <!-- Load-from-FC Confirmation Dialog. On opening the tab it is a choice between two plans, which
             has to be made. After Load from FC it asks, as Read mission (MAVLink) does, whether to replace
             the plan. -->
        <ConfirmDialog
            :open="showLoadPromptDialog"
            :title="$t(loadAsked ? 'mavlinkPlanReplaceTitle' : 'flightPlanLoadPromptTitle')"
            :closeable="loadAsked"
            :confirm-label="$t(loadAsked ? 'mavlinkPlanReplace' : 'flightPlanLoadFromFC')"
            :cancel-label="$t(loadAsked ? 'mavlinkPlanKeep' : 'flightPlanKeepLocal')"
            :disabled="fcBusy"
            cancel-testid="flight-plan-load-keep"
            confirm-testid="flight-plan-load-confirm"
            @cancel="showLoadPromptDialog = false"
            @confirm="confirmLoadFromFC"
        >
            <p v-if="loadAsked">{{ $t("flightPlanLoadReplaceBody", { current: askedCount }) }}</p>
            <p v-else>{{ $t("flightPlanLoadPromptBody") }}</p>
        </ConfirmDialog>
    </BaseTab>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, watch } from "vue";
import { until } from "@vueuse/core";
import { useTranslation } from "i18next-vue";
import BaseTab from "./BaseTab.vue";
import WikiButton from "@/components/elements/WikiButton.vue";
import ConfirmDialog from "@/components/elements/ConfirmDialog.vue";
import UiBox from "@/components/elements/UiBox.vue";
import WaypointList from "./FlightPlan/WaypointList.vue";
import WaypointEditor from "./FlightPlan/WaypointEditor.vue";
import FlightPlanMap from "./FlightPlan/FlightPlanMap.vue";
import ElevationProfile from "./FlightPlan/ElevationProfile.vue";
import SubtabNav from "@/components/elements/SubtabNav.vue";
import MavlinkLinkPanel from "./mavlink/MavlinkLinkPanel.vue";
import MavlinkMissionPanel from "./mavlink/MavlinkMissionPanel.vue";
import MavlinkWarningNote from "./mavlink/MavlinkWarningNote.vue";
import MavlinkPlanLoadedNotice from "./mavlink/MavlinkPlanLoadedNotice.vue";
import MavlinkVehicleMission from "./mavlink/MavlinkVehicleMission.vue";
import MavlinkGuidedPanel from "./mavlink/MavlinkGuidedPanel.vue";
import MavlinkControlPanel from "./mavlink/MavlinkControlPanel.vue";
import MavlinkTelemetryPanel from "./mavlink/MavlinkTelemetryPanel.vue";
import MavlinkStatusPanel from "./mavlink/MavlinkStatusPanel.vue";
import MavlinkParamsPanel from "./mavlink/MavlinkParamsPanel.vue";
import { useMavlinkSettingsRead } from "@/composables/useMavlinkSettingsRead";
import { useMavlinkMissionAutoRead } from "@/composables/useMavlinkMissionAutoRead";
import { useMavlinkMissionStore } from "@/stores/mavlinkMission";
import { useMavlinkPlanReadStore } from "@/stores/mavlinkPlanRead";
import { useFlightPlan } from "@/composables/useFlightPlan";
import { useConnectionStore } from "@/stores/connection";
import { useDialogStore } from "@/stores/dialog";
import { useBuildOptions } from "@/composables/useBuildOptions";

const { t } = useTranslation();

type View = "plan" | "fly";
/** The tab always opens in Plan; only the user changes the view. */
const view = ref<View>("plan");
const flyOpened = ref(false);
watch(view, (next) => {
    if (next === "fly") {
        flyOpened.value = true;
    }
});
const viewItems = computed(() => [
    { label: t("flightPlanViewPlan"), value: "plan", icon: "i-lucide-route" },
    { label: t("flightPlanViewFly"), value: "fly", icon: "i-lucide-plane-takeoff" },
]);

const { settled: settingsSettled } = useMavlinkSettingsRead();
const {
    loadFromFC,
    saveToFC,
    clearOnFC,
    clearPlan,
    loadPlan,
    waypoints,
    fcOutcome,
    clearFCOutcome,
    fcExchange,
    storageError,
} = useFlightPlan();
/** An exchange with the flight controller over MSP runs, a load included: one runs at a time. */
const mspBusy = computed(() => fcExchange.value !== null);
useMavlinkMissionAutoRead({ settingsSettled, mspBusy });
const mavlinkMission = useMavlinkMissionStore();
/**
 * An upload or a clear over MAVLink writes the same stored plan as Save, Clear and Load here: the
 * firmware stores the uploaded mission as a whole when its last item arrives, and `waypoint insert`
 * commands sent around that moment would go into it. The Mission box holds back the other way round.
 */
const mavlinkWriting = computed(() => mavlinkMission.uploading || mavlinkMission.clearing);
/** No exchange over MSP can start: one runs, or MAVLink is writing the plan. */
const fcBusy = computed(() => mspBusy.value || mavlinkHoldsFC.value);

const connectionStore = useConnectionStore();
const { hasBuildOption } = useBuildOptions();
const showClearDialog = ref(false);
const waypointList = ref<InstanceType<typeof WaypointList> | null>(null);
/**
 * The load prompt was opened by Load from FC, not by the tab finding a plan on both sides. It is kept
 * after the answer: the dialog words itself by it while it closes.
 */
const loadAsked = ref(false);
/** The waypoints the plan had when Load from FC asked. */
const askedCount = ref(0);
const dialogStore = useDialogStore();
// The load prompt waits while a global dialog (the problems report after a connect) is open.
const loadPromptPending = ref(false);
const showLoadPromptDialog = computed({
    get: () => loadPromptPending.value && dialogStore.activeDialog === null,
    set: (open: boolean) => {
        loadPromptPending.value = open;
    },
});

const isConnected = computed(() => connectionStore.connectionValid);
const fcHasFlightPlan = computed(() => hasBuildOption("USE_FLIGHT_PLAN"));
const canUseFC = computed(() => isConnected.value && fcHasFlightPlan.value);
/** MAVLink writes the plan, which holds the three buttons back; without USB/MSP they are off anyway. */
const mavlinkHoldsFC = computed(() => canUseFC.value && mavlinkWriting.value);
/** The toolbar shows its line of text above the buttons. */
const toolbarText = computed(() => fcOutcome.value !== null || mavlinkHoldsFC.value);

// A vehicle's first mission goes into an empty editor once. It is considered when a read completes, and
// not before the local plan has loaded: until then the editor only looks empty.
const planRead = useMavlinkPlanReadStore();
const localPlanLoaded = ref(false);
watch(
    () => [mavlinkMission.readAt, localPlanLoaded.value] as const,
    ([readAt, loaded]) => {
        if (readAt !== null && loaded) {
            planRead.considerFirstLoad(isConnected.value);
        }
    },
);

onMounted(async () => {
    // What an earlier visit to the tab ended with is not news now.
    clearFCOutcome();
    loadPlan();
    localPlanLoaded.value = true;

    // An exchange started on an earlier visit can still run. One over MSP has just settled which plan
    // is where, so nothing is asked after it. A write over MAVLink is waited for.
    if (mspBusy.value) {
        return;
    }
    await until(mavlinkWriting).toBe(false);
    if (!canUseFC.value || mspBusy.value) {
        return;
    }
    if (waypoints.value.length === 0) {
        await loadFromFC();
    } else {
        showLoadPromptDialog.value = true;
    }
});

const handleSave = async () => {
    if (!canUseFC.value || fcBusy.value || waypoints.value.length === 0) {
        return;
    }
    await saveToFC();
};

const handleLoad = async () => {
    if (!canUseFC.value || fcBusy.value) {
        return;
    }
    // A load replaces the plan in the editor: with waypoints there, it asks first.
    if (waypoints.value.length > 0) {
        loadAsked.value = true;
        askedCount.value = waypoints.value.length;
        showLoadPromptDialog.value = true;
        return;
    }
    await loadFromFC();
};

const confirmClear = async () => {
    if (fcBusy.value) {
        return;
    }
    showClearDialog.value = false;
    if (canUseFC.value) {
        const confirmedUids = new Set(waypoints.value.map((wp) => wp.uid));
        if (!(await clearOnFC())) {
            return;
        }
        clearPlan(confirmedUids);
        return;
    }
    clearPlan();
    // The Clear button is off now, with nothing left to clear: the list takes the keyboard and says it.
    await waypointList.value?.planCleared();
};

const confirmLoadFromFC = async () => {
    if (fcBusy.value) {
        return;
    }
    showLoadPromptDialog.value = false;
    await loadFromFC();
};
</script>

<style lang="less">
/* The fixed toolbar's line of text takes a row of its own above the buttons, at every width, and on a
   narrow screen the three buttons wrap to a second row. The page keeps room for the rows there are,
   so that its last box is not under them. */
.flight-plan-content.content_wrapper.has-toolbar-text {
    padding-bottom: 6.5rem;
}
@media all and (max-width: 575px) {
    .flight-plan-content.content_wrapper {
        padding-bottom: 6.5rem;
    }
    .flight-plan-content.content_wrapper.has-toolbar-text {
        padding-bottom: 9rem;
    }
}
</style>
