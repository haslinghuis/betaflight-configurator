/*
 * This file is part of Betaflight.
 *
 * Betaflight is free software. You can redistribute this software
 * and/or modify this software under the terms of the GNU General
 * Public License as published by the Free Software Foundation,
 * either version 3 of the License, or (at your option) any later
 * version.
 *
 * Betaflight is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 *
 * See the GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public
 * License along with this software.
 *
 * If not, see <http://www.gnu.org/licenses/>.
 */

import { reactive, computed } from "vue";
import { get as getConfig, set as setConfig } from "../js/ConfigStorage";
import { gui_log } from "../js/gui_log";
import { i18n } from "../js/localization";
import MSP from "../js/msp";
import MSPCodes from "../js/msp/MSPCodes";
import { readArmed } from "../js/msp/armedState";
import { isMspCancelled } from "../js/msp/mspErrors";
import { exitAndReconnect, findCliError, isConnectionClosedError, send } from "./useMspCliSession";
import {
    FEET_TO_CM,
    KNOTS_TO_CMS,
    MINUTES_TO_DECISECONDS,
    COORDINATE_DECIMALS,
    DEFAULT_ALTITUDE_FT,
    DEFAULT_SPEED_KTS,
    MIN_ALTITUDE_FT,
    UINT16_MAX,
    isModifierWaypointType,
    WAYPOINT_PATTERN_KEYS,
    WAYPOINT_TYPE_KEYS,
} from "../js/flight_plan_limits";
import { useFlightPlanUnits } from "./useFlightPlanUnits";
import { useSaving, withSaveFailureMessage, type SaveFailureTagged } from "./useSaving";
import { useMavlinkMissionStore } from "../stores/mavlinkMission";

const { altitudeUnit, altitudeToDisplay } = useFlightPlanUnits();
const STORAGE_KEY = "flightPlans";
const DEFAULT_TYPE = "flyover";

// The firmware's CLI names a type and a pattern as the app does, in capitals: maps to it and back.
const cliNames = (names: object): [Record<string, string | undefined>, Record<string, string | undefined>] => [
    Object.fromEntries(Object.keys(names).map((name) => [name, name.toUpperCase()])),
    Object.fromEntries(Object.keys(names).map((name) => [name.toUpperCase(), name])),
];
const [TYPE_TO_CLI, CLI_TO_TYPE] = cliNames(WAYPOINT_TYPE_KEYS);
const [PATTERN_TO_CLI, CLI_TO_PATTERN] = cliNames(WAYPOINT_PATTERN_KEYS);

export const defaultPatternFor = (type: string | undefined): string => (type === "hold" ? "orbit" : "none");

// RTL flies home, so it has no position of its own either.
export const hasWaypointPosition = (type: string | undefined) => !isModifierWaypointType(type) && type !== "rtl";

const VALID_YAW_BEHAVIOURS = new Set(["DEFAULT", "FACE_TARGET", "FACE_NEXT", "HOLD"]);

export interface Waypoint {
    uid: string;
    latitude: number;
    longitude: number;
    /** feet AMSL */
    altitude: number;
    /** knots; degrees/sec for yaw_rate */
    speed: number;
    type: string;
    /** minutes */
    duration: number;
    pattern: string;
    /** firmware vertical rate in cm/s (0-65535), preserved across FC round-trips */
    vertRate?: number;
    /** firmware yaw behaviour, preserved across FC round-trips */
    yawBehaviour?: string;
    order: number;
}

/** What the editor and the map hand to addWaypoint / updateWaypoint; missing slots get defaults. */
export type WaypointInput = Partial<Omit<Waypoint, "uid" | "order">>;

interface StoredFlightPlans {
    currentPlan?: {
        name: string;
        waypoints: Waypoint[];
        createdAt: string;
        updatedAt: string;
    };
}

