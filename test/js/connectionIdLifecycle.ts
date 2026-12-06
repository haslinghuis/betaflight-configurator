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

import { expect } from "vitest";

interface IdentifiedTransport {
    connectionId: string | null;
    connect(path: string): Promise<unknown>;
    disconnect(): Promise<unknown>;
}

/**
 * Asserts a transport has no connectionId before connecting, takes the path it was given
 * once connected, and clears it again on disconnect.
 */
export async function expectConnectionIdLifecycle(transport: IdentifiedTransport, path: string): Promise<void> {
    expect(transport.connectionId).toBeNull();

    await transport.connect(path);
    expect(transport.connectionId).toBe(path);

    await transport.disconnect();
    expect(transport.connectionId).toBeNull();
}
