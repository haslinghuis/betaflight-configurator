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

import MSP from "../msp";
import MSPCodes from "./MSPCodes";
import { bit_check } from "../bit";
import { useFlightControllerStore } from "../../stores/fc";

const ARM_MODE_BIT = 0;

/**
 * Reads from the FC whether it is armed. The mode in the store can be old, so it is not enough
 * before a step that is not safe on an armed craft. Rejects when the FC does not report its state.
 */
export async function readArmed(): Promise<boolean> {
    const response = await MSP.promise(MSPCodes.MSP_STATUS, undefined, { notifyTimeout: false });
    // A refused request resolves too, and leaves the old mode in the store.
    if (!response || response.unsupported === 1) {
        throw new Error("The FC did not report whether it is armed");
    }
    return bit_check(useFlightControllerStore().config.mode, ARM_MODE_BIT);
}