// Shared state - singleton pattern ensures all components share the same state
const state = reactive({
    waypoints: [] as Waypoint[],
    selectedWaypointUid: null as string | null,
    editingWaypointUid: null as string | null,
    showEditorDialog: false,
    /** Counts the times the whole plan was replaced by one from the FC or a vehicle. */
    planLoads: 0,
    /** Why the last waypoint handed to addWaypoint or updateWaypoint was refused; null when it was not. */
    validationError: null as string | null,
    /**
     * How the last load, save or clear on the flight controller ended, as logged; null before one and
     * while one runs. It stays over an edit of the plan: it says what the flight controller stores.
     */
    fcOutcome: null as { ok: boolean; text: string } | null,
    /**
     * The exchange over USB/MSP that runs now. Kept here and not in the tab: its CLI commands stay queued
     * when the tab is left, and the tab opened again must not send a second exchange in between.
     */
    fcExchange: null as FcExchange | null,
    /** Why the plan in the editor is not in the app's own storage (a read or write there failed), or null. */
    storageError: null as string | null,
});

/** The app's storage failed: said in the log, and kept for the tab. */
function reportStorage(key: "flightPlanLoadError" | "flightPlanSaveError", error: unknown): void {
    console.error("Flight plan storage:", error);
    state.storageError = i18n.getMessage(key);
    gui_log(state.storageError);
}

export type FcExchange = "load" | "save" | "clear";

// Reports a failed exchange in the log and swallows a wait that a tab change cancelled, as for every save.
const { runSave } = useSaving();

/**
 * Runs one exchange with the flight controller; a second one is refused while it runs.
 * @returns true when it ran to the end, false when it failed, was cancelled or was refused
 */
async function runExchange(kind: FcExchange, run: () => Promise<void | boolean>): Promise<boolean> {
    if (state.fcExchange !== null) {
        return false;
    }
    state.fcExchange = kind;
    try {
        // An exchange that reports its own failure, as a read does, returns false and throws nothing.
        let ended = true;
        const ran = await runSave(async () => {
            try {
                ended = (await run()) !== false;
            } finally {
                if (kind !== "load") {
                    // The mission read over MAVLink may no longer be the stored plan, also when the
                    // write failed part-way. Marked before the exchange is over, which the automatic
                    // read waits for: a read that starts after it answers for the plan as written.
                    useMavlinkMissionStore().markPossiblyOutdated();
                }
            }
        });
        return ran && ended;
    } finally {
        state.fcExchange = null;
    }
}

/**
 * The waypoint being edited is gone, or the whole plan was replaced: the editor closes with it. Left
 * open, it would turn into "Add waypoint" with the old values and append them to the new plan.
 */
function stopEditing(): void {
    state.editingWaypointUid = null;
    state.showEditorDialog = false;
}

/** Says how an exchange with the flight controller ended: in the log, and in the tab. */
function reportFC(ok: boolean, text: string): void {
    state.fcOutcome = { ok, text };
    gui_log(text);
}

/** Refuses a waypoint: the reason goes to the log, and to the editor, which shows it by its fields. */
function refuse(message: string): false {
    state.validationError = message;
    gui_log(message);
    return false;
}

/** The lowest altitude in the unit the user works in. */
function altitudeTooLowMessage(): string {
    return i18n.getMessage("flightPlanAltitudeTooLow", {
        limit: Math.round(altitudeToDisplay(MIN_ALTITUDE_FT)),
        unit: altitudeUnit.value,
    });
}

// Shared computed properties
const sortedWaypoints = computed(() => {
    return [...state.waypoints].sort((a, b) => a.order - b.order);
});

// Positional waypoints only — used by map and elevation profile, which both
// rely on lat/lon and would otherwise plot modifier waypoints at (0,0).
const positionalWaypoints = computed(() => {
    return sortedWaypoints.value.filter((wp) => hasWaypointPosition(wp.type));
});

const editingWaypoint = computed(() => {
    return state.waypoints.find((wp) => wp.uid === state.editingWaypointUid);
});

// The one slot each modifier type needs, and the message when it is missing or negative.
const MODIFIER_SLOTS: Partial<
    Record<string, { slot: "altitude" | "duration" | "speed"; min: number; message: () => string }>
