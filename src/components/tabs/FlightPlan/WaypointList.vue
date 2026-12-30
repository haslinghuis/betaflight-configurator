<template>
    <UiBox :title="$t('flightPlanWaypointList')" type="neutral" collapsible class="waypoint-list">
        <div ref="addRef" class="flex justify-end">
            <UTooltip :text="$t('flightPlanAddWaypoint')">
                <UButton
                    icon="i-lucide-plus"
                    size="xs"
                    data-testid="waypoint-add"
                    :aria-label="$t('flightPlanAddWaypoint')"
                    @click="openAddWaypoint()"
                />
            </UTooltip>
        </div>

        <p v-if="!waypoints.length" class="text-sm text-muted" data-testid="waypoint-list-empty">
            {{ $t("flightPlanNoWaypoints") }}
        </p>
        <!-- A row is selected with its button and moved with the arrow buttons, so the keyboard and a
             screen reader can do what a click and a drag do. The button holds the number and the text:
             a click on either selects the row, with no click handler on the row itself. -->
        <!-- role="list": a list without markers is not announced as one by every screen reader. -->
        <ol v-else ref="listRef" role="list" class="waypoints" :aria-label="$t('flightPlanWaypointList')">
            <li
                v-for="(waypoint, index) in sortedWaypoints"
                :key="waypoint.uid"
                class="waypoint-item"
                :class="{
                    selected: selectedWaypointUid === waypoint.uid,
                    'drag-over': dragOverUid === waypoint.uid,
                }"
                draggable="true"
                data-testid="waypoint-item"
                :data-uid="waypoint.uid"
                @dragstart="handleDragStart($event, waypoint.uid)"
                @dragover="handleDragOver($event, waypoint.uid)"
                @dragleave="handleDragLeave($event)"
                @drop="handleDrop($event, waypoint.uid)"
                @dragend="handleDragEnd($event)"
            >
                <button
                    type="button"
                    class="waypoint-info"
                    :aria-current="selectedWaypointUid === waypoint.uid ? 'true' : undefined"
                    data-testid="waypoint-select"
                    data-action="select"
                    @click="selectWaypoint(waypoint.uid)"
                >
                    <span class="waypoint-order" aria-hidden="true">{{ waypoint.order + 1 }}</span>
                    <span class="sr-only">{{ waypoint.order + 1 }}.</span>
                    <span class="waypoint-text">
                        <span class="waypoint-coords">
                            <template v-if="!hasWaypointPosition(waypoint.type)">
                                {{ getWaypointTypeLabel(waypoint.type) }}
                            </template>
                            <template v-else>
                                {{ waypoint.latitude.toFixed(COORDINATE_DECIMALS) }}°,
                                {{ waypoint.longitude.toFixed(COORDINATE_DECIMALS) }}°
                            </template>
                        </span>
                        <span class="waypoint-details">
                            <template v-if="waypoint.type === 'alt_change'">
                                {{ $t("flightPlanTypeAltChange") }} → {{ formatAltitude(waypoint.altitude) }}
                                {{ $t("flightPlanAmsl") }}
                            </template>
                            <template v-else-if="waypoint.type === 'delay'">
                                {{ $t("flightPlanTypeDelay") }}: {{ roundMinutes(waypoint.duration) }}
                                {{ MINUTES_UNIT }}
                            </template>
                            <template v-else-if="waypoint.type === 'yaw_rate'">
                                {{ $t("flightPlanTypeYawRate") }}: {{ waypoint.speed }} °/s
                            </template>
                            <template v-else-if="waypoint.type === 'rtl'">
                                {{ $t("flightPlanRtlDetails") }}
                            </template>
                            <template v-else>
                                {{ formatAltitude(waypoint.altitude) }} {{ $t("flightPlanAmsl") }} ·
                                {{ speedText(waypoint.speed) }} ·
                                {{ getWaypointTypeLabel(waypoint.type) }}
                                <span v-if="waypoint.type === 'hold'" class="hold-details">
                                    · {{ roundMinutes(waypoint.duration) }} {{ MINUTES_UNIT }} ·
                                    {{ getPatternLabel(waypoint.pattern) }}
                                </span>
                                <!-- The time another waypoint stays at its point before the flight goes on. -->
                                <span
                                    v-else-if="waypoint.duration > 0"
                                    class="hold-details"
                                    data-testid="waypoint-dwell"
                                >
                                    ·
                                    {{
                                        $t("flightPlanDwell", {
                                            duration: roundMinutes(waypoint.duration),
                                            unit: MINUTES_UNIT,
                                        })
                                    }}
                                </span>
                            </template>
                        </span>
                    </span>
                </button>
                <div class="flex gap-1 flex-shrink-0">
                    <UTooltip v-for="action in rowActions(waypoint, index)" :key="action.name" :text="action.label">
                        <!-- On the selected row, which is the primary colour, a soft primary or error
                             button has no contrast: the buttons are solid neutral there. -->
                        <UButton
                            :icon="action.icon"
                            size="xs"
                            :variant="selectedWaypointUid === waypoint.uid ? 'solid' : 'soft'"
                            :color="selectedWaypointUid === waypoint.uid ? 'neutral' : action.color"
                            :disabled="action.disabled"
                            :aria-label="action.label"
                            :data-testid="`waypoint-${action.name}`"
                            :data-action="action.name"
                            @click.stop="action.run()"
                        />
                    </UTooltip>
                </div>
            </li>
        </ol>
        <!-- What a move, a delete or a clear did, for a screen reader: the rows themselves only change place. -->
        <output class="sr-only" aria-live="polite" data-testid="waypoint-announcement">{{ announcement }}</output>
    </UiBox>

    <!-- Delete Confirmation Dialog -->
    <ConfirmDialog
        :open="showDeleteDialog"
        :title="$t('flightPlanDeleteWaypointTitle')"
        :confirm-label="$t('delete')"
        color="error"
        @cancel="showDeleteDialog = false"
        @confirm="confirmDelete"
    >
        <p>{{ $t("flightPlanDeleteWaypointConfirm", { number: deleteNumber }) }}</p>
    </ConfirmDialog>
