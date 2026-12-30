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

import { computed, ref, watch, type ComputedRef } from "vue";
import { storeToRefs } from "pinia";
import { useMavlinkStore } from "../stores/mavlink";
import { useMavlinkParamsStore } from "../stores/mavlinkParams";

/**
 * Reads the MAVLink settings of each vehicle once it says it serves them. Call it once, where the MAVLink
 * panels are hosted. `settled`: nothing more comes for the present vehicle (read, failed, or not offered).
 */
export function useMavlinkSettingsRead(): { settled: ComputedRef<boolean> } {
    const mavlink = useMavlinkStore();
    const params = useMavlinkParamsStore();
    /** The vehicle a read was started for. A read that failed is not repeated until the user asks. */
    let startedFor: number | null = null;
    const finishedFor = ref<number | null>(null);
    const { vehicleKey } = storeToRefs(mavlink);

    watch(
        () => ({
            vehicle: vehicleKey.value,
            ready: mavlink.supportsParams && mavlink.vehicleAlive,
            // Another load (the CLI list, a reload) blocks this read; it starts when that load ends.
            loading: params.loading,
        }),
        ({ vehicle, ready, loading }) => {
            if (vehicle === null || !ready || loading || startedFor === vehicle) {
                return;
            }
            if (params.loadedFrom === "mavlink") {
                finishedFor.value = vehicle;
                return;
            }
            startedFor = vehicle;
            // A read that failed has ended too: the store keeps the failure for the Settings box.
            // A read that another vehicle's read replaced ends too, and later than that one can: it says
            // nothing about the present vehicle.
            void params.load().finally(() => {
                if (vehicleKey.value === vehicle) {
                    finishedFor.value = vehicle;
                }
            });
        },
        { immediate: true },
    );

    const settled = computed(() => {
        if (vehicleKey.value === null || !mavlink.versionSettled) {
            return false;
        }
        return !mavlink.supportsParams || finishedFor.value === vehicleKey.value;
    });

    return { settled };
}