> = {
    alt_change: { slot: "altitude", min: MIN_ALTITUDE_FT, message: altitudeTooLowMessage },
    delay: { slot: "duration", min: 0, message: () => i18n.getMessage("flightPlanInvalidDuration") },
    yaw_rate: { slot: "speed", min: 0, message: () => i18n.getMessage("flightPlanInvalidYawRate") },
};

function validateModifierWaypoint(waypointData: WaypointInput): boolean {
    const rule = waypointData.type === undefined ? undefined : MODIFIER_SLOTS[waypointData.type];
    if (!rule) {
        return true;
    }
    const value = waypointData[rule.slot];
    if (value === undefined || !Number.isFinite(value) || value < rule.min) {
        return refuse(rule.message());
    }
    return true;
}

// An absent slot falls back to a default in addWaypoint; a present one must be a finite number in range.
function isInvalidSlot(value: number | undefined, min: number, max = Infinity): boolean {
    return value !== undefined && (!Number.isFinite(value) || value < min || value > max);
}

function validatePositionalWaypoint(waypointData: WaypointInput): boolean {
    const { latitude, longitude, altitude } = waypointData;
    if (isInvalidSlot(latitude, -90, 90)) {
        return refuse(i18n.getMessage("flightPlanInvalidLatitude"));
    }
    if (isInvalidSlot(longitude, -180, 180)) {
        return refuse(i18n.getMessage("flightPlanInvalidLongitude"));
    }
    if (isInvalidSlot(altitude, MIN_ALTITUDE_FT)) {
        return refuse(altitudeTooLowMessage());
    }
    return true;
}

