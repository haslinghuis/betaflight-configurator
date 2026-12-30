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

import { defineStore } from "pinia";
import { computed, shallowRef, watch } from "vue";
import { useFlightPlan } from "../composables/useFlightPlan";
import type { MissionUnreadable, PlanWaypoint } from "../js/protocols/mavlink/missionItems";
import { useMavlinkStore } from "./mavlink";
import { useMavlinkMissionStore } from "./mavlinkMission";

/** A mission read from the vehicle, as the editor would take it. */
export interface PlanRead {
    waypoints: PlanWaypoint[];
    /** Items left out because they could not be read. */
    unreadable: MissionUnreadable[];
}

/**
 * Reads the vehicle's mission into the Flight Plan tab's editor. This is where the MAVLink mission and the
 * local plan meet: the plan itself knows nothing of MAVLink.
 */
export const useMavlinkPlanReadStore = defineStore("mavlinkPlanRead", () => {
    const mavlink = useMavlinkStore();
    const mission = useMavlinkMissionStore();
    const plan = useFlightPlan();

    /** A read that waits for the user's answer, because the editor has waypoints. */
    const question = shallowRef<PlanRead | null>(null);
    /** The last read that went into the editor, and the plan's load count with it in. */
    const applied = shallowRef<{ read: PlanRead; planLoads: number } | null>(null);
    /**
     * The read that is the plan in the editor, for the notice in Plan. It is over when another plan was
     * loaded or the plan became empty; other edits keep it, as what the read left out is still left out.
     */
    const loaded = computed(() => {
        const last = applied.value;
        return last && last.planLoads === plan.planLoads.value ? last.read : null;
    });
    // A plan that was cleared, or lost its last waypoint, is no longer the one that was read; what is
    // planned next starts from nothing.
    watch(
        () => plan.waypoints.value.length === 0,
        (empty) => {
            if (empty) {
                applied.value = null;
            }
        },
        { flush: "sync" },
    );
    /** The vehicle whose first mission was considered for the automatic load. */
    let consideredFor: number | null = null;

    // A question and a notice are about one vehicle's mission; another vehicle taking over, or the link
    // closing, withdraws them.
    watch(
        () => mavlink.vehicleKey,
        () => {
            question.value = null;
            applied.value = null;
        },
        { flush: "sync" },
    );

    function apply(read: PlanRead): void {
        plan.replacePlan(read.waypoints);
        applied.value = { read, planLoads: plan.planLoads.value };
    }

    /** The Read action: reads the mission, then loads it, asking first when that replaces waypoints. */
    async function readIntoEditor(): Promise<void> {
        const vehicleId = mavlink.vehicleId;
        question.value = null;
        // The user reads this vehicle's mission: no automatic load follows, also not for this very read,
        // which the tab hears of before this function goes on. A read that failed leaves the first load open.
        const consideredBefore = consideredFor;
        consideredFor = vehicleId;
        if (!(await mission.download())) {
            if (consideredFor === vehicleId) {
                consideredFor = consideredBefore;
            }
            return;
        }
        const read = mavlink.vehicleId === vehicleId ? mission.itemsAsPlan() : null;
        if (!read) {
            return;
        }
        if (plan.waypoints.value.length > 0) {
            question.value = read;
        } else if (read.waypoints.length > 0 || read.unreadable.length > 0) {
            // An empty mission into an empty plan loads nothing: the mission list says that it is empty.
            apply(read);
        }
    }

    function confirm(): void {
        const read = question.value;
        question.value = null;
        if (read) {
            apply(read);
        }
    }

    function cancel(): void {
        question.value = null;
    }

    function dismiss(): void {
        applied.value = null;
    }

    /**
     * Loads a vehicle's mission into the editor once, when the vehicle's first read is there, the editor is
     * empty and MSP is not connected (with MSP, the tab loads the plan from the flight controller itself).
     * Call it when a read completes and when the local plan has loaded. Later reads update Fly only.
     */
    function considerFirstLoad(mspConnected: boolean): void {
        if (!mavlink.vehicle || mission.items === null || consideredFor === mavlink.vehicleId) {
            return;
        }
        consideredFor = mavlink.vehicleId;
        const read = mission.itemsAsPlan();
        if (mspConnected || plan.waypoints.value.length > 0 || !read || mission.items.length === 0) {
            return;
        }
        apply(read);
    }

    return { question, loaded, readIntoEditor, confirm, cancel, dismiss, considerFirstLoad };
});