</template>

<script setup lang="ts">
import { nextTick, onScopeDispose, ref, watch } from "vue";
import ConfirmDialog from "@/components/elements/ConfirmDialog.vue";
import UiBox from "@/components/elements/UiBox.vue";
import { useTranslation } from "i18next-vue";
import { useFlightPlan, type Waypoint } from "@/composables/useFlightPlan";
import { roundMinutes, useFlightPlanUnits } from "@/composables/useFlightPlanUnits";
import { COORDINATE_DECIMALS, MINUTES_UNIT, WAYPOINT_PATTERN_KEYS } from "@/js/flight_plan_limits";

const {
    waypoints,
    sortedWaypoints,
    planLoads,
    selectedWaypointUid,
    selectWaypoint,
    editWaypoint,
    openAddWaypoint,
    removeWaypoint,
    reorderWaypoints,
    moveWaypoint,
    getWaypointTypeLabel,
    hasWaypointPosition,
} = useFlightPlan();
const { formatAltitude, formatSpeed } = useFlightPlanUnits();

const { t } = useTranslation();

interface RowAction {
    name: string;
    icon: string;
    label: string;
    color: "primary" | "neutral" | "error";
    disabled: boolean;
    run: () => void;
}

/** A row's buttons, each named with the waypoint's number. */
function rowActions(waypoint: Waypoint, index: number): RowAction[] {
    const number = waypoint.order + 1;
    return [
        {
            name: "up",
            icon: "i-lucide-arrow-up",
            label: t("flightPlanMoveWaypointUp", { number }),
            color: "neutral",
            disabled: index === 0,
            run: () => move(waypoint, -1),
        },
        {
            name: "down",
            icon: "i-lucide-arrow-down",
            label: t("flightPlanMoveWaypointDown", { number }),
            color: "neutral",
            disabled: index === sortedWaypoints.value.length - 1,
            run: () => move(waypoint, 1),
        },
        {
            name: "edit",
            icon: "i-lucide-pencil",
            label: t("flightPlanEditWaypointNumber", { number }),
            color: "primary",
            disabled: false,
            run: () => editWaypoint(waypoint.uid),
        },
        {
            name: "delete",
            icon: "i-lucide-trash-2",
            label: t("flightPlanDeleteWaypointNumber", { number }),
            color: "error",
            disabled: false,
            run: () => handleRemove(waypoint.uid),
        },
    ];
}