export function useFlightPlan() {
    // Validate waypoint data
    const validateWaypoint = (waypointData: WaypointInput) => {
        state.validationError = null;
        // Modifier types and RTL carry no horizontal position — skip coord checks but
        // still validate the slot that's meaningful for each modifier type.
        if (!hasWaypointPosition(waypointData.type)) {
            return validateModifierWaypoint(waypointData);
        }
        return validatePositionalWaypoint(waypointData);
    };

    // Load flight plan from localStorage
    const loadPlan = () => {
        try {
            const stored = getConfig<StoredFlightPlans | undefined>(STORAGE_KEY);
            const storedWaypoints = stored?.flightPlans?.currentPlan?.waypoints;
            if (storedWaypoints !== undefined && !Array.isArray(storedWaypoints)) {
                throw new TypeError("The stored plan's waypoints are not a list");
            }
            if (storedWaypoints) {
                // Earlier versions of the app offered "circle" beside "orbit"; the firmware has one orbit.
                state.waypoints = storedWaypoints.map((wp) =>
                    wp.pattern === "circle" ? { ...wp, pattern: "orbit" } : wp,
                );
            } else {
                state.waypoints = [];
            }
            state.storageError = null;
        } catch (error) {
            reportStorage("flightPlanLoadError", error);
            state.waypoints = [];
        }
    };

    // Save flight plan to localStorage
    const savePlan = () => {
        try {
            // Read existing plan to preserve createdAt timestamp
            const existing = getConfig<StoredFlightPlans | undefined>(STORAGE_KEY);
            const existingCreatedAt = existing?.flightPlans?.currentPlan?.createdAt;

            const planData = {
                [STORAGE_KEY]: {
                    currentPlan: {
                        name: "Default Plan",
                        waypoints: state.waypoints,
                        createdAt: existingCreatedAt ?? new Date().toISOString(),
                        updatedAt: new Date().toISOString(),
                    },
                },
            };
            // A write the storage refuses (it is full, say) is not seen here: setConfig only puts it in
            // the console (betaflight-app issue 5994).
            setConfig(planData);
            state.storageError = null;
        } catch (error) {
            reportStorage("flightPlanSaveError", error);
        }
    };

    // Add waypoint
    const addWaypoint = (waypointData: WaypointInput) => {
        // Validate coordinates and altitude
        if (!validateWaypoint(waypointData)) {
            return false;
        }

        const type = waypointData.type ?? DEFAULT_TYPE;
        const waypoint: Waypoint = {
            uid: crypto.randomUUID(),
            latitude: waypointData.latitude ?? 0,
            longitude: waypointData.longitude ?? 0,
            altitude: waypointData.altitude ?? DEFAULT_ALTITUDE_FT,
            speed: waypointData.speed ?? DEFAULT_SPEED_KTS,
            type,
            duration: waypointData.duration ?? 0,
            pattern: waypointData.pattern ?? defaultPatternFor(type),
            ...(waypointData.vertRate !== undefined ? { vertRate: waypointData.vertRate } : {}),
            ...(waypointData.yawBehaviour !== undefined ? { yawBehaviour: waypointData.yawBehaviour } : {}),
            order: state.waypoints.length,
        };

        state.waypoints.push(waypoint);
        savePlan();
        return true;
    };

    // Add waypoint at map location (for click handler)
    const addWaypointAtLocation = (latitude: number, longitude: number) => {
        return addWaypoint({
            latitude,
            longitude,
            altitude: DEFAULT_ALTITUDE_FT,
            type: DEFAULT_TYPE,
        });
    };

    // Update waypoint
    const updateWaypoint = (uid: string | null, updates: WaypointInput) => {
        const waypoint = state.waypoints.find((wp) => wp.uid === uid);
        if (!waypoint) {
            console.error("Waypoint not found:", uid);
            return false;
        }

        // Validate against the merged state so modifier-specific guards see
        // their relevant slot (altitude/duration/speed), not just lat/lon/alt.
        if (!validateWaypoint({ ...waypoint, ...updates })) {
            return false;
        }

        // The firmware's default rate is different for Land, so a rate does not carry over to or from it.
        const nextType = updates.type ?? waypoint.type;
        if ((nextType === "land") !== (waypoint.type === "land")) {
            delete waypoint.vertRate;
        }

        Object.assign(waypoint, updates);
        savePlan();
        return true;
    };

    // Remove waypoint
    const removeWaypoint = (uid: string) => {
        const index = state.waypoints.findIndex((wp) => wp.uid === uid);
        if (index === -1) {
            console.error("Waypoint not found:", uid);
            return false;
        }

        state.waypoints.splice(index, 1);

        // Reorder remaining waypoints
        state.waypoints.forEach((wp, idx) => {
            wp.order = idx;
        });

        // Clear selection if removed waypoint was selected
        if (state.selectedWaypointUid === uid) {
            state.selectedWaypointUid = null;
        }
        if (state.editingWaypointUid === uid) {
            stopEditing();
        }

        savePlan();
        return true;
    };

    // Puts a waypoint at a position in the plan; the ones in between move one place towards where it was.
    const moveWaypointTo = (uid: string, toIndex: number) => {
        const ordered = [...sortedWaypoints.value];
        const from = ordered.findIndex((wp) => wp.uid === uid);
        if (from === -1 || toIndex < 0 || toIndex >= ordered.length || toIndex === from) {
            return false;
        }
        const [moved] = ordered.splice(from, 1);
        ordered.splice(toIndex, 0, moved);
        ordered.forEach((wp, idx) => {
            wp.order = idx;
        });
        state.waypoints = ordered;
        savePlan();
        return true;
    };

    // Reorder waypoints (for drag-and-drop): the dragged waypoint takes the place of the one it is dropped on.
    const reorderWaypoints = (fromUid: string, toUid: string) =>
        moveWaypointTo(
            fromUid,
            sortedWaypoints.value.findIndex((wp) => wp.uid === toUid),
        );

    // Move a waypoint one place up (-1) or down (1) in the plan: the list's way to reorder without dragging.
    const moveWaypoint = (uid: string, delta: -1 | 1) =>
        moveWaypointTo(uid, sortedWaypoints.value.findIndex((wp) => wp.uid === uid) + delta);

    // Clear all waypoints, or only the confirmed subset when provided
    const clearPlan = (uidsToClear?: ReadonlySet<string>) => {
        if (uidsToClear) {
            state.waypoints = state.waypoints.filter((wp) => !uidsToClear.has(wp.uid));
            state.waypoints.forEach((wp, idx) => {
                wp.order = idx;
            });
            if (state.selectedWaypointUid && uidsToClear.has(state.selectedWaypointUid)) {
                state.selectedWaypointUid = null;
            }
            if (state.editingWaypointUid && uidsToClear.has(state.editingWaypointUid)) {
                stopEditing();
            }
        } else {
            state.waypoints = [];
            state.selectedWaypointUid = null;
            stopEditing();
        }
        savePlan();
        gui_log(i18n.getMessage("flightPlanCleared"));
    };

    // Replace the whole plan with waypoints from another source (a mission read over MAVLink), which left
    // out what the editor cannot hold; the selection goes and the plan is saved locally, as loadFromFC does.
    const replacePlan = (waypointData: readonly Omit<Waypoint, "uid" | "order">[]) => {
        state.waypoints = waypointData.map((data, order) => ({ ...data, uid: crypto.randomUUID(), order }));
        state.selectedWaypointUid = null;
        stopEditing();
        state.planLoads++;
        savePlan();
    };

    // Select waypoint (for UI highlighting)
    const selectWaypoint = (uid: string | null) => {
        state.selectedWaypointUid = uid;
    };

    // Start editing waypoint
    const editWaypoint = (uid: string) => {
        state.validationError = null;
        state.editingWaypointUid = uid;
        state.showEditorDialog = true;
    };

    // Open editor in add mode
    const openAddWaypoint = () => {
        state.validationError = null;
        state.editingWaypointUid = null;
        state.showEditorDialog = true;
    };

    // Cancel editing
    const cancelEdit = () => {
        state.editingWaypointUid = null;
    };

    // Send a CLI command with a finite timeout. Reject an empty reply or a command that the FC refused.
    const sendCliCommand = async (cmd: string) => {
        const lines = await send(cmd);
        if (lines.length === 0) {
            throw new Error(`Empty response for: ${cmd}`);
        }
        const cliError = findCliError(lines);
        if (cliError) {
            throw new Error(`CLI error for "${cmd}": ${cliError}`);
        }
        return lines;
    };

    // Parse a "waypoint insert ..." CLI line into a waypoint object
    const parseWaypointLine = (line: string): Waypoint | null => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("waypoint insert ")) {
            return null;
        }

        const parts = trimmed.split(/\s+/);
        // Expected: waypoint insert <idx> <lat> <lon> <alt> <spd> <type> <dur> <pat> [<vrate> <yaw>]
        if (parts.length < 10) {
            return null;
        }

        const altCm = Number.parseInt(parts[5], 10);
        const speedRaw = Number.parseInt(parts[6], 10);
        const durationDs = Number.parseInt(parts[8], 10);
        const typeName = parts[7].toUpperCase();
        const patternName = parts[9].toUpperCase();
        const type = CLI_TO_TYPE[typeName] ?? DEFAULT_TYPE;

        const waypoint: Waypoint = {
            uid: crypto.randomUUID(),
            latitude: Number.parseFloat(parts[3]),
            longitude: Number.parseFloat(parts[4]),
            // The values keep the firmware's resolution, so that a plan loaded and saved again is the same
            // plan; the list and the editor round what they show.
            altitude: altCm / FEET_TO_CM,
            // YAW_RATE stores degrees/sec in the speed slot, not cm/s.
            speed: type === "yaw_rate" ? speedRaw : speedRaw / KNOTS_TO_CMS,
            type,
            duration: durationDs / MINUTES_TO_DECISECONDS,
            pattern: CLI_TO_PATTERN[patternName] ?? defaultPatternFor(type),
            order: Number.parseInt(parts[2], 10),
        };

        if (parts.length >= 12) {
            const vertRate = /^\d+$/.test(parts[10]) ? Number(parts[10]) : Number.NaN;
            const yawBehaviour = parts[11].toUpperCase();
            if (
                Number.isInteger(vertRate) &&
                vertRate >= 0 &&
                vertRate <= UINT16_MAX &&
                VALID_YAW_BEHAVIOURS.has(yawBehaviour)
            ) {
                waypoint.vertRate = vertRate;
                waypoint.yawBehaviour = yawBehaviour;
            }
        }

        return waypoint;
    };

    // Convert a waypoint to a CLI insert command string
    const waypointToCliCommand = (wp: Waypoint, index: number) => {
        const lat = wp.latitude.toFixed(COORDINATE_DECIMALS);
        const lon = wp.longitude.toFixed(COORDINATE_DECIMALS);
        const altCm = Math.round(wp.altitude * FEET_TO_CM);
        // The firmware stores both as uint16_t, as it does the duration.
        const stored = (value: number) => Math.min(UINT16_MAX, Math.max(0, Math.round(value)));
        const speedRaw = stored(wp.type === "yaw_rate" ? wp.speed : wp.speed * KNOTS_TO_CMS);
        const typeCli = TYPE_TO_CLI[wp.type] ?? "FLYOVER";
        const durationDs = stored(wp.duration * MINUTES_TO_DECISECONDS);
        const patternCli = PATTERN_TO_CLI[wp.pattern] ?? PATTERN_TO_CLI[defaultPatternFor(wp.type)] ?? "NONE";

        const base = `waypoint insert ${index} ${lat} ${lon} ${altCm} ${speedRaw} ${typeCli} ${durationDs} ${patternCli}`;
        const vertRate = wp.vertRate !== undefined && Number.isFinite(wp.vertRate) ? stored(wp.vertRate) : 0;
        const yawUpper = wp.yawBehaviour?.toUpperCase();
        const yawCli = yawUpper && VALID_YAW_BEHAVIOURS.has(yawUpper) ? yawUpper : "DEFAULT";
        // Omit the trailing pair when it matches firmware defaults so older firmware (2026.6.x) accepts the command.
        if (vertRate !== 0 || yawCli !== "DEFAULT") {
            return `${base} ${vertRate} ${yawCli}`;
        }
        return base;
    };

    // Load waypoints from flight controller via CLI
    const readFromFC = async () => {
        state.fcOutcome = null;
        try {
            const response = await sendCliCommand("waypoint list");

            const waypoints: Waypoint[] = [];
            for (const line of response) {
                const wp = parseWaypointLine(line);
                if (wp) {
                    wp.order = waypoints.length;
                    waypoints.push(wp);
                }
            }

            state.waypoints = waypoints;
            state.selectedWaypointUid = null;
            stopEditing();
            state.planLoads++;

            reportFC(true, i18n.getMessage(waypoints.length > 0 ? "flightPlanLoadedFromFC" : "flightPlanFCEmpty"));

            // Cache to localStorage
            savePlan();
        } catch (error) {
            console.error("Failed to load flight plan from FC:", error);
            reportFC(false, i18n.getMessage("flightPlanFCLoadError"));
            // Fall back to localStorage
            loadPlan();
            return false;
        }
        return true;
    };

    // An armed FC ignores CLI commands, so send none unless the FC reports that it is disarmed.
    const assertDisarmed = async () => {
        let armed: boolean;
        try {
            armed = await readArmed();
        } catch (error) {
            throw withSaveFailureMessage(error, i18n.getMessage("flightPlanFCStateUnknown"));
        }
        if (armed) {
            throw withSaveFailureMessage(new Error("The FC is armed"), i18n.getMessage("flightPlanFCArmed"));
        }
    };

    // Writes the FC RAM to the EEPROM. The FC does not reboot. A refused write resolves too.
    const writeEeprom = async () => {
        const response = await MSP.promise(MSPCodes.MSP_EEPROM_WRITE);
        if (!response || response.unsupported === 1) {
            throw new Error("The FC refused to write the EEPROM");
        }
    };

    /** What a write says when it fails: a save and a clear each name what was asked for. */
    interface WriteFailureTexts {
        /** The link closed, or the wait was cancelled: whether the write arrived is not known. */
        failed: string;
        /** A command was refused and the flight controller restarted with its stored plan. */
        reverted: string;
    }

    // Sends waypoint commands, then saves them. A failure is thrown, so that no caller takes it for a success;
    // runExchange puts it in the log, and it is kept for the tab here.
    const writeToFC = async (commands: string[], failure: WriteFailureTexts) => {
        state.fcOutcome = null;
        try {
            await sendAndStore(commands, failure);
        } catch (error) {
            // A wait cancelled by a tab change is no failure to runSave either.
            if (!isMspCancelled(error)) {
                const text = (error as SaveFailureTagged).saveFailureMessage;
                state.fcOutcome = { ok: false, text: text ?? i18n.getMessage("configurationSaveFailed") };
            }
            throw error;
        }
    };
    const sendAndStore = async (commands: string[], failure: WriteFailureTexts) => {
        await assertDisarmed();
        try {
            for (const command of commands) {
                await sendCliCommand(command);
            }
            await writeEeprom();
        } catch (error) {
            // The link closed, or a tab change cancelled the wait for a write that was already sent.
            if (isConnectionClosedError(error) || isMspCancelled(error)) {
                throw withSaveFailureMessage(error, i18n.getMessage(failure.failed));
            }
            // The FC RAM can hold a plan that is not complete or not saved. `exit` reboots the FC
            // with the plan in the EEPROM, so that the FC cannot fly a partial plan.
            // An `exit` that did not go out leaves the FC as it is: nothing is said about a restart then.
            const { ok: exited } = await exitAndReconnect();
            throw withSaveFailureMessage(error, i18n.getMessage(exited ? failure.reverted : failure.failed));
        }
    };

    // Save waypoints to flight controller via CLI
    const storeOnFC = async (): Promise<void> => {
        const sorted = [...state.waypoints].sort((a, b) => a.order - b.order);
        await writeToFC(["waypoint clear", ...sorted.map((wp, index) => waypointToCliCommand(wp, index))], {
            failed: "flightPlanFCSaveError",
            reverted: "flightPlanFCSaveReverted",
        });
        reportFC(true, i18n.getMessage("flightPlanSavedToFC"));

        // Also cache to localStorage
        savePlan();
    };

    // Clear waypoints on the flight controller
    const eraseOnFC = async (): Promise<void> => {
        await writeToFC(["waypoint clear"], {
            failed: "flightPlanFCClearError",
            reverted: "flightPlanFCClearReverted",
        });
        reportFC(true, i18n.getMessage("flightPlanClearedFC"));
    };

    const loadFromFC = () => runExchange("load", readFromFC);
    const saveToFC = () => runExchange("save", storeOnFC);
    const clearOnFC = () => runExchange("clear", eraseOnFC);

    // Get waypoint type label for display
    const getWaypointTypeLabel = (type: string) => {
        const key = WAYPOINT_TYPE_KEYS[type];
        return (key && i18n.getMessage(key)) || type;
    };

    return {
        // State (as computed for read-only access)
        waypoints: computed(() => state.waypoints),
        sortedWaypoints, // Already a computed property
        positionalWaypoints, // Already a computed property
        selectedWaypointUid: computed(() => state.selectedWaypointUid),
        editingWaypointUid: computed(() => state.editingWaypointUid),
        validationError: computed(() => state.validationError),
        fcOutcome: computed(() => state.fcOutcome),
        fcExchange: computed(() => state.fcExchange),
        storageError: computed(() => state.storageError),
        clearFCOutcome: () => {
            state.fcOutcome = null;
        },
        clearValidationError: () => {
            state.validationError = null;
        },
        showEditorDialog: computed({
            get: () => state.showEditorDialog,
            set: (value: boolean) => {
                state.showEditorDialog = value;
            },
        }),
        editingWaypoint, // Already a computed property
        /** Changes when a load replaced the whole plan, so a view can show the new one. Edits don't count. */
        planLoads: computed(() => state.planLoads),

        // Methods
        loadPlan,
        loadFromFC,
        saveToFC,
        clearOnFC,
        addWaypoint,
        addWaypointAtLocation,
        updateWaypoint,
        removeWaypoint,
        reorderWaypoints,
        moveWaypoint,
        clearPlan,
        replacePlan,
        selectWaypoint,
        editWaypoint,
        openAddWaypoint,
        cancelEdit,
        getWaypointTypeLabel,
        defaultPatternFor,
        hasWaypointPosition,
    };
}
