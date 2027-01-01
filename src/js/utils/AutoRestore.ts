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

import { gui_log } from "../gui_log";
import { i18n } from "../localization";
import { mspHelper } from "../msp/MSPHelper";
import MSP from "../msp";
import MSPCodes from "../msp/MSPCodes";
import { serial } from "../serial";
import type { Lease } from "../connection_manager";
import { isConnectable } from "../device_address";
import {
    MIN_FC_VERSION_FOR_MSP_CLI,
    SAVE_COMMAND_TIMEOUT_MS,
    findCliError,
    isConnectionClosedError,
    isMspCliSupported,
    parseErrors,
    send,
} from "../../composables/useMspCliSession";
import semver from "semver";
import { useFlightControllerStore } from "../../stores/fc";
import { addTimeout, removeTimeout } from "../timers";
import { useConnectionStore } from "../../stores/connection";
import { DEFAULT_BAUDS, useDevicesStore } from "../../stores/devices";

const CONNECT_TIMEOUT_MS = 10000;
const TIMEOUT_NAME = "msp_restore_timeout";

interface CliError {
    command: string;
    error: string;
}

export interface AutoRestoreResult {
    success: boolean;
    /** The failure message, or null on success. */
    errors: string | null;
    /** CLI lines the FC rejected; absent when the restore never connected. */
    skipped?: number;
}

type AutoRestoreCallback = (result: AutoRestoreResult) => void;

class AutoRestore {
    readonly boundHandleDisconnect = this.handleDisconnect.bind(this);
    readonly boundHandleSerialReceive = this.handleSerialReceive.bind(this);
    private _callback: AutoRestoreCallback | null = null;
    private _lease: Lease | null = null;
    private _cliLines: string[] | null = null;
    // Count of CLI lines that returned an error (rejected/###ERROR) during restore.
    private _skipped = 0;
    // True while the `save` command is in flight. A `save` reboots the FC, so the
    // resulting disconnect is expected success, not a failure.
    private _saving = false;

    canAttemptConnection(): boolean {
        const connectionStore = useConnectionStore();
        if (connectionStore.virtualMode) {
            gui_log(i18n.getMessage("firmwareFlasherNoValidPort"));
            return false;
        }

        if (serial.connected) {
            console.warn("AutoRestore: Attempting to connect while already connected");
            gui_log(i18n.getMessage("serialPortOpenFail"));
            return false;
        }

        return true;
    }

    handleSerialReceive(event: Event) {
        // MSP.read accepts either the raw bytes or the { data } wrapper, but pass
        // event.detail.data to match the convention used by serial_backend.
        MSP.read((event as CustomEvent).detail.data);
    }

    handleDisconnect() {
        // A disconnect while saving means the FC rebooted after a successful save —
        // that is the expected success path, not a failure.
        if (this._saving) {
            this._cleanup(true, null);
            return;
        }
        // An unexpected disconnect before save is a restore failure; use the
        // restore-specific message (the generic "serial port closed" wording is
        // misleading here).
        this._cleanup(false, i18n.getMessage("firmwareFlasherRestoreConnectionFailed"));
    }

    async onConnect() {
        // CRITICAL: Reset FC state to clear stale data before any MSP queries
        const fcStore = useFlightControllerStore();
        fcStore.resetState();

        // Set up receive handler
        serial.removeEventListener("receive", this.boundHandleSerialReceive);
        serial.addEventListener("receive", this.boundHandleSerialReceive);

        // Create MSP helper and listen for incoming data
        MSP.listen(mspHelper.process_data.bind(mspHelper));

        // Set connect timeout — if API version not received within CONNECT_TIMEOUT_MS, abort.
        // addTimeout keeps each timer with the same name, so remove the open timeout first.
        removeTimeout(TIMEOUT_NAME);
        addTimeout(
            TIMEOUT_NAME,
            () => {
                this._cleanup(false, i18n.getMessage("firmwareFlasherRestoreConnectionFailed"));
            },
            CONNECT_TIMEOUT_MS,
        );

        try {
            // Query API version first
            await MSP.promise(MSPCodes.MSP_API_VERSION);
            removeTimeout(TIMEOUT_NAME);

            // Handle potential API version parsing issues
            if (
                !fcStore.config.apiVersion ||
                fcStore.config.apiVersion.includes("null") ||
                semver.lt(fcStore.config.apiVersion, "1.39.0")
            ) {
                this._cleanup(false, i18n.getMessage("firmwareFlasherRestoreConnectionFailed"));
                return;
            }

            // Query FC version to check MSP CLI support
            await MSP.promise(MSPCodes.MSP_FC_VERSION);

            const fcVersion = fcStore.config.flightControllerVersion;
            // MIN_FC_VERSION_FOR_MSP_CLI is a flight-controller version (4.5.4), so it
            // must be compared against flightControllerVersion — NOT apiVersion (1.x.x).
            if (!isMspCliSupported()) {
                const message = i18n.getMessage("mspCliFirmwareTooOld", {
                    required: MIN_FC_VERSION_FOR_MSP_CLI,
                    current: fcVersion || "unknown",
                });
                gui_log(message);
                this._cleanup(false, message);
                return;
            }

            // Handshake OK — proceed to send CLI commands
            void this._sendCliCommands();
        } catch (error) {
            console.error("AutoRestore: MSP query failed:", error);
            // Only cleanup if not already cleaned up (guard against double cleanup)
            if (this._callback) {
                this._cleanup(false, i18n.getMessage("firmwareFlasherRestoreConnectionFailed"));
            }
        }
    }

