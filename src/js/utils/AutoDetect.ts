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
import MspHelper from "../msp/MSPHelper";
import MSP from "../msp";
import MSPCodes, { MSP2TextType } from "../msp/MSPCodes";
import semver from "semver";
import { API_VERSION_1_45, API_VERSION_1_46 } from "../data_storage";
import { serial } from "../serial";
import { getConnectionManager, type Lease } from "../connection_manager";
import { describeAddress, isConnectable, isListedAddress, type ConnectableAddress } from "../device_address";
import BuildApi from "../BuildApi";
import { useFlightControllerStore } from "../../stores/fc";
import { DEFAULT_BAUDS, useDevicesStore } from "../../stores/devices";
import { useConnectionStore } from "../../stores/connection";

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

let mspHelper: MspHelper | null = null;

/**
 * The longest time from the connect to the board information. The probe holds the operation
 * lease, so a probe that hangs (a connect event that does not come, an FC that does not answer)
 * must end, or the lease blocks tab changes and connects.
 */
const PROBE_TIMEOUT_MS = 15000;

/**
 * The longest time that the probe waits for its close before it ends the lease. A close can stall
 * (for example a native BLE disconnect). The transport still tracks that close: a new open on it
 * waits until the close ends, so the link state stays defined.
 */
const CLOSE_TIMEOUT_MS = 5000;

class AutoDetect {
    targetAvailable = false;
    cloudBuildOptions?: string[];
    cloudBuildKey?: string;
    private _boardOptions?: BoardTarget[] | null;
    private _onBoardDetected?: BoardDetectedCallback;
    /** The teardown of the current attempt, so the failure paths can't run it twice. */
    private _cleanup: Promise<void> | null = null;
    // The operation lease of the probe, from the connect to the end of teardown(). It also
    // identifies the probe: a continuation of an earlier probe sees a different lease (or none)
    // and does nothing, so it cannot end the current probe.
    private _lease: Lease | null = null;
    // The board information is in, and the probe closes the link on purpose.
    private _boardInfoRead = false;
    private _watchdog: ReturnType<typeof setTimeout> | null = null;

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
     * Whether the probe can open the selected device now.
     * @param address - the resolved selection
     */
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

    /**
     * A listed device must still be in its list. A manual target must not be empty.
     * @param address - the resolved selection
     */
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

        // A flash can start while the target list loads. The flash owns the link from its start,
        // also while it waits for the backup prompt, before it takes the lock. The probe must not
        // take the link then.
        if (useConnectionStore().flashingInProgress) {
            console.warn("Board probe refused: a flash is in progress");
            gui_log(i18n.getMessage("serialPortOpenFail"));
            return;
        }

        if (!this.canAttemptConnection(address)) {
            return;
        }

        // The probe owns the link while it runs, so that an automatic connect cannot open it too.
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
        let failed = false;
        try {
            // Register listeners just-in-time before connection attempt
            this._onBoardDetected = onBoardDetected;
            serial.addEventListener("connect", this.boundHandleConnect, { once: true });
            serial.addEventListener("disconnect", this.boundHandleDisconnect, { once: true });

            console.log("Connecting to serial port", describeAddress(address));
            gui_log(i18n.getMessage("firmwareFlasherDetectBoardQuery"));
            const result = await serial.connect(address, {
                baudRate: DEFAULT_BAUDS,
            });
            // Only an explicit false is a failure here. WebSocket resolves with no value and
            // reports the outcome through its connect event, which onConnect handles.
            failed = result === false;
        } catch (error) {
            console.error("Failed to connect:", error);
            failed = true;
        } finally {
            // A connect that returns after the watchdog ended this probe must not end a later one.
            if (failed && this.isCurrent(lease)) {
                await this.cleanup();
            }
        }
    }

    /** True while the probe that holds this lease is the current probe. */
    private isCurrent(lease: Lease | null): boolean {
        return lease !== null && this._lease === lease && !lease.released;
    }

    handleConnect(event: Event) {
        this.onConnect((event as CustomEvent).detail);
    }

    handleDisconnect(event: Event) {
        this.onClosed((event as CustomEvent).detail);
    }

    onClosed(result: unknown) {
        gui_log(i18n.getMessage(result ? "serialPortClosedOk" : "serialPortClosedFail"));

        // A close before the probe started its own teardown is a drop of the link: end the
        // probe, so that it does not hold the lease until the watchdog.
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

        // The board information is in: close the link and end the lease now. The board check
        // below can wait for the build server (a fetch with no timeout), and the lease blocks tab
        // changes, Connect and Flash while it is held.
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
            // An MSP request that times out or is cancelled ends the probe: close the port and end
            // the lease. Before, the rejection was not handled and the port stayed open. A
            // rejection caused by the end of the probe (the watchdog or a close) is ignored.
            const lease = this._lease;
            this.requestBoardInformation().catch((error) => {
                if (!this.isCurrent(lease)) {
                    return;
                }
                console.error("Board probe failed:", error);
                void this.cleanup();
            });
        } else {
            gui_log(i18n.getMessage("serialPortOpenFail"));
            void this.cleanup();
        }
    }

    private stopWatchdog(): void {
        if (this._watchdog !== null) {
            clearTimeout(this._watchdog);
            this._watchdog = null;
        }
    }

    cleanup(): Promise<void> {
        // A failed connect can be reported both by its return value and by the connect event.
        // Record the teardown before it starts: its disconnect can send the close event at once,
        // and onClosed must then see that the teardown runs.
        this._cleanup ??= Promise.resolve().then(() => this.teardown());
        return this._cleanup;
    }

    private async teardown() {
        // Give up an open that runs (the watchdog can end the probe during the open). An open
        // that completes later is closed by the facade, so the port does not stay held.
        serial.cancelPendingOpen();
        // Disconnect first, so the once-registered disconnect handler can fire
        let closeTimer: ReturnType<typeof setTimeout> | undefined;
        try {
            const closeTimedOut = new Promise<boolean>((resolve) => {
                closeTimer = setTimeout(() => resolve(true), CLOSE_TIMEOUT_MS);
            });
            if (await Promise.race([serial.disconnect().then(() => false), closeTimedOut])) {
                console.warn(`Board probe close did not end in ${CLOSE_TIMEOUT_MS} ms: the probe ends now`);
                // The close event did not come, so the once listener is still registered. Remove
                // it, or the close of a later link runs this probe's onClosed.
                serial.removeEventListener("disconnect", this.boundHandleDisconnect);
            }
        } catch (error) {
            // Log the error with context but continue to run cleanup
            console.error("Serial disconnection failed:", error);
        } finally {
            clearTimeout(closeTimer);
            // Remove event listeners using stored references (disconnect listener is once-registered and already removed)
            serial.removeEventListener("receive", this.boundHandleSerialReceive);
            serial.removeEventListener("connect", this.boundHandleConnect);
            // Do NOT remove disconnect listener, as it is once-registered and will be auto-removed

            // Clean up MSP listeners after disconnect (always run)
            MSP.clearListeners();
            MSP.disconnect_cleanup();

            this.stopWatchdog();
            this._lease?.release();
            this._lease = null;

            // Each probe that ends before the board information reports the failure once, here,
            // whatever ended it: the watchdog, an MSP failure, a failed connect or a drop.
            if (!this._boardInfoRead) {
                gui_log(i18n.getMessage("firmwareFlasherBoardVerificationFail"));
            }
        }
    }
}

export default new AutoDetect();
