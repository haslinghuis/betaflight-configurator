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

/**
 * A "receive" event, or the same shape built by a transport that counts its own bytes. The Event
 * member lets the handler be an event listener; direct callers pass a plain { detail } object.
 */
type ReceivedBytes = Event | { detail: { byteLength: number } };

/**
 * The state that every serial transport shares. A transport extends this class and keeps its
 * device and link code. The facade (serial.ts) reads this state from the active transport.
 */
export abstract class SerialTransport extends EventTarget {
    /** True while the link is open. */
    connected = false;
    /** The path the transport is connected to; null when it is not connected. */
    connectionId: string | null = null;
    /** The link speed in bit/s, used for the port usage; 0 when the transport does not know it. */
    bitrate = 0;
    bytesSent = 0;
    bytesReceived = 0;
    /** The number of failed sends. */
    failed = 0;

    /**
     * Counts the bytes of a "receive" event. A transport adds it as a listener for its own
     * "receive" events, or calls it with the bytes that it dispatches.
     */
    protected readonly handleReceiveBytes = (info: ReceivedBytes): void => {
        this.bytesReceived += (info as CustomEvent<{ byteLength: number }>).detail.byteLength;
    };

    /**
     * Whether a frame with a bad checksum is accepted. Only a link that corrupts the checksum
     * byte in a known way (BT-11/CC2541 Bluetooth bridges) accepts it.
     * @param _expectedChecksum - the checksum in the frame
     * @param _computedChecksum - the checksum computed from the payload
     */
    shouldBypassCrc(_expectedChecksum: number, _computedChecksum: number): boolean {
        return false;
    }
}
