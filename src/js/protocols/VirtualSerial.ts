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
import { SerialTransport } from "./SerialTransport";

const VIRTUAL = "virtual";

/** A transport with no device. It sends the same connect and disconnect events as a real transport. */
class VirtualSerial extends SerialTransport {
    connect(_port?: unknown, _options?: unknown): Promise<boolean> {
        this.connected = true;
        this.connectionId = VIRTUAL;
        this.bitrate = 115200;
        this.dispatchEvent(new CustomEvent("connect", { detail: { connectionId: VIRTUAL } }));
        return Promise.resolve(true);
    }
    disconnect(): Promise<boolean> {
        this.connected = false;
        if (this.connectionId) {
            this.connectionId = null;
            this.bitrate = 0;
            // A virtual link is never lost, so a disconnect is always intentional.
            this.dispatchEvent(new CustomEvent("disconnect", { detail: true }));
            return Promise.resolve(true);
        }
        return Promise.resolve(false);
    }
}

export default VirtualSerial;
