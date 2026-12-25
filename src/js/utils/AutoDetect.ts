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
import MSPCodes, { MSP2TextType } from "../msp/MSPCodes";
import semver from "semver";
import { API_VERSION_1_45, API_VERSION_1_46 } from "../data_storage";
import { serial } from "../serial";
import type { Lease } from "../connection_manager";
import { describeAddress, isConnectable, isListedAddress, type ConnectableAddress } from "../device_address";
import BuildApi from "../BuildApi";
import { useFlightControllerStore } from "../../stores/fc";
import { DEFAULT_BAUDS, useDevicesStore } from "../../stores/devices";
import { getConnectionManager } from "../../stores/connectionInstances";

/**
 *
 * Auto-detect firmware flashed and return target
 *
 */

/** One entry of the build API's target list. */
interface BoardTarget {
    target: string;
}

/** Resolves truthy when the detected board is one the caller can build for. */
type BoardDetectedCallback = (boardName: string) => boolean | Promise<boolean>;

// The probe holds the operation lease, so a probe that hangs must end.
const PROBE_TIMEOUT_MS = 15000;

class AutoDetect {
    targetAvailable = false;
    cloudBuildOptions?: string[];
    cloudBuildKey?: string;
    private _boardOptions?: BoardTarget[] | null;
    private _onBoardDetected?: BoardDetectedCallback;
    /** The teardown of the current attempt, so the failure paths can't run it twice. */
    private _cleanup: Promise<void> | null = null;
    // Also identifies the probe: a continuation of an earlier probe sees a different lease.
    private _lease: Lease | null = null;
    // The board information is in, and the probe closes the link on purpose.
    private _boardInfoRead = false;
    private _watchdog: ReturnType<typeof setTimeout> | null = null;

    // Store bound event handlers to make removal more reliable
    readonly boundHandleDisconnect = this.handleDisconnect.bind(this);
    readonly boundHandleSerialReceive = this.handleSerialReceive.bind(this);

    handleSerialReceive(event: Event) {
        MSP.read((event as CustomEvent).detail);
    }

    async loadTargetsIfNeeded(): Promise<boolean> {
        if (this._boardOptions && Array.isArray(this._boardOptions) && this._boardOptions.length > 0) {
            return true;
        }

        try {
            const buildApi = new BuildApi();
            this._boardOptions = await buildApi.loadTargets();
            return true;
        } catch (e) {
            console.error("Failed to load targets:", e);
            gui_log(i18n.getMessage("firmwareFlasherNoTargetsLoaded"));
            return false;
        }
    }

    canAttemptConnection(address: ConnectableAddress): boolean {
        if (!this.isAvailable(address)) {
            gui_log(i18n.getMessage("firmwareFlasherNoValidPort"));
            return false;
        }

        if (!this._boardOptions || this._boardOptions.length === 0) {
            gui_log(i18n.getMessage("firmwareFlasherNoTargetsLoaded"));
            return false;
        }

        if (serial.connected || serial.connectionId) {
            console.warn("Attempting to connect while there still is a connection", serial.connected);
            gui_log(i18n.getMessage("serialPortOpenFail"));
            return false;
        }

        return true;
    }

    private isAvailable(address: ConnectableAddress): boolean {
        if (isListedAddress(address)) {
            return !!useDevicesStore().findDevice(address);
        }
        return address.type !== "manual" || address.target.trim() !== "";
    }

    async verifyBoard(onBoardDetected: BoardDetectedCallback): Promise<void> {
        const address = useDevicesStore().resolvedSelection();
        // Nothing selected, virtual mode or a DFU device: there is no board to ask over MSP.
        if (!isConnectable(address) || address.type === "virtual") {
            return;
        }

        const targetsLoaded = await this.loadTargetsIfNeeded();
        if (!targetsLoaded) {
            return;
        }

        if (!this.canAttemptConnection(address)) {
            return;
        }

        const lease = getConnectionManager().acquireOperation("AutoDetect");
        if (!lease) {
            console.warn(
                `Board probe refused: "${getConnectionManager().operation?.owner ?? "session"}" holds the link`,
            );
            gui_log(i18n.getMessage("serialPortOpenFail"));
            return;
        }
        this._lease = lease;
        this._boardInfoRead = false;
        this._watchdog = setTimeout(() => {
            this._watchdog = null;
            console.warn(`Board probe timed out after ${PROBE_TIMEOUT_MS} ms`);
            void this.cleanup();
        }, PROBE_TIMEOUT_MS);

        this._cleanup = null;
        this._onBoardDetected = onBoardDetected;
        serial.addEventListener("disconnect", this.boundHandleDisconnect, { once: true });

        console.log("Connecting to serial port", describeAddress(address));
        gui_log(i18n.getMessage("firmwareFlasherDetectBoardQuery"));
        let opened = false;
        try {
            opened = await lease.connect(address, { baudRate: DEFAULT_BAUDS });
        } catch (error) {
            console.error("Failed to connect:", error);
        }
        // A connect that returns after the watchdog ended this probe must not end a later one.
        if (!this.isCurrent(lease)) {
            return;
        }
        if (opened) {
            this.startProbe(lease);
        } else {
            gui_log(i18n.getMessage("serialPortOpenFail"));
            await this.cleanup();
        }
    }

