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
import { computed, ref, shallowRef, watch } from "vue";
import { MAV_MISSION_RESULT, MAV_TYPE, MISSION_STATE } from "../js/protocols/mavlink/definitions";
import { MavlinkMissionClient, type MissionClientOptions } from "../js/protocols/mavlink/mission";
import {
    compareMissions,
    DEFAULT_ORBIT_SETTINGS,
    missionItemsToPlan,
    planToMissionItems,
    type MissionConversionOptions,
    type MissionDifference,
    type MissionItem,
    type MissionLoss,
    type OrbitSettings,
    type PlanWaypoint,
} from "../js/protocols/mavlink/missionItems";
import { useMavlinkStore } from "./mavlink";
import { useMavlinkParamsStore } from "./mavlinkParams";

/** What happened to an uploaded plan. */
export interface MissionUploadReport {
    /** MAV_MISSION_RESULT, or null when nothing was sent (`empty`) or the vehicle stopped answering. */
    result: number | null;
    /** Nothing in the plan could be sent, so nothing was: the vehicle's mission is unchanged. */
    empty?: boolean;
    /** Known before sending: what MAVLink can't express. */
    losses: MissionLoss[];
    /** Found by reading the mission back: what the vehicle did not keep. */
    differences: MissionDifference[];
    /** False when the read-back failed, so `differences` is unknown. */
    verified: boolean;
    /** The vehicle's id of the mission the report is about: the new one, or the one a refusal left. */
    missionId: number;
}

/** MISSION_CURRENT.total when the vehicle has no mission. */
const TOTAL_NO_MISSION = 0xffff;

/**
 * The vehicle's mission item count from MISSION_CURRENT: UINT16_MAX or a NO_MISSION state is no mission,
 * and 0 otherwise means the count is not reported (null).
 */
export function missionTotal(total: number, missionState: number): number | null {
    if (total === TOTAL_NO_MISSION || missionState === MISSION_STATE.NO_MISSION) {
        return 0;
    }
    return total === 0 ? null : total;
}

