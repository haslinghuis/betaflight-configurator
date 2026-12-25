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

import { registerLeaseLink, type LeaseLink } from "../../src/js/connection_manager";

/**
 * The module of a serial facade mock. The facade registers itself as the link of the leases;
 * this does it in its place. Call it from the vi.mock factory of src/js/serial.
 * @param serial - the facade mock
 * @returns the mocked module
 */
export function serialModule<T extends object>(serial: T): { __esModule: true; serial: T } {
    registerLeaseLink(serial as unknown as LeaseLink);
    return { __esModule: true, serial };
}
