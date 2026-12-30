<template>
    <Dialog
        v-model="showEditorDialog"
        :title="editMode ? $t('flightPlanEditWaypointTitle') : $t('flightPlanAddWaypointTitle')"
    >
        <form
            :id="formId"
            ref="formElement"
            class="editor-form flex flex-col gap-3"
            @submit.prevent="handleSave"
            @input="clearValidationError"
        >
            <SettingRow :label="$t('flightPlanType')" fullWidth>
                <!-- content z must clear the Dialog overlay/content (z-3000/3001) or the
                     teleported option list renders behind the modal and can't be clicked. -->
                <USelect
                    v-model="form.type"
                    :items="typeItems"
                    :aria-label="$t('flightPlanType')"
                    class="w-48"
                    :ui="{ content: 'z-3002' }"
                />
            </SettingRow>

            <SettingNumberRow
                v-if="showPosition"
                v-model="form.latitude"
                :label="$t('flightPlanLatitude')"
                full-width
                coordinate
                :min="-90"
                :max="90"
                required
                :aria-label="$t('flightPlanLatitudeAria')"
            />

            <SettingNumberRow
                v-if="showPosition"
                v-model="form.longitude"
                :label="$t('flightPlanLongitude')"
                full-width
                coordinate
                :min="-180"
                :max="180"
                required
                :aria-label="$t('flightPlanLongitudeAria')"
            />

            <SettingNumberRow
                v-if="showAltitude"
                v-model="form.altitude"
                :label="altitudeLabel"
                full-width
                :step="1"
                :min="minAltitude"
                :max="maxAltitude"
                required
                :aria-label="altitudeAriaLabel"
            />

            <SettingNumberRow
                v-if="showSpeed"
                v-model="form.speed"
                :label="speedLabel"
                full-width
                :step="0.1"
                :min="0"
                :max="maxSpeed"
                required
                :aria-label="speedAriaLabel"
                :aria-describedby="speedHintId"
            />
            <!-- 0 is stored as "no speed given": said here, as the list and the flight time say it. Under
                 the row, because inside it the text stands between the field and its label. -->
            <p v-if="showSpeed" :id="speedHintId" class="text-xs text-muted -mt-2" data-testid="waypoint-speed-hint">
                {{ $t("flightPlanSpeedDefaultHint") }}
            </p>

            <SettingNumberRow
                v-if="showYawRate"
                v-model="form.speed"
                :label="$t('flightPlanYawRate')"
                full-width
                :step="1"
                :min="0"
                :max="720"
                required
                :aria-label="$t('flightPlanYawRateAria')"
            />

            <!-- No snapping to the step: a duration read from a vehicle is finer than 0.1 min, and passing
                 through the field must not change it. -->
            <SettingNumberRow
                v-if="showDuration"
                v-model="form.duration"
                :label="durationLabel"
                full-width
                :step="0.1"
                :step-snapping="false"
                :format-options="DURATION_FORMAT"
                :min="0"
                :max="maxDuration"
                :aria-label="durationAriaLabel"
            />

            <SettingRow v-if="form.type === 'hold'" :label="$t('flightPlanPattern')" fullWidth>
                <USelect
                    v-model="form.pattern"
                    :items="patternItems"
                    :aria-label="$t('flightPlanPattern')"
                    class="w-48"
                    :ui="{ content: 'z-3002' }"
                />
            </SettingRow>
            <p v-if="validationError" role="alert" class="text-sm text-error" data-testid="waypoint-editor-error">
                {{ validationError }}
            </p>
        </form>

        <template #footer>
            <div class="flex flex-wrap gap-2 justify-end">
                <UButton variant="soft" color="neutral" @click="showEditorDialog = false">
                    {{ $t("cancel") }}
                </UButton>
                <!-- A submit button of the form above, so Enter in a field saves as a click here does. -->
                <UButton color="primary" type="submit" :form="formId" data-testid="waypoint-editor-save">
                    {{ editMode ? $t("update") : $t("add") }}
                </UButton>
            </div>
        </template>
    </Dialog>
</template>

