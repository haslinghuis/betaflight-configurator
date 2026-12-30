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

/*
 * What the parameter, mission and command clients share: who they talk to, and which frames are theirs.
 */

import type { AnyMavlinkFrame, MavlinkMessageInput, MavlinkMessageName } from "./codec";

/** A system and component on the link: the vehicle a client talks to, or this ground station. */
export interface MavlinkTarget {
    sysid: number;
    compid: number;
}

/**
 * Whether a frame is meant for `self`. A frame that names a recipient must name us; one without the
 * fields (PARAM_VALUE), or with 0, is for everyone. Without `self` every frame is taken.
 */
export function addressedTo(frame: AnyMavlinkFrame, self: MavlinkTarget | null): boolean {
    if (self === null) {
        return true;
    }
    const { target_system: system, target_component: component } = frame.fields as {
        target_system?: number;
        target_component?: number;
    };
    return (
        (system === undefined || system === 0 || system === self.sysid) &&
        (component === undefined || component === 0 || component === self.compid)
    );
}

/** What a protocol client needs from a link: a way to send. Frames are fed in through handleFrame(). */
export interface MavlinkSender {
    send<N extends MavlinkMessageName>(name: N, input: MavlinkMessageInput<N>): Promise<boolean>;
}
