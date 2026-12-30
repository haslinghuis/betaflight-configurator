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

import { watch, type Ref } from "vue";
import { useMavlinkStore } from "../stores/mavlink";
import { useMavlinkMissionStore } from "../stores/mavlinkMission";

export interface MissionAutoReadOptions {
    /** The settings read is over for this vehicle (useMavlinkSettingsRead); the first read waits for it. */
    settingsSettled: Readonly<Ref<boolean>>;
    /** The plan is being loaded, saved or cleared over MSP: no read starts meanwhile. */
    mspBusy: Readonly<Ref<boolean>>;
}

/**
 * Reads the vehicle's mission when a vehicle connects, and again when its mission id changes, as ground
 * stations do (QGroundControl reads the plan when a vehicle becomes active, after its parameters). A read
 * that failed, or that did not end the difference, is not repeated until the id changes or the user asks.
 * Call it once, where the MAVLink panels are hosted: each time that host is opened, the vehicle's mission
 * is read once more.
 */
export function useMavlinkMissionAutoRead(options: MissionAutoReadOptions): void {
    const mavlink = useMavlinkStore();
    const mission = useMavlinkMissionStore();
    /** The vehicle that had its first read since this host was opened. */
    let readVehicle: number | null = null;

    watch(
        () => ({
            vehicle: mavlink.vehicleKey,
            alive: mavlink.vehicleAlive,
            unsupported: mavlink.missionUnsupported,
            settled: options.settingsSettled.value,
            // Compared again when a transfer over MAVLink, or a load, save or clear over MSP, ends.
            busy: mission.busy || options.mspBusy.value,
            missionId: mission.vehicleMissionId,
            outdated: mission.stale || mission.readFailed,
        }),
        ({ vehicle, alive, unsupported, settled, busy, missionId, outdated }) => {
            if (vehicle === null || !alive || unsupported || !settled || busy) {
                return;
            }
            const first = readVehicle !== vehicle;
            // The id to compare with is the store's, which reads of any kind keep: an upload or a read by
            // the user also changes what the next reported id is another id than.
            const changed = outdated && mission.readForMissionId !== missionId;
            if (!first && !changed) {
                return;
            }
            readVehicle = vehicle;
            void mission.download();
        },
        { immediate: true },
    );
}