    private isCurrent(lease: Lease | null): boolean {
        return lease !== null && this._lease === lease && !lease.released;
    }

    handleDisconnect(event: Event) {
        this.onClosed((event as CustomEvent).detail);
    }

    onClosed(result: unknown) {
        gui_log(i18n.getMessage(result ? "serialPortClosedOk" : "serialPortClosedFail"));

        // A close before the teardown is a drop of the link.
        if (this._cleanup === null) {
            void this.cleanup();
        }
    }

    async onFinishClose() {
        // A probe that the watchdog ended can still get its board information. Ignore it.
        if (!this.isCurrent(this._lease)) {
            return;
        }
        const fcStore = useFlightControllerStore();
        const board = fcStore.config.boardName;
        const onBoardDetected = this._onBoardDetected;

        // End the lease now: the board check below can wait for the build server (no timeout),
        // and the lease blocks tab changes, Connect and Flash.
        this._boardInfoRead = true;
        await this.cleanup();

        let found = false;
        if (board && typeof onBoardDetected === "function") {
            // The firmware flasher's callback is async; settle it before reporting, or a pending
            // Promise counts as a match.
            try {
                found = await onBoardDetected(board);
            } catch (error) {
                console.error("Board detection callback failed:", error);
            }
        } else if (board && this._boardOptions) {
            // fallback: just check if board exists in loaded targets
            found = this._boardOptions.some((b) => b.target === board);
        }
        this.targetAvailable = found;
        gui_log(
            i18n.getMessage(
                this.targetAvailable
                    ? "firmwareFlasherBoardVerificationSuccess"
                    : "firmwareFlasherBoardVerficationTargetNotAvailable",
                { boardName: board },
            ),
        );
    }

    async getBoardInfo() {
        const fcStore = useFlightControllerStore();
        await MSP.promise(MSPCodes.MSP_BOARD_INFO);
        if (semver.gte(fcStore.config.apiVersion, API_VERSION_1_46)) {
            this.cloudBuildOptions = fcStore.config.buildOptions;
        }
        await this.onFinishClose();
    }

    async getBuildInfo() {
        const fcStore = useFlightControllerStore();
        if (
            semver.gte(fcStore.config.apiVersion, API_VERSION_1_45) &&
            fcStore.config.flightControllerIdentifier === "BTFL"
        ) {
            await MSP.promise(MSPCodes.MSP2_GET_TEXT, mspHelper.crunch(MSPCodes.MSP2_GET_TEXT, MSP2TextType.BUILDKEY));
            await MSP.promise(
                MSPCodes.MSP2_GET_TEXT,
                mspHelper.crunch(MSPCodes.MSP2_GET_TEXT, MSP2TextType.CRAFT_NAME),
            );
            await MSP.promise(MSPCodes.MSP_BUILD_INFO);

            // store the build key locally if needed
            this.cloudBuildKey = fcStore.config.buildKey;
        }
        await this.getBoardInfo();
    }

    async requestBoardInformation() {
        const fcStore = useFlightControllerStore();
        await MSP.promise(MSPCodes.MSP_API_VERSION);
        gui_log(i18n.getMessage("apiVersionReceived", fcStore.config.apiVersion));

        if (fcStore.config.apiVersion.includes("null") || semver.lt(fcStore.config.apiVersion, "1.39.0")) {
            // auto-detect is not supported
            await this.onFinishClose();
        } else {
            await MSP.promise(MSPCodes.MSP_FC_VARIANT);
            await this.getBuildInfo();
        }
    }

    private startProbe(lease: Lease) {
        serial.removeEventListener("receive", this.boundHandleSerialReceive);
        serial.addEventListener("receive", this.boundHandleSerialReceive);

        MSP.listen(mspHelper.process_data.bind(mspHelper));
        // An MSP request that fails ends the probe. Ignore a failure that the end of the probe caused.
        this.requestBoardInformation().catch((error) => {
            if (!this.isCurrent(lease)) {
                return;
            }
            console.error("Board probe failed:", error);
            void this.cleanup();
        });
    }

    private stopWatchdog(): void {
        if (this._watchdog !== null) {
            clearTimeout(this._watchdog);
            this._watchdog = null;
        }
    }

    cleanup(): Promise<void> {
        // Set before the teardown starts: its disconnect can send the close event at once.
        this._cleanup ??= Promise.resolve().then(() => this.teardown());
        return this._cleanup;
    }

    private teardown(): void {
        const lease = this._lease;
        // The watchdog can end the probe during the open.
        lease?.cancelPendingOpen();
        // Do not wait for the close: the next open of the transport waits for it.
        lease?.disconnect().catch((error: unknown) => console.error("Serial disconnection failed:", error));

        serial.removeEventListener("receive", this.boundHandleSerialReceive);
        serial.removeEventListener("disconnect", this.boundHandleDisconnect);
        MSP.clearListeners();
        MSP.disconnect_cleanup();

        this.stopWatchdog();
        this._lease?.release();
        this._lease = null;

        // Report the failure once, whatever ended the probe.
        if (!this._boardInfoRead) {
            gui_log(i18n.getMessage("firmwareFlasherBoardVerificationFail"));
        }
    }
}

export default new AutoDetect();