const listRef = ref<HTMLElement | null>(null);
const addRef = ref<HTMLElement | null>(null);
const announcement = ref("");
/**
 * Says what was done. The text is taken away first: a text that is the same as the last one, such as
 * for the second "Waypoint 2 deleted.", would change nothing in the page and not be read out.
 */
async function announce(text: string): Promise<void> {
    announcement.value = "";
    await nextTick();
    announcement.value = text;
}
// What was said of a plan that has since been replaced or emptied is not about this one.
watch([planLoads, () => waypoints.value.length === 0], () => {
    announcement.value = "";
});

/** A speed of 0 is no speed: the waypoint is flown at the default speed, and the list says so. */
const speedText = (speed: number) => (speed > 0 ? formatSpeed(speed) : t("flightPlanSpeedDefault"));

/** A row's control by its action, once the list is drawn again. */
const rowControl = (uid: string, action: string) =>
    [...(listRef.value?.querySelectorAll<HTMLElement>("li") ?? [])]
        .find((row) => row.dataset.uid === uid)
        ?.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);

/**
 * The plan was cleared in the app alone, with the button that is off for an empty plan: said here, and
 * the keyboard goes to the Add button, the one thing an empty list offers.
 */
async function planCleared(): Promise<void> {
    await announce(t("flightPlanCleared"));
    addRef.value?.querySelector<HTMLElement>("button")?.focus();
}
defineExpose({ planCleared });

/**
 * Moves a waypoint and keeps the keyboard on the button that moved it: the row is put elsewhere in
 * the page, which takes the focus from it. At the end of the list that button is off, and the other
 * arrow takes the focus.
 */
async function move(waypoint: Waypoint, delta: -1 | 1): Promise<void> {
    const from = waypoint.order + 1;
    if (!moveWaypoint(waypoint.uid, delta)) {
        return;
    }
    await announce(t("flightPlanWaypointMoved", { from, to: from + delta }));
    const [same, other] = delta === -1 ? (["up", "down"] as const) : (["down", "up"] as const);
    const pressed = rowControl(waypoint.uid, same);
    (pressed?.disabled ? rowControl(waypoint.uid, other) : pressed)?.focus();
}

const showDeleteDialog = ref(false);
const waypointToDelete = ref<string | null>(null);
/** Kept after the delete, for the dialog's text while it closes. */
const deleteNumber = ref(0);

// Drag and drop state
const draggedUid = ref<string | null>(null);
const dragOverUid = ref<string | null>(null);
let dragStartTimeout: ReturnType<typeof setTimeout> | null = null;

const handleRemove = (uid: string) => {
    waypointToDelete.value = uid;
    deleteNumber.value = (sortedWaypoints.value.find((wp) => wp.uid === uid)?.order ?? 0) + 1;
    showDeleteDialog.value = true;
};

/**
 * Deletes the waypoint and puts the keyboard on the row that took its place, the last row, or the
 * Add button when none is left: the button that opened the dialog is gone with its row.
 */
const confirmDelete = async () => {
    const uid = waypointToDelete.value;
    waypointToDelete.value = null;
    showDeleteDialog.value = false;
    if (!uid) {
        return;
    }
    const index = sortedWaypoints.value.findIndex((wp) => wp.uid === uid);
    if (!removeWaypoint(uid)) {
        return;
    }
    const next = sortedWaypoints.value[Math.min(index, sortedWaypoints.value.length - 1)];
    await announce(t("flightPlanWaypointDeleted", { number: deleteNumber.value }));
    // After the dialog has given the focus back to where its button was.
    setTimeout(() => {
        const target = next ? rowControl(next.uid, "select") : addRef.value?.querySelector<HTMLElement>("button");
        target?.focus();
    }, 0);
};

const getPatternLabel = (pattern: string) => {
    const key = WAYPOINT_PATTERN_KEYS[pattern];
    return key ? t(key) : pattern;
};

// Drag and drop handlers
const handleDragStart = (event: DragEvent, uid: string) => {
    draggedUid.value = uid;
    if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", uid);
    }

    // Capture element synchronously before setTimeout (event.currentTarget becomes null inside timeout)
    const el = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;

    // Add a slight delay to allow the drag to start before styling changes
    if (dragStartTimeout !== null) {
        clearTimeout(dragStartTimeout);
    }
    dragStartTimeout = setTimeout(() => {
        dragStartTimeout = null;
        if (el) {
            el.classList.add("dragging");
        }
    }, 0);
};

