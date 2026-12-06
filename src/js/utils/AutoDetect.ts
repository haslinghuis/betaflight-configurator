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

import DeviceHandler from "../device_handler";
import { gui_log } from "../gui_log";
import { i18n } from "../localization";
import MspHelper from "../msp/MSPHelper";
import MSP from "../msp";
import MSPCodes, { MSP2TextType } from "../msp/MSPCodes";
import semver from "semver";
import { API_VERSION_1_45, API_VERSION_1_46 } from "../data_storage";
import { serial } from "../serial";
import BuildApi from "../BuildApi";
import { useFlightControllerStore } from "../../stores/fc";
import { useDevicesStore, type DeviceType } from "../../stores/devices";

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

// The device lists whose entries answer MSP. "usb" is a board in DFU mode.
const MSP_DEVICE_TYPES: readonly DeviceType[] = ["serial", "bluetooth", "tcp"];

let mspHelper: MspHelper | null = null;

class AutoDetect {
    targetAvailable = false;
    cloudBuildOptions?: string[];
    cloudBuildKey?: string;
    private _boardOptions?: BoardTarget[] | null;
    private _onBoardDetected?: BoardDetectedCallback;
    /** The teardown of the current attempt, so the failure paths can't run it twice. */
    private _cleanup: Promise<void> | null = null;

    // Store bound event handlers to make removal more reliable
    readonly boundHandleConnect = this.handleConnect.bind(this);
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

    /**
     * The address verifyBoard() opens. The manual entry stands for the address typed into it, as
     * in serial_backend. Any other selection must be a listed device that speaks MSP: a serial,
     * Bluetooth or bridge port. A board in DFU mode has no MSP to ask.
     * @returns the address, or null when the selection is nothing to connect to
     */
    private connectTarget(): string | null {
        const { selectedDevice, portOverride } = DeviceHandler.devicePicker;
        if (selectedDevice === "manual") {
            return portOverride || null;
        }
        return useDevicesStore().findByPath(selectedDevice, MSP_DEVICE_TYPES) ? selectedDevice : null;
    }

    canAttemptConnection(): boolean {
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

    async verifyBoard(onBoardDetected: BoardDetectedCallback): Promise<void> {
        if (DeviceHandler.devicePicker.selectedDevice.startsWith("virtual")) {
            return;
        }

        const targetsLoaded = await this.loadTargetsIfNeeded();
        if (!targetsLoaded) {
            return;
        }

        const port = this.connectTarget();
        if (!port) {
            gui_log(i18n.getMessage("firmwareFlasherNoValidPort"));
            return;
        }

        if (!this.canAttemptConnection()) {
            return;
        }

        this._cleanup = null;
        let failed = false;
        try {
            // Register listeners just-in-time before connection attempt
            this._onBoardDetected = onBoardDetected;
            serial.addEventListener("connect", this.boundHandleConnect, { once: true });
            serial.addEventListener("disconnect", this.boundHandleDisconnect, { once: true });

            console.log("Connecting to serial port", port);
            gui_log(i18n.getMessage("firmwareFlasherDetectBoardQuery"));
            const result = await serial.connect(port, {
                baudRate: DeviceHandler.devicePicker.selectedBauds || 115200,
            });
            // Only an explicit false is a failure here. WebSocket resolves with no value and
            // reports the outcome through its connect event, which onConnect handles.
            failed = result === false;
        } catch (error) {
            console.error("Failed to connect:", error);
            failed = true;
        } finally {
            if (failed) {
                void this.cleanup();
            }
        }
    }

    handleConnect(event: Event) {
        this.onConnect((event as CustomEvent).detail);
    }

    handleDisconnect(event: Event) {
        this.onClosed((event as CustomEvent).detail);
    }

    onClosed(result: unknown) {
        gui_log(i18n.getMessage(result ? "serialPortClosedOk" : "serialPortClosedFail"));

        if (!this.targetAvailable) {
            gui_log(i18n.getMessage("firmwareFlasherBoardVerificationFail"));
        }
    }

    async onFinishClose() {
        const fcStore = useFlightControllerStore();
        const board = fcStore.config.boardName;
        let found = false;
        if (board && typeof this._onBoardDetected === "function") {
            // The firmware flasher's callback is async; settle it before reporting, or a pending
            // Promise counts as a match. Settle it before cleanup too: onClosed reads targetAvailable.
            try {
                found = await this._onBoardDetected(board);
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
        void this.cleanup();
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
            await MSP.promise(MSPCodes.MSP2_GET_TEXT, mspHelper!.crunch(MSPCodes.MSP2_GET_TEXT, MSP2TextType.BUILDKEY));
            await MSP.promise(
                MSPCodes.MSP2_GET_TEXT,
                mspHelper!.crunch(MSPCodes.MSP2_GET_TEXT, MSP2TextType.CRAFT_NAME),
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

    onConnect(openInfo: unknown) {
        if (openInfo) {
            serial.removeEventListener("receive", this.boundHandleSerialReceive);
            serial.addEventListener("receive", this.boundHandleSerialReceive);

            mspHelper = new MspHelper();
            MSP.listen(mspHelper.process_data.bind(mspHelper));
            void this.requestBoardInformation();
        } else {
            gui_log(i18n.getMessage("serialPortOpenFail"));
            void this.cleanup();
        }
    }

    cleanup(): Promise<void> {
        // A failed connect can be reported both by its return value and by the connect event.
        this._cleanup ??= this.teardown();
        return this._cleanup;
    }

    private async teardown() {
        // Disconnect first, so the once-registered disconnect handler can fire
        try {
            await serial.disconnect();
        } catch (error) {
            // Log the error with context but continue to run cleanup
            console.error("Serial disconnection failed:", error);
        } finally {
            // Remove event listeners using stored references (disconnect listener is once-registered and already removed)
            serial.removeEventListener("receive", this.boundHandleSerialReceive);
            serial.removeEventListener("connect", this.boundHandleConnect);
            // Do NOT remove disconnect listener, as it is once-registered and will be auto-removed

            // Clean up MSP listeners after disconnect (always run)
            MSP.clearListeners();
            MSP.disconnect_cleanup();
        }
    }
}

export default new AutoDetect();
