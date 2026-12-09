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

import { onScopeDispose } from "vue";
import MSP from "@/js/msp";
import { reinitializeConnection } from "@/js/connection_session";
import type { Lease } from "@/js/connection_manager";
import { getConnectionManager } from "@/stores/connectionInstances";

/** The owner name of the font upload lease. */
export const FONT_UPLOAD_OWNER = "osd_font_upload";

/** The OSD tab's font upload: its lease, and the reboot that applies the font on the FC. */
export function useOsdFontUpload() {
    // The lease of the upload in progress, or null.
    let uploadLease: Lease | null = null;

    /** Reboot the FC so it applies the font it has just received. */
    const rebootAfterFontUpload = () => {
        // Reset MSP parser state and flush pending callbacks to prevent
        // CRC errors from residual serial data before the reboot command.
        MSP.disconnect_cleanup();
        // Reboot FC to apply the new font — reinitializeConnection sends
        // MSP_REBOOT (fire-and-forget) and sets rebootTimestamp so the
        // serial backend auto-reconnects after the device comes back.
        reinitializeConnection();
    };

    /**
     * Runs the font upload under an operation lease, then reboots the FC when the upload sent the
     * font. The lease is a child lease of the session lease. It blocks tab switching and disconnect
     * during the upload. It ends when the upload ends (also when it throws), or when the session
     * ends. The reboot runs after the lease ends: it is a session action, and a connect toggle
     * (the virtual FC) is refused while an operation lease is held.
     * @param upload - the upload. It gets a function that tells whether the lease is still held;
     *   it stops after a wait when the lease is lost. It returns true when it sent the font.
     * @returns false when another operation holds the lease (the upload did not run)
     */
    const uploadFontAndReboot = async (upload: (leaseHeld: () => boolean) => Promise<boolean>): Promise<boolean> => {
        const manager = getConnectionManager();
        const result = await manager.withLease(
            FONT_UPLOAD_OWNER,
            async (lease) => {
                uploadLease = lease;
                const leaseHeld = () => manager.holdsOperation(lease);
                try {
                    // A lease that ended during the upload (the link dropped) means no reboot.
                    return (await upload(leaseHeld)) && leaseHeld();
                } finally {
                    uploadLease = null;
                }
            },
            { parent: manager.session ?? undefined },
        );
        if (result.acquired && result.value) {
            rebootAfterFontUpload();
        }
        return result.acquired;
    };

    // Backstop: the session end releases the lease first, so this normally does nothing.
    onScopeDispose(() => uploadLease?.release());

    return { uploadFontAndReboot };
}