onScopeDispose(() => {
    if (dragStartTimeout !== null) {
        clearTimeout(dragStartTimeout);
        dragStartTimeout = null;
    }
});

const handleDragOver = (event: DragEvent, uid: string) => {
    event.preventDefault();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
    }

    if (draggedUid.value !== uid) {
        dragOverUid.value = uid;
    }
};

const handleDragLeave = (event: DragEvent) => {
    // Only clear dragOver if we're leaving the waypoint item entirely
    const item = event.currentTarget;
    if (item instanceof Node && event.relatedTarget instanceof Node && item.contains(event.relatedTarget)) {
        return;
    }
    dragOverUid.value = null;
};

const handleDrop = (event: DragEvent, targetUid: string) => {
    event.preventDefault();

    if (draggedUid.value && draggedUid.value !== targetUid) {
        reorderWaypoints(draggedUid.value, targetUid);
    }

    // Clean up
    draggedUid.value = null;
    dragOverUid.value = null;
};

const handleDragEnd = (event: DragEvent) => {
    if (event.currentTarget instanceof HTMLElement) {
        event.currentTarget.classList.remove("dragging");
    }
    draggedUid.value = null;
    dragOverUid.value = null;
};
</script>

<style lang="less">
.waypoint-list {
    .waypoint-item {
        display: flex;
        align-items: center;
        padding: 0.5rem;
        background: var(--surface-50);
        border-bottom: 1px solid var(--surface-500);
        color: var(--text);
        cursor: grab;
        transition:
            background 0.2s,
            opacity 0.2s,
            transform 0.2s;
    }

    @media (prefers-reduced-motion: reduce) {
        .waypoint-item {
            transition: none;
        }
    }

    .waypoint-item:active {
        cursor: grabbing;
    }

    .waypoint-item.dragging {
        opacity: 0.4;
    }

    .waypoint-item.drag-over {
        border-top: 3px solid var(--primary-500);
        transform: translateY(2px);
    }

    .waypoint-item:first-child {
        border-start-start-radius: 8px;
        border-start-end-radius: 8px;
    }

    .waypoint-item:last-child {
        border-end-start-radius: 8px;
        border-end-end-radius: 8px;
        border-bottom: none;
    }

    .waypoint-item:hover {
        background: var(--surface-100);
    }

    .waypoint-item.selected {
        background: var(--primary-500);
        border-inline-start: 3px solid var(--primary-700);
    }

    /* Text on the primary colour is the theme's darkest primary, light or dark: white on it is 1.7:1. */
    .waypoint-item.selected .waypoint-order {
        background: var(--primary-950);
        color: var(--primary-100);
    }

    .waypoint-item.selected .waypoint-coords,
    .waypoint-item.selected .waypoint-details {
        color: var(--primary-950);
    }

    /* The usual ring is white on a dark theme, which does not show on the primary colour. */
    .waypoint-item.selected .waypoint-info:focus-visible {
        box-shadow: 0 0 0 2px var(--primary-950);
    }

    .waypoint-order {
        width: 28px;
        height: 28px;
        border-radius: 50%;
        background: var(--primary-500);
        color: var(--primary-950);
        display: flex;
        align-items: center;
        justify-content: center;
        font-weight: bold;
        margin-inline-end: 0.75rem;
        flex-shrink: 0;
    }

    .waypoints {
        list-style: none;
        margin: 0;
        padding: 0;
    }

    .waypoint-info {
        display: flex;
        align-items: center;
        flex: 1;
        min-width: 0;
        text-align: start;
        cursor: inherit;
        border-radius: 0.25rem;
    }

    /* A ring in place of the browser's outline. */
    .waypoint-info:focus-visible {
        outline: none;
        box-shadow: 0 0 0 2px var(--ui-border-inverted);
    }

    .waypoint-text {
        flex: 1;
        min-width: 0;
    }

    .waypoint-coords,
    .waypoint-details {
        display: block;
    }

    .waypoint-coords {
        font-size: 0.85rem;
        color: var(--text);
        font-weight: 500;
    }

    .waypoint-details {
        font-size: 0.75rem;
        color: var(--surface-900);
        margin-top: 0.2rem;
    }

    .hold-details {
        font-style: italic;
    }
}
</style>
