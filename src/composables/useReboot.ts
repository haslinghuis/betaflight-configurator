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

import { reinitializeConnection } from "@/js/connection_session";
import { tabSwitchCleanup } from "@/js/tab_adapters";
import { mspHelper } from "@/js/msp/MSPHelper";
import MSP from "@/js/msp";
import MSPCodes from "@/js/msp/MSPCodes";
import { gui_log } from "@/js/gui_log";
import { i18n } from "@/js/localization";

/**
 * Persist the current configuration to EEPROM without rebooting. The request is error-aware: a
 * timeout, or a tab switch or disconnect that clears the MSP queue, rejects (MspCancelledError
 * for a cleared queue), so the caller's save does not stay pending. Callers await their MSP_SET_*
 * writes before they call this.
 * @returns {Promise<void>} resolves once the EEPROM write is acknowledged
 */
async function saveToEeprom(): Promise<void> {
    mspHelper.disableArming();
    await MSP.promise(MSPCodes.MSP_EEPROM_WRITE);
    gui_log(i18n.getMessage("configurationEepromSaved"));
}

export function useReboot() {
    // connection_session.reinitializeConnection() owns the full reboot and reconnect.
    // Return the delegated call so callers keep the backend contract (it resolves to the
    // reboot timestamp).
    const reboot = () => reinitializeConnection();

    /**
     * Persist the current configuration to EEPROM, then clean up the tab and reboot the board.
     * A failed save rejects and does not reboot.
     * @returns {Promise<void>} resolves once the save is acknowledged; the reboot follows the tab cleanup
     */
    async function saveAndReboot(): Promise<void> {
        await saveToEeprom();
        tabSwitchCleanup(() => reboot());
    }

    return {
        reboot,
        saveAndReboot,
        saveToEeprom,
    };
}
