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

import MSP, { cliRebootReturnsToFirmware, isCliRebootReply } from "./msp";
import { i18n } from "./localization";
import { useDialogStore } from "../stores/dialog";

// Longer than the 2 s used for scripted commands: the panel runs whatever the user types. Without
// a timeout, a command the FC never finishes answering would block every later CLI command.
const CLI_PANEL_TIMEOUT_MS = 5000;

/**
 * The command rebooted the FC. The session reconnects, as after a CLI save, or ends when the FC
 * rebooted into a mode with no MSP. A lazy import: connection_session imports this module.
 */
async function followCliReboot(command: string): Promise<void> {
    const session = await import("./connection_session");
    if (cliRebootReturnsToFirmware(command)) {
        session.prepareRebootReconnect().schedule();
    } else {
        session.endSessionForModeReboot();
    }
}

/**
 * Opens the quick CLI panel (Ctrl+I outside the CLI tab): one command at a time, sent over MSP,
 * with its response shown in the dialog.
 */
export function showCliPanel(): void {
    const dialogStore = useDialogStore();
    // Ctrl+I can come again while the panel is open.
    dialogStore.closeAll((dialog) => dialog.type === "InteractiveDialog");

    const panelId = dialogStore.open(
        "InteractiveDialog",
        {
            title: i18n.getMessage("cliPanelTitle"),
            buttonCloseText: i18n.getMessage("close"),
            commandPlaceholder: i18n.getMessage("cliCommand"),
            response: "",
        },
        {
            command: (command: string) => {
                MSP.send_cli_command(
                    command,
                    (lines, error) => {
                        const response = error ? [error.message] : lines;
                        dialogStore.updateProps(panelId, { response: ["", ...response, ""].join("\n") });
                        if (!error && isCliRebootReply(lines)) {
                            void followCliReboot(command);
                        }
                    },
                    { timeoutMs: CLI_PANEL_TIMEOUT_MS },
                );
            },
            close: () => dialogStore.close(panelId),
        },
    );
}