<script setup lang="ts">
import { reactive, computed, watch, ref, useId, onBeforeUnmount } from "vue";
import { useTranslation } from "i18next-vue";
import Dialog from "@/components/elements/Dialog.vue";
import SettingNumberRow from "@/components/elements/SettingNumberRow.vue";
import SettingRow from "@/components/elements/SettingRow.vue";
import { useFlightPlan, type Waypoint } from "@/composables/useFlightPlan";
import {
    COORDINATE_DECIMALS,
    DEFAULT_ALTITUDE_FT,
    DEFAULT_SPEED_KTS,
    MAX_ALTITUDE_FT,
    MAX_DURATION_MIN,
    MAX_SPEED_KTS,
    MIN_ALTITUDE_FT,
    WAYPOINT_PATTERN_KEYS,
    WAYPOINT_TYPE_KEYS,
} from "@/js/flight_plan_limits";
import {
    roundMinutes,
    useFlightPlanUnits,
    altitudeToUnit,
    altitudeFromUnit,
    speedToUnit,
    speedFromUnit,
} from "@/composables/useFlightPlanUnits";

const { t } = useTranslation();
const {
    editingWaypointUid,
    editingWaypoint,
    showEditorDialog,
    addWaypoint,
    updateWaypoint,
    cancelEdit,
    defaultPatternFor,
    hasWaypointPosition,
    validationError,
    clearValidationError,
} = useFlightPlan();
const {
    unitSystem,
    altitudeUnit,
    speedUnit,
    altitudeToDisplay,
    altitudeFromDisplay,
    speedToDisplay,
    speedFromDisplay,
} = useFlightPlanUnits();

// Defaults and limits are defined in feet / knots (the stored units) and shown in the selected unit.
const DEFAULT_HOLD_MIN = 1;
const DURATION_FORMAT = { maximumFractionDigits: 2, useGrouping: false };
const roundCoordinate = (degrees: number) => Number(degrees.toFixed(COORDINATE_DECIMALS));
const maxDuration = roundMinutes(MAX_DURATION_MIN);

// Form element ref for validation
const formElement = ref<HTMLFormElement | null>(null);
const formId = useId();
const speedHintId = useId();

// Timeout ID for delayed reset to prevent race conditions on quick reopen
let closeResetTimeoutId: ReturnType<typeof setTimeout> | null = null;

// Form altitude/speed hold display-unit values (yaw_rate keeps deg/s in the speed slot).
const roundAltitude = (feet: number) => Math.round(altitudeToDisplay(feet));
const roundSpeed = (knots: number) => Number(speedToDisplay(knots).toFixed(1));

// Form state
const defaultForm = () => ({
    // Empty for a new waypoint: a position has to be given, 0°, 0° is not a default.
    latitude: null as number | null,
    longitude: null as number | null,
    altitude: roundAltitude(DEFAULT_ALTITUDE_FT),
    speed: roundSpeed(DEFAULT_SPEED_KTS),
    type: "flyover",
    duration: 0,
    pattern: defaultPatternFor("hold"),
});
const form = reactive(defaultForm());

// A hold or delay lasts its duration; the other waypoints with a position can stay a while at their
// point before the flight goes on (a fly-over or fly-by there, a land before its descent, a takeoff
// after its climb). Both are the waypoint's duration.
const lastsItsDuration = (type: string) => type === "hold" || type === "delay";
// What a type keeps in the altitude and speed slots. A type that does not use a slot stores 0 there,
// which is not a value to carry over to a type that does.
const usesAltitude = (type: string) => hasWaypointPosition(type) || type === "alt_change";
const speedSlot = (type: string): "speed" | "yawRate" | null => {
    if (type === "yaw_rate") {
        return "yawRate";
    }
    return hasWaypointPosition(type) ? "speed" : null;
};
/** The speed slot as the form shows it: a yaw rate as stored, a speed in the display unit. */
const speedSlotValue = (type: string, stored: number) => (type === "yaw_rate" ? stored : roundSpeed(stored));
const canStay = (type: string) => type === "flyover" || type === "flyby" || type === "land" || type === "takeoff";

// The waypoint being edited, as loaded. If the user leaves altitude/speed untouched we save the
// stored value as-is instead of the rounded display value, so opening and saving never drifts it.
let loadedWaypoint: Waypoint | null = null;
let convertedAltitude: { shown: number; stored: number } | null = null;
let convertedSpeed: { shown: number; stored: number } | null = null;
/**
 * The value an unchanged field stands for: what a unit change converted it from, or else what was loaded.
 * A conversion and back is not exact, so a field that still shows the same keeps its value.
 */