/** The vehicle's mission over the MAVLink mission protocol, and its progress. */
export const useMavlinkMissionStore = defineStore("mavlinkMission", () => {
    const mavlink = useMavlinkStore();
    const params = useMavlinkParamsStore();

    /** The mission as last read; null before a read. */
    const items = shallowRef<MissionItem[] | null>(null);
    /** The vehicle's id for the mission read; 0 when the firmware has none. */
    const loadedMissionId = ref(0);
    /** The transfers running or queued: the client runs them one at a time. */
    const transfers = ref(0);
    const busy = computed(() => transfers.value > 0);
    /** The reads the user or the app asked for that are running or queued; an upload's read-back is not one. */
    const reads = ref(0);
    const reading = computed(() => reads.value > 0);
    /** An upload, with its read-back, or a clear is running or queued. */
    const uploads = ref(0);
    const uploading = computed(() => uploads.value > 0);
    const clears = ref(0);
    const clearing = computed(() => clears.value > 0);
    /** When `items` was read (ms since the epoch); null before a read. */
    const readAt = ref<number | null>(null);
    /** The last read did not finish, so `items` is not what the vehicle has now, or is missing. */
    const readFailed = ref(false);
    /**
     * The stored plan was written, or may have been, by another way than this link (a save or clear over
     * MSP), so `items` may no longer be the vehicle's mission. Set by markPossiblyOutdated().
     */
    const possiblyOutdated = ref(false);
    /** Counts the marks: a read answers for the plan as it was when the read started. */
    let outdatedMarks = 0;
    const lastUpload = shallowRef<MissionUploadReport | null>(null);
    /** The answer to the last clear, until the next upload or clear: a MAV_MISSION_RESULT, null for none. */
    const lastClear = shallowRef<{ result: number | null; missionId: number } | null>(null);
    /** MISSION_CURRENT: the item being flown or next, and the vehicle's count and id. */
    const currentSeq = ref<number | null>(null);
    const vehicleTotal = ref<number | null>(null);
    const vehicleMissionId = ref(0);
    /**
     * The mission id the vehicle reported when the last read started; null before a read. An automatic
     * read is only for another id, so that a failed read is not repeated and a mission that changed
     * while it was read is read again.
     */
    const readForMissionId = ref<number | null>(null);

    let client: MavlinkMissionClient | null = null;
    let clientOptions: MissionClientOptions = {};

    /**
     * The mission changed on the vehicle since it was read: its id differs, or, for a vehicle that reports
     * no mission id (0, as the specification allows), its item count does.
     */
    const stale = computed(() => {
        if (items.value === null) {
            return false;
        }
        if (vehicleMissionId.value !== 0 || loadedMissionId.value !== 0) {
            return vehicleMissionId.value !== loadedMissionId.value;
        }
        return vehicleTotal.value !== null && vehicleTotal.value !== items.value.length;
    });

    mavlink.subscribe((frame) => {
        client?.handleFrame(frame);
        const vehicle = mavlink.vehicle;
        // The autopilot's own report: another component of the same system may report a mission too.
        if (
            frame.name === "MISSION_CURRENT" &&
            vehicle &&
            frame.sysid === vehicle.sysid &&
            frame.compid === vehicle.compid
        ) {
            currentSeq.value = frame.fields.seq;
            vehicleTotal.value = missionTotal(frame.fields.total, frame.fields.mission_state);
            vehicleMissionId.value = frame.fields.mission_id;
            if (items.value !== null && !stale.value && !readFailed.value) {
                readForMissionId.value = vehicleMissionId.value;
                // The id is a hash of the stored plan: the same id after a save is the same mission. No
                // mission, read as none, is the same too.
                if (vehicleMissionId.value !== 0 || (vehicleTotal.value === 0 && items.value.length === 0)) {
                    possiblyOutdated.value = false;
                }
            }
        }
    });

    // One client per vehicle. vehicleId also changes when another aircraft reuses the old one's ids.
    // Synchronous, so frames after the new vehicle's heartbeat, in the same chunk, reach the new client.
    watch(
        () => mavlink.vehicleKey,
        () => {
            client?.dispose();
            client = null;
            items.value = null;
            loadedMissionId.value = 0;
            readAt.value = null;
            readFailed.value = false;
            possiblyOutdated.value = false;
            lastUpload.value = null;
            lastClear.value = null;
            currentSeq.value = null;
            vehicleTotal.value = null;
            vehicleMissionId.value = 0;
            readForMissionId.value = null;
            const vehicle = mavlink.vehicle;
            const link = mavlink.getLink();
            if (vehicle && link) {
                client = new MavlinkMissionClient(
                    link,
                    { sysid: vehicle.sysid, compid: vehicle.compid },
                    { ...clientOptions, self: { sysid: link.sysid, compid: link.compid } },
                );
            }
        },
        { immediate: true, flush: "sync" },
    );

    /**
     * A setting of this vehicle. A list read over the CLI is the board's on the MSP connection, which need
     * not be the aircraft on this link: its values are not taken for the vehicle's.
     */
    const vehicleSetting = (id: string) =>
        params.loadedFrom === "mavlink" ? params.params.find((p) => p.id === id)?.value : undefined;

    /** The firmware's orbit timing, from the vehicle's settings when they have been read. */
    function orbitSettings(): OrbitSettings {
        return {
            holdRadiusCm: vehicleSetting("WP_HOLD_RADIUS") ?? DEFAULT_ORBIT_SETTINGS.holdRadiusCm,
            maxVelocityCmS: vehicleSetting("AP_MAX_VEL") ?? DEFAULT_ORBIT_SETTINGS.maxVelocityCmS,
        };
    }

    /** Both orbit settings were read from the vehicle; otherwise orbitSettings() gives the firmware's defaults. */
    function orbitSettingsKnown(): boolean {
        return ["WP_HOLD_RADIUS", "AP_MAX_VEL"].every((id) => vehicleSetting(id) !== undefined);
    }

    /**
     * What the conversion between a plan and mission items depends on for this vehicle. A fixed wing is
     * known by its heartbeat, which the firmware takes from the mixer (flying wing, airplane, custom
     * airplane), while its orbit timing is the wing's when it was built with USE_WING. The two agree for
     * a wing build set up as a wing; the build option itself is not reported over MAVLink.
     */
    function conversionOptions(): MissionConversionOptions {
        return {
            orbit: orbitSettings(),
            orbitKnown: orbitSettingsKnown(),
            fixedWing: mavlink.vehicle?.type === MAV_TYPE.FIXED_WING,
        };
    }

    /** The plan as the mission items an upload sends to this vehicle, with what they do not carry. */
    function planAsItems(plan: readonly PlanWaypoint[]): ReturnType<typeof planToMissionItems> {
        return planToMissionItems(plan, conversionOptions());
    }

    /**
     * Runs a transfer on the current vehicle's client. Resolves null when there is none, or when the vehicle
     * changed while it ran: its result belongs to the old vehicle, and the new one's state was reset.
     */
    async function run<T>(task: (c: MavlinkMissionClient) => Promise<T>): Promise<T | null> {
        const used = client;
        if (!used) {
            return null;
        }
        transfers.value++;
        try {
            const result = await task(used);
            return used === client ? result : null;
        } finally {
            transfers.value--;
        }
    }

    /** What a read answers for: the marks and the reported mission id as they were when it started. */
    interface ReadStart {
        marks: number;
        missionId: number;
    }
    const readStart = (): ReadStart => ({ marks: outdatedMarks, missionId: vehicleMissionId.value });

    /** Publishes a mission read from the vehicle. */
    function publish(read: MissionItem[], missionId: number, { marks, missionId: readFor }: ReadStart): void {
        items.value = read;
        loadedMissionId.value = missionId;
        // The next MISSION_CURRENT can be a second away; until then the mission just read would count as
        // changed. Not when the vehicle reported another mission while the read ran: that report is newer.
        if (vehicleMissionId.value === readFor) {
            vehicleMissionId.value = missionId;
            vehicleTotal.value = read.length;
        }
        readAt.value = Date.now();
        readFailed.value = false;
        readForMissionId.value = readFor;
        // A report is about one mission. Reading that mission again, as the automatic read does after
        // an upload, leaves the report; reading another one withdraws it. A vehicle that reports no
        // mission id (0) gives nothing to tell two missions apart by: its report stays until the next
        // upload or clear.
        if (lastUpload.value && lastUpload.value.missionId !== missionId) {
            lastUpload.value = null;
        }
        if (lastClear.value && lastClear.value.missionId !== missionId) {
            lastClear.value = null;
        }
        // A plan written after the read started is not in what was read.
        if (marks === outdatedMarks) {
            possiblyOutdated.value = false;
        }
    }

    /**
     * Reads the stored mission. Resolves false when the vehicle stopped answering. The outcome is set
     * before the transfer is over, so that nothing waiting for `busy` sees the state of before the read.
     */
    async function download(): Promise<boolean> {
        reads.value++;
        const read = await run(async (c) => {
            const start = readStart();
            const result = await c.download();
            // A read the vehicle change cancelled says nothing about the vehicle now selected.
            if (c !== client) {
                return false;
            }
            if (!result.items) {
                readFailed.value = true;
                readForMissionId.value = start.missionId;
                return false;
            }
            publish(result.items, result.missionId, start);
            return true;
        }).finally(() => reads.value--);
        return read === true;
    }

    /** The mission as last read, as Flight Plan tab waypoints; null when none was read. */
    function itemsAsPlan(): ReturnType<typeof missionItemsToPlan> | null {
        return items.value ? missionItemsToPlan(items.value, conversionOptions()) : null;
    }

    /** Call after the stored plan was written, or may have been, outside this link. */
    function markPossiblyOutdated(): void {
        outdatedMarks++;
        possiblyOutdated.value = true;
    }

    /**
     * Uploads the plan, then reads it back to report what the vehicle kept. Each change of speed goes as a
     * DO_CHANGE_SPEED item, which the firmware stores since betaflight/betaflight#16142; older firmware
     * refuses the upload, and the refusal is reported.
     */
    async function uploadPlan(plan: readonly PlanWaypoint[]): Promise<MissionUploadReport | null> {
        const intended = planAsItems(plan);
        lastClear.value = null;
        // The report of the upload before this one goes while this one runs.
        lastUpload.value = null;
        // A count of 0 clears the vehicle's mission: a plan MAVLink can carry none of is not sent.
        // The id is read when the report is made: it can change while the upload runs.
        const unverified = (result: number | null) => ({
            result,
            losses: intended.losses,
            differences: [],
            verified: false,
            missionId: vehicleMissionId.value,
        });
        if (client && intended.items.length === 0) {
            lastUpload.value = { ...unverified(null), empty: true };
            return lastUpload.value;
        }
        uploads.value++;
        const report = await run(async (c) => {
            const upload = await c.upload(intended.items);
            if (upload.result !== MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED) {
                return unverified(upload.result);
            }

            const start = readStart();
            const kept = await c.download();
            if (c === client) {
                if (kept.items) {
                    publish(kept.items, kept.missionId, start);
                } else {
                    // The vehicle has the new mission, and what is listed here is the old one.
                    readFailed.value = true;
                    readForMissionId.value = start.missionId;
                }
            }
            return {
                result: upload.result,
                losses: intended.losses,
                differences: kept.items
                    ? compareMissions(intended.items, kept.items, {
                          orbit: orbitSettings(),
                          waypoints: intended.waypoints,
                      })
                    : [],
                verified: kept.items !== null,
                missionId: kept.items ? kept.missionId : upload.missionId,
            };
        }).finally(() => uploads.value--);
        lastUpload.value = report;
        return report;
    }

    /** Clears the stored mission. Resolves with the MAV_MISSION_RESULT, or null with no answer. */
    async function clear(): Promise<number | null> {
        lastClear.value = null;
        clears.value++;
        return run(async (c) => {
            const start = readStart();
            const result = await c.clear();
            if (c === client) {
                const cleared = result === MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED;
                lastClear.value = { result, missionId: cleared ? 0 : vehicleMissionId.value };
                if (cleared) {
                    publish([], 0, start);
                    // The report of an upload is about a mission that is gone.
                    lastUpload.value = null;
                }
            }
            return result;
        }).finally(() => clears.value--);
    }

    function setClientOptions(options: MissionClientOptions): void {
        clientOptions = options;
    }

    return {
        items,
        loadedMissionId,
        busy,
        reading,
        uploading,
        clearing,
        readAt,
        readFailed,
        possiblyOutdated,
        lastUpload,
        lastClear,
        currentSeq,
        vehicleTotal,
        vehicleMissionId,
        readForMissionId,
        stale,
        download,
        itemsAsPlan,
        planAsItems,
        markPossiblyOutdated,
        uploadPlan,
        clear,
        setClientOptions,
    };
});
