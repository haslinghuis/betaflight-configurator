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

import { vi } from "vitest";

/** The web device APIs that the platform registry looks for. */
export type WebDeviceApi = "serial" | "bluetooth" | "usb";

/**
 * Gives jsdom's navigator a web device API, so the platform registry (src/js/platform.ts) makes
 * the browser slot for it. The stub has no devices. Load the serial facade after this call: it
 * chooses its slots when it loads.
 * @param apis - the APIs to add
 * @returns a function that removes them again
 */
export function stubWebDeviceApis(...apis: WebDeviceApi[]): () => void {
    for (const api of apis) {
        Object.defineProperty(globalThis.navigator, api, {
            configurable: true,
            value: {
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
                getAvailability: vi.fn().mockResolvedValue(false),
                getPorts: vi.fn().mockResolvedValue([]),
                getDevices: vi.fn().mockResolvedValue([]),
            },
        });
    }
    return () => {
        for (const api of apis) {
            delete (globalThis.navigator as unknown as Record<string, unknown>)[api];
        }
    };
}