const kept = (
    shown: number,
    converted: { shown: number; stored: number } | null,
    loaded: number | undefined,
    round: (value: number) => number,
): number | undefined => {
    if (shown === converted?.shown) return converted.stored;
    return loaded !== undefined && shown === round(loaded) ? loaded : undefined;
};
/** A loaded yaw rate is in the speed slot, and is no speed. */
const loadedSpeed = () => (loadedWaypoint && loadedWaypoint.type !== "yaw_rate" ? loadedWaypoint.speed : undefined);
/**
 * What the number in the form's speed slot is. A type without the slot (Return to Launch) leaves it as
 * it was, so that a speed typed before passing through such a type is still there afterwards.
 */
let speedHolds: "speed" | "yawRate" = "speed";
watch(
    () => form.altitude,
    () => {
        convertedAltitude = null;
    },
    { flush: "sync" },
);
watch(
    () => form.speed,
    () => {
        convertedSpeed = null;
    },
    { flush: "sync" },
);
/** The duration a waypoint starts from when its type changes to the other kind. */
const durationOnKindChange = (type: string) => {
    if (loadedWaypoint && lastsItsDuration(loadedWaypoint.type) === lastsItsDuration(type)) {
        return roundMinutes(loadedWaypoint.duration);
    }
    return lastsItsDuration(type) ? DEFAULT_HOLD_MIN : 0;
};
watch(
    () => form.type,
    (type, previous) => {
        convertedSpeed = null;
        // A duration means something else on the other kind of waypoint: it starts from that kind's
        // default, or from the stored value when the type goes back to the kind that was loaded.
        if (lastsItsDuration(type) !== lastsItsDuration(previous)) {
            form.duration = durationOnKindChange(type);
        }
        // A waypoint made a hold starts from a hold's pattern, as a new hold does; the stored pattern
        // comes back when the type returns to the hold that was loaded.
        if (type === "hold" && previous !== "hold") {
            form.pattern = loadedWaypoint?.type === "hold" ? loadedWaypoint.pattern : defaultPatternFor("hold");
        }
        // The speed slot is a speed for one kind of type and a yaw rate cap for another: a number of the
        // one is not carried into the other. It starts from the stored value when the type goes back to
        // the kind that was loaded, else from the default: the default speed, or no cap (0).
        const slot = speedSlot(type);
        if (slot && slot !== speedHolds) {
            const fresh = slot === "speed" ? roundSpeed(DEFAULT_SPEED_KTS) : 0;
            form.speed =
                loadedWaypoint && speedSlot(loadedWaypoint.type) === slot
                    ? speedSlotValue(type, loadedWaypoint.speed)
                    : fresh;
            speedHolds = slot;
        }
        clearValidationError();
    },
    { flush: "sync" },
);

// Unit strings are fixed literals ("ft", "km/h"…); skip escaping so "km/h" isn't rendered as "km&#x2F;h".
const withUnit = (key: string, unit: string) => t(key, { unit, interpolation: { escapeValue: false } });
const altitudeLabel = computed(() => withUnit("flightPlanAltitudeWithUnit", altitudeUnit.value));
const altitudeAriaLabel = computed(() => withUnit("flightPlanAltitudeAria", altitudeUnit.value));
const speedLabel = computed(() => withUnit("flightPlanSpeedWithUnit", speedUnit.value));
const speedAriaLabel = computed(() => withUnit("flightPlanSpeedAria", speedUnit.value));
const minAltitude = computed(() => roundAltitude(MIN_ALTITUDE_FT));
const maxAltitude = computed(() => roundAltitude(MAX_ALTITUDE_FT));
const maxSpeed = computed(() => roundSpeed(MAX_SPEED_KTS));

// Check if we're in edit mode
const editMode = computed(() => editingWaypointUid.value !== null);

const selectItems = (keys: Readonly<Record<string, string | undefined>>) =>
    Object.entries(keys).map(([value, key]) => ({ label: t(key ?? value), value }));
const typeItems = computed(() => selectItems(WAYPOINT_TYPE_KEYS));
const patternItems = computed(() => selectItems(WAYPOINT_PATTERN_KEYS));