    /**
     * Send one CLI line and resolve with its response lines, or with null after recording the
     * failure in `errors` and the log, so the batch carries on with the next line.
     */
    _sendCliCommand(command: string, errors: CliError[]): Promise<string[] | null> {
        return send(command).catch((error) => {
            const message = String(error?.message ?? error);
            errors.push({ command, error: message });
            gui_log(`CLI command failed: ${command} — ${message}`);
            return null;
        });
    }
    async _sendCliCommands() {
        const cliLines = this._cliLines!;
        const errors: CliError[] = [];

        try {
            for (const line of cliLines) {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith("#")) {
                    continue;
                }

                // `save` reboots the FC and persists the config. A `diff`/`dump` backup
                // ends with `save`, so it arrives here as a normal batch line.
                if (trimmed.toLowerCase() === "save") {
                    await this._finishWithSave(errors);
                    return;
                }

                // CLI commands must run one at a time, in backup order.
                const response = await this._sendCliCommand(trimmed, errors); // NOSONAR: sequential by design

                // Check for error lines in response
                if (response) {
                    const errorLines = parseErrors(response);
                    if (errorLines.length > 0) {
                        errors.push({ command: trimmed, error: errorLines.join("; ") });
                        gui_log(`CLI command failed: ${trimmed} — ${errorLines.join("; ")}`);
                    }
                }

                // Small delay between commands
                await new Promise((resolve) => setTimeout(resolve, 15)); // NOSONAR: deliberate pacing between sequential commands
            }

            // Backup did not contain a `save` line — persist explicitly.
            await this._finishWithSave(errors);
        } catch (error) {
            console.error("AutoRestore: CLI command execution failed:", error);
            this._cleanup(false, String(error));
        }
    }

    /**
     * Issue `save` and report whether the FC accepted it. A closed port is the reboot of an accepted
     * save. A refusal, a command that was not sent and a missing reply are failures. The FC refuses
     * the save when a line failed after the `batch start` of the backup.
     */
    async _finishWithSave(errors: CliError[]) {
        // Record skipped lines before save so this path and the save-reboot disconnect
        // path (handleDisconnect) report the same count.
        this._skipped = errors.length;
        if (errors.length > 0) {
            console.warn(`AutoRestore: ${errors.length} CLI error(s) before the save`, errors);
        }

        gui_log(i18n.getMessage("buttonSaving"));
        this._saving = true;
        let failure: string | null = null;
        try {
            failure = findCliError(await send("save", { timeoutMs: SAVE_COMMAND_TIMEOUT_MS }));
        } catch (error) {
            if (!isConnectionClosedError(error)) {
                // The error text of the CLI queue is not translated: it goes to the console only.
                console.error("AutoRestore: the save failed:", error);
                failure = i18n.getMessage("configurationSaveFailed");
            }
        }

        this._cleanup(failure === null, failure);
    }

    _cleanup(success: boolean, errorMsg: string | null) {
        // Guard against double-invocation (e.g. timeout + disconnect)
        if (!this._callback) {
            return;
        }
        const callback = this._callback;
        this._callback = null;
        this._saving = false;

        // The disconnect is async; _cleanup is not, so handle any rejection with
        // .catch() rather than a (useless) synchronous try/catch.
        this._lease?.disconnect().catch((error) => {
            console.error("AutoRestore: disconnect error:", error);
        });

        serial.removeEventListener("receive", this.boundHandleSerialReceive);
        serial.removeEventListener("disconnect", this.boundHandleDisconnect);

        MSP.clearListeners();
        MSP.disconnect_cleanup();
        useFlightControllerStore().resetState();

        removeTimeout(TIMEOUT_NAME);

        callback({ success, errors: errorMsg, skipped: this._skipped });
    }

    /** @param lease - the restore runs under this lease and does not take its own */
    async execute(lease: Lease, cliLines: string[], callback: AutoRestoreCallback) {
        if (!this.canAttemptConnection()) {
            callback({ success: false, errors: i18n.getMessage("firmwareFlasherRestoreConnectionFailed") });
            return;
        }

        this._cliLines = cliLines;
        this._lease = lease;
        this._callback = callback;
        this._saving = false;
        this._skipped = 0;

        // The board is already booted and the port is available when restore is invoked,
        // so connect directly — no need to wait for the port.
        const address = useDevicesStore().resolvedSelection();
        const baud = DEFAULT_BAUDS;

        if (!isConnectable(address)) {
            callback({ success: false, errors: i18n.getMessage("firmwareFlasherRestoreConnectionFailed") });
            return;
        }

        serial.addEventListener("disconnect", this.boundHandleDisconnect, { once: true });

        // The facade limits only the wait for a close, not the open of the transport. Limit the
        // open: at the end of the time, give up the open and end the restore. onConnect replaces
        // this timeout with the handshake timeout. An open that never ends must not hold execute().
        let giveUp!: () => void;
        const watchdogFired = new Promise<false>((resolve) => {
            giveUp = () => resolve(false);
        });
        addTimeout(
            TIMEOUT_NAME,
            () => {
                lease.cancelPendingOpen();
                giveUp();
                this._cleanup(false, i18n.getMessage("firmwareFlasherRestoreConnectionFailed"));
            },
            CONNECT_TIMEOUT_MS,
        );

        let opened = false;
        try {
            opened = await Promise.race([lease.connect(address, { baudRate: baud }), watchdogFired]);
        } catch (error) {
            console.error("AutoRestore: Connection exception:", error);
        }
        // A drop or the timeout during the open ended this restore.
        if (this._callback !== callback) {
            return;
        }
        if (opened) {
            void this.onConnect();
        } else {
            this._cleanup(false, i18n.getMessage("serialPortOpenFail"));
        }
    }
}

export default new AutoRestore();