// Field visibility per waypoint type. Modifier types and RTL ignore lat/lon, and each
// modifier uses just one storage slot (alt, duration or speed-as-deg/s).
const showPosition = computed(() => hasWaypointPosition(form.type));
const showAltitude = computed(() => usesAltitude(form.type));
const showSpeed = computed(() => speedSlot(form.type) === "speed");
const showYawRate = computed(() => speedSlot(form.type) === "yawRate");
const showDuration = computed(() => lastsItsDuration(form.type) || canStay(form.type));
const durationKey = computed(() => {
    if (form.type === "delay") {
        return "flightPlanDelayDuration";
    }
    return form.type === "hold" ? "flightPlanDuration" : "flightPlanStayDuration";
});
const durationLabel = computed(() => t(durationKey.value));
// Aria labels avoid the `<span class="units">` markup that the visual labels carry.
const DURATION_ARIA_KEYS: Record<string, string> = {
    flightPlanDelayDuration: "flightPlanDelayDurationAria",
    flightPlanDuration: "flightPlanDurationAria",
    flightPlanStayDuration: "flightPlanStayDurationAria",
};
const durationAriaLabel = computed(() => t(DURATION_ARIA_KEYS[durationKey.value]));

// Fills the form from the waypoint being edited, each time the dialog opens for it.
const fillForm = (waypoint: Waypoint | null | undefined) => {
    if (waypoint) {
        // A waypoint without a position, altitude or speed stores zeros in their place. Those are not
        // shown as values: if the type is changed to one that has them, the position has to be given
        // and the altitude and speed start from their defaults, as for a new waypoint.
        const positioned = hasWaypointPosition(waypoint.type);
        form.latitude = positioned ? roundCoordinate(waypoint.latitude) : null;
        form.longitude = positioned ? roundCoordinate(waypoint.longitude) : null;
        loadedWaypoint = { ...waypoint };
        // Set first: the watcher of the type then finds the slots of this waypoint in the form.
        form.type = waypoint.type;
        convertedAltitude = null;
        convertedSpeed = null;
        form.altitude = roundAltitude(usesAltitude(waypoint.type) ? waypoint.altitude : DEFAULT_ALTITUDE_FT);
        form.speed = speedSlot(waypoint.type)
            ? speedSlotValue(waypoint.type, waypoint.speed)
            : roundSpeed(DEFAULT_SPEED_KTS);
        speedHolds = speedSlot(waypoint.type) ?? "speed";
        form.duration = roundMinutes(waypoint.duration);
        form.pattern = waypoint.pattern;
    }
};

// The editor's state outlives this component (the plan is shared by the app). When the tab goes while
// the dialog is open, such as on a disconnect, the dialog is closed with it: left open, it would come
// back with an empty form over the waypoint that was being edited.
onBeforeUnmount(() => {
    if (closeResetTimeoutId !== null) {
        clearTimeout(closeResetTimeoutId);
        closeResetTimeoutId = null;
    }
    showEditorDialog.value = false;
    cancelEdit();
});

// A unit change can come from the global options while the editor is open.
watch(
    unitSystem,
    (next, previous) => {
        if (!showEditorDialog.value || next === previous) return;
        const oldAltitude = (feet: number) => Math.round(altitudeToUnit(feet, previous));
        const oldSpeed = (knots: number) => Number(speedToUnit(knots, previous).toFixed(1));
        const altitude =
            kept(form.altitude, convertedAltitude, loadedWaypoint?.altitude, oldAltitude) ??
            altitudeFromUnit(form.altitude, previous);
        form.altitude = roundAltitude(altitude);
        convertedAltitude = { shown: form.altitude, stored: altitude };
        if (speedHolds === "speed") {
            const speed =
                kept(form.speed, convertedSpeed, loadedSpeed(), oldSpeed) ?? speedFromUnit(form.speed, previous);
            form.speed = roundSpeed(speed);
            convertedSpeed = { shown: form.speed, stored: speed };
        }
    },
    { flush: "sync" },
);

// Watch for dialog state changes
watch(
    () => showEditorDialog.value,
    (isOpen, wasOpen) => {
        if (isOpen) {
            // Dialog opened, clear any pending reset from previous close
            if (closeResetTimeoutId !== null) {
                clearTimeout(closeResetTimeoutId);
                closeResetTimeoutId = null;
            }
            // Defaults for a new waypoint; the stored values for an edit, also of the waypoint that was
            // open a moment ago and whose form may hold what was typed and cancelled.
            if (editingWaypointUid.value) {
                fillForm(editingWaypoint.value);
            } else {
                resetForm();
            }
        } else if (wasOpen) {
            // Dialog closed, clear any existing timeout before scheduling new one
            if (closeResetTimeoutId !== null) {
                clearTimeout(closeResetTimeoutId);
            }
            // Clean up state after a delay to avoid title flicker during close animation
            closeResetTimeoutId = setTimeout(() => {
                resetForm();
                if (editingWaypointUid.value) {
                    cancelEdit();
                }
                closeResetTimeoutId = null;
            }, 200);
        }
    },
);

// A duration that was not changed keeps the value it was stored with. Not after the type changed to the
// other kind of waypoint: the duration started afresh then, and a stored value that rounds to the same
// number is not what the field shows.
const durationForSave = () =>
    loadedWaypoint &&
    lastsItsDuration(loadedWaypoint.type) === lastsItsDuration(form.type) &&
    form.duration === roundMinutes(loadedWaypoint.duration)
        ? loadedWaypoint.duration
        : Math.min(MAX_DURATION_MIN, form.duration ?? 0);

// A position that was not changed keeps the value it was stored with.
const coordinateForSave = (shown: number | null, stored: number | undefined) =>
    stored !== undefined && shown === roundCoordinate(stored) ? stored : (shown ?? Number.NaN);
const positionForSave = () => ({
    latitude: coordinateForSave(form.latitude, loadedWaypoint?.latitude),
    longitude: coordinateForSave(form.longitude, loadedWaypoint?.longitude),
});

// Display-unit form values → stored feet / knots.
const altitudeForSave = () =>
    kept(form.altitude, convertedAltitude, loadedWaypoint?.altitude, roundAltitude) ??
    Math.max(MIN_ALTITUDE_FT, Math.min(MAX_ALTITUDE_FT, altitudeFromDisplay(form.altitude)));

const speedForSave = () =>
    kept(form.speed, convertedSpeed, loadedSpeed(), roundSpeed) ??
    Math.min(MAX_SPEED_KTS, speedFromDisplay(form.speed));

// Build a save payload, zeroing slots that aren't meaningful for the type so
// modifier waypoints don't leak stale form values into CLI/FC round-trips.
const buildPayload = () => {
    const base = {
        type: form.type,
        latitude: 0,
        longitude: 0,
        altitude: 0,
        speed: 0,
        duration: 0,
        pattern: defaultPatternFor(form.type),
    };
    switch (form.type) {
        case "alt_change":
            return { ...base, altitude: altitudeForSave() };
        case "delay":
            return { ...base, duration: durationForSave() };
        case "yaw_rate":
            return { ...base, speed: form.speed };
        case "rtl":
            return base;
        default:
            return {
                ...base,
                ...positionForSave(),
                altitude: altitudeForSave(),
                speed: speedForSave(),
                duration: durationForSave(),
                // Only a hold has a pattern to choose.
                pattern: form.type === "hold" ? form.pattern : base.pattern,
            };
    }
};

// Reset form to defaults
const resetForm = () => {
    loadedWaypoint = null;
    convertedAltitude = null;
    convertedSpeed = null;
    // Before the type: its watcher runs at once, and must find a speed in the speed field.
    speedHolds = "speed";
    Object.assign(form, defaultForm());
};

// Handle save
const handleSave = () => {
    // The dialog stays clickable while it closes: a second click then is not another save.
    if (!showEditorDialog.value) {
        return;
    }
    // Perform HTML5 validation before saving
    if (!formElement.value?.reportValidity()) {
        // Validation failed, browser will show validation messages
        return;
    }

    const payload = buildPayload();

    const success = editMode.value ? updateWaypoint(editingWaypointUid.value, payload) : addWaypoint(payload);

    // The form keeps its values while the dialog closes; it is reset once closed, and filled on opening.
    if (success) {
        showEditorDialog.value = false;
    }
};
</script>

<style lang="less">
.editor-form {
    /* Never wider than the dialog. */
    min-width: min(25rem, 100%);
}
</style>
