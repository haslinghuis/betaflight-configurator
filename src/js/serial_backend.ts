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

/**
 * The MSP handshake, the virtual connect, the connection UI and the live data. The session
 * (connection_session.ts) opens and closes the link. The handshake calls back through the session
 * hooks, so this module does not import the session.
 */
import { i18n } from "./localization";
// NOTE: this is a circular dependency, needs investigating
import Features from "./Features";
import { mspHelper } from "./msp/MSPHelper";
import VirtualFC from "./VirtualFC";
import Beepers from "./Beepers";
import { type CONFIGURATION_PROBLEM_FLAGS, useFlightControllerStore } from "../stores/fc";
import MSP from "./msp";
import MSPCodes, { MSP2TextType } from "./msp/MSPCodes";
import PortUsage from "./port_usage";
import {
    API_VERSION_1_45,
    API_VERSION_1_46,
    API_VERSION_1_47,
    API_VERSION_ACCEPTED,
    API_VERSION_MAX_SUPPORTED,
} from "./data_storage";
import { bit_check } from "./bit";
import { have_sensor } from "./sensor_helpers";
import { gui_log } from "./gui_log";
import { updateTabList } from "./utils/updateTabList";
import { applyExpertMode } from "./utils/applyExpertMode";
import { get as getConfig } from "./ConfigStorage";
import { getTracking } from "./Analytics";
import semver from "semver";
import { SHA1 } from "crypto-es";
import BuildApi from "./BuildApi";

import { serial } from "./serial";
import { describeAddress } from "./device_address";
import { State as ConnPhase } from "./connection_state";
import { ispConnected } from "./utils/connection";
import { unmountVueTab } from "./vue_tab_mounter";
import { selectDefaultTabWhenConnected, switchTab } from "./tab_switch";
import { useConnectionStore } from "../stores/connection";
import { useDevicesStore } from "../stores/devices";
import { useDialogStore } from "../stores/dialog";
import { useAppInfoStore } from "../stores/appInfo";
import { readArmed } from "./msp/armedState";
import { isMspCancelled } from "./msp/mspErrors";
import { TABS } from "./tab_adapters";
import { addTimeout } from "./timers";
import { showCliPanel } from "./cli_panel";
import { isNativeShell } from "./utils/checkCompatibility";
import {
    allowedTabsForBuildOptions,
    DEFAULT_ALLOWED_FC_TABS_WHEN_CONNECTED,
    DEFAULT_ALLOWED_TABS_WHEN_DISCONNECTED,
    useNavigationStore,
} from "../stores/navigation";
import { getConnectionState } from "../stores/connectionInstances";

type ReadInfo = Parameters<typeof MSP.read>[0];

interface ReportedProblem {
    name: string;
    description: string;
}

const logHead = "[SERIAL-BACKEND]";

let connectionTimestamp: number | null = null;
let liveDataRefreshTimerId: ReturnType<typeof setInterval> | false = false;
// Changes on each open and each reset. A cancelled MSP request stops the handshake, but a step
// that waits for something else (an HTTP request) compares this value after the wait.
let handshakeAttempt = 0;
// The question that the handshake waits for. It closes with the handshake.
let handshakeQuestionId: number | null = null;

/** What the handshake asks of the session. */
export interface SessionHooks {
    /** Ends a connect attempt that failed (the open, or the handshake). */
    abort(messageKey?: string): void;
    startHandshakeTimeout(): void;
    /** Stops the handshake timeout: the handshake is done, or waits for the user. */
    stopHandshakeTimeout(): void;
    /** For example after a reset to custom defaults. */
    disconnect(): void;
    /** MSP.onTimeout: a request used all of its retries. */
    onLinkTimeout(): void;
    /** A CLI-only session does not open the tab that a reboot was going to open. */
    dropTabAfterReconnect(): void;
}

let session: SessionHooks | null = null;

function hooks(): SessionHooks {
    if (!session) {
        throw new Error("serial_backend: no handshake runs (no session hooks)");
    }
    return session;
}

export function isCliOnlyMode() {
    return getConfig("cliOnlyMode")?.cliOnlyMode === true;
}

function sendConfigTracking() {
    const fcStore = useFlightControllerStore();
    // It is set up before any connection.
    const tracking = getTracking();
    tracking?.sendEvent(tracking.EVENT_CATEGORIES.FLIGHT_CONTROLLER, "Loaded", {
        boardIdentifier: fcStore.config.boardIdentifier,
        targetName: fcStore.config.targetName,
        boardName: fcStore.config.boardName,
        hardware: fcStore.config.hardwareName,
        manufacturerId: fcStore.config.manufacturerId,
        apiVersion: fcStore.config.apiVersion,
        flightControllerVersion: fcStore.config.flightControllerVersion,
        flightControllerIdentifier: fcStore.config.flightControllerIdentifier,
        mcu: fcStore.config.targetName,
        // Only reached after MSP_UID succeeded (the handshake completed), which stores a hex
        // string (the number is VirtualFC's).
        deviceIdentifier: SHA1(fcStore.config.deviceIdentifier as string).toString(),
        buildKey: fcStore.config.buildKey,
    });
}

function isCliHotkey(e: KeyboardEvent): boolean {
    return e.code === "KeyI" && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
}

export function registerCliHotkey() {
    document.onkeydown = function (e) {
        if (!isCliHotkey(e)) {
            return;
        }
        const fcStore = useFlightControllerStore();
        if (
            serial.connected &&
            useNavigationStore().activeTab !== "cli" &&
            semver.gte(fcStore.config.apiVersion, API_VERSION_1_47)
        ) {
            showCliPanel();
        }
    };
}

// Helper to show/hide elements used across this module (extracted to avoid duplicate functions)
function hide(sel: string) {
    const el = document.querySelector<HTMLElement>(sel);
    if (el) {
        el.style.display = "none";
    }
}

function show(sel: string) {
    const el = document.querySelector<HTMLElement>(sel);
    if (!el) {
        return;
    }
    // Remove inline override; if CSS still hides it, restore the tag's default display
    el.style.removeProperty("display");
    if (globalThis.getComputedStyle(el).display === "none") {
        el.style.display = defaultDisplayForTag(el.tagName);
    }
}

const tagDisplayCache: Record<string, string> = {};
function defaultDisplayForTag(tag: string): string {
    if (tagDisplayCache[tag]) {
        return tagDisplayCache[tag];
    }
    const tmp = document.createElement(tag);
    document.body.appendChild(tmp);
    tagDisplayCache[tag] = globalThis.getComputedStyle(tmp).display || "block";
    tmp.remove();
    return tagDisplayCache[tag];
}
// Shared connection-scoped UI teardown, run by BOTH the intentional disconnect
// (finishClose) and the unexpected disconnect (finishUnexpectedDisconnect) paths so the
// two cannot drift. Deliberately scoped to the steps finishClose adds on top of
// resetConnection() — it must NOT repeat resetConnection's work (listeners,
// connectionValid/cli flags, live-data timer, devicePickerDisabled).
export function teardownConnectionUi() {
    const fcStore = useFlightControllerStore();
    MSP.disconnect_cleanup();
    PortUsage.reset();
    // To trigger the UI updates by Vue reset the state.
    fcStore.resetState();

    const connectionStore = useConnectionStore();
    const navigationStore = useNavigationStore();
    connectionStore.connectedTo = null;
    navigationStore.allowedTabs = [...DEFAULT_ALLOWED_TABS_WHEN_DISCONNECTED];

    // allowedTabs (set above) must already include "landing"/"firmware_flasher" before this,
    // or switchTab silently rejects the disconnected tab.
    const pendingTab = navigationStore.pendingTab;
    navigationStore.pendingTab = null;
    const target = pendingTab === "firmware_flasher" ? "firmware_flasher" : "landing";

    // Only unmount when actually leaving the current tab: a repeated teardown (disconnect
    // burst) already sits on the destination, and unmounting there blanks the content
    // while switchTab no-ops on the same tab or races an in-flight mount.
    if (navigationStore.activeTab !== target) {
        // Clear the active root-mounted tab before navigation selects the next one.
        try {
            unmountVueTab();
        } catch (e) {
            console.warn("unmountVueTab failed:", e);
        }
    }
    switchTab(target, { mode: "disconnected" });
}

/** The application part of a connection reset. The session resets its own part. */
export function resetApplication() {
    const connectionStore = useConnectionStore();
    clearLiveDataRefreshTimer();

    MSP.clearListeners();
    MSP.onTimeout = null;
    // Else the dead-link check of the next connection reads stale traffic.
    MSP.last_received_timestamp = null;

    // Always remove it: the selection can already be virtual.
    serial.removeEventListener("receive", read_serial_adapter);

    hide("#tabs ul.mode-connected");
    hide("#tabs ul.mode-connected-cli");
    show("#tabs ul.mode-disconnected");

    connectionStore.connectionValid = false;
    connectionStore.cliValid = false;
    connectionStore.cliActive = false;
    endHandshakeAttempt();
}

/** The handshake takes no more steps: a step that waits sees a stale attempt, and the question closes. */
export function endHandshakeAttempt() {
    handshakeAttempt++;
    if (handshakeQuestionId !== null) {
        useDialogStore().close(handshakeQuestionId);
        handshakeQuestionId = null;
    }
}

// The delay lets the Vue app mount before the copy to the global CONNECTION object.
function setConnectionTimestamp(value: number | null) {
    connectionTimestamp = value;
    setTimeout(() => {
        if (globalThis.vm?.CONNECTION) {
            globalThis.vm.CONNECTION.timestamp = connectionTimestamp;
        }
    }, 100);
}

export function clearConnectionTimestamp() {
    setConnectionTimestamp(null);
}

function openWarningDialog(message: string) {
    const dialogStore = useDialogStore();
    dialogStore.open(
        "InformationDialog",
        {
            title: i18n.getMessage("warningTitle"),
            text: message,
            confirmText: i18n.getMessage("close"),
        },
        {
            confirm: () => dialogStore.close(),
        },
    );
}

// Centralized helper: show version mismatch warning and switch to CLI
function showVersionMismatchAndCli(message: string) {
    openWarningDialog(message);
    connectCli();
}

/**
 * purpose of this is to bridge the old and new api
 * when serial events are handled.
 */
function read_serial_adapter(event: Event) {
    read_serial((event as CustomEvent<{ data: ReadInfo }>).detail.data);
}

/** @param openInfo - the detail of the "connect" event: false when the open failed */
export function onOpen(openInfo: unknown, hooksOfSession: SessionHooks) {
    session = hooksOfSession;
    handshakeAttempt++;
    const connectionStore = useConnectionStore();
    const fcStore = useFlightControllerStore();
    if (openInfo) {
        connectionStore.virtualMode = false;

        connectionStore.connectedTo = connectionStore.connectingTo;
        connectionStore.connectingTo = null;

        // The link is open; the MSP handshake begins now. CONNECTING ->
        // HANDSHAKING. Readiness (finishOpen/connectCli) advances to CONNECTED/CLI;
        // the bounded "connecting" timeout below dispatches FAIL on a stall.
        getConnectionState().setPhase(ConnPhase.HANDSHAKING);

        gui_log(i18n.getMessage("serialPortOpened", [describeAddress(connectionStore.connectedTo)]));

        // reset expert mode
        applyExpertMode(Boolean(getConfig("expertMode")?.expertMode), { persist: false });

        // serial adds event listener for selected connection type
        serial.removeEventListener("receive", read_serial_adapter);
        serial.addEventListener("receive", read_serial_adapter);

        hooks().startHandshakeTimeout();
        fcStore.resetState();
        MSP.listen(mspHelper.process_data.bind(mspHelper));
        MSP.onTimeout = () => hooksOfSession.onLinkTimeout();

        console.log(`${logHead} Requesting configuration data`);

        MSP.send_message(MSPCodes.MSP_API_VERSION, false, false, function () {
            gui_log(i18n.getMessage("apiVersionReceived", fcStore.config.apiVersion));

            // "0.0.0" is the uninitialised default (no valid version received), and any
            // unparseable string (e.g. "null.null.0" from a corrupt/truncated payload)
            // would make the semver.gte() below throw. Reject both robustly instead of
            // matching a specific garbage substring.
            if (fcStore.config.apiVersion === "0.0.0" || !semver.valid(fcStore.config.apiVersion)) {
                hooks().abort();
                return;
            }

            if (semver.gte(fcStore.config.apiVersion, API_VERSION_ACCEPTED)) {
                MSP.send_message(MSPCodes.MSP_FC_VARIANT, false, false, function () {
                    if (fcStore.config.flightControllerIdentifier === "BTFL") {
                        MSP.send_message(MSPCodes.MSP_FC_VERSION, false, false, function () {
                            gui_log(
                                i18n.getMessage("fcInfoReceived", [
                                    fcStore.config.flightControllerIdentifier,
                                    fcStore.config.flightControllerVersion,
                                ]),
                            );

                            MSP.send_message(MSPCodes.MSP_BUILD_INFO, false, false, function () {
                                gui_log(i18n.getMessage("buildInfoReceived", [fcStore.config.buildInfo]));

                                MSP.send_message(MSPCodes.MSP_BOARD_INFO, false, false, processBoardInfo);
                            });
                        });
                    } else {
                        showVersionMismatchAndCli(i18n.getMessage("firmwareTypeNotSupported", [API_VERSION_ACCEPTED]));
                    }
                });
            } else {
                showVersionMismatchAndCli(i18n.getMessage("firmwareUpgradeRequired"));
            }
        });
    } else {
        hooks().abort();
    }
}

/** The virtual FC needs no MSP handshake. */
export function onOpenVirtual(hooksOfSession: SessionHooks) {
    session = hooksOfSession;
    const fcStore = useFlightControllerStore();
    const connectionStore = useConnectionStore();
    connectionStore.connectedTo = connectionStore.connectingTo;
    connectionStore.connectingTo = null;

    // Readiness edge #3: virtual is ready immediately (no MSP chain) -> CONNECTED.
    getConnectionState().setPhase(ConnPhase.CONNECTED);

    connectionStore.connectionValid = true;
    connectionStore.virtualMode = true;
    const connectedTo = connectionStore.connectedTo;
    connectionStore.virtualApiVersion =
        connectedTo?.type === "virtual" ? connectedTo.apiVersion : useDevicesStore().virtualApiVersion;

    setConnectionTimestamp(Date.now());

    VirtualFC.setVirtualConfig();

    processBoardInfo();

    updateTabList(fcStore.features.features);
}

function processCustomDefaults() {
    const fcStore = useFlightControllerStore();
    if (
        bit_check(fcStore.config.targetCapabilities, fcStore.TARGET_CAPABILITIES_FLAGS.SUPPORTS_CUSTOM_DEFAULTS) &&
        bit_check(fcStore.config.targetCapabilities, fcStore.TARGET_CAPABILITIES_FLAGS.HAS_CUSTOM_DEFAULTS) &&
        fcStore.config.configurationState === fcStore.CONFIGURATION_STATES.DEFAULTS_BARE
    ) {
        const dialogStore = useDialogStore();
        const questionId = dialogStore.open(
            "YesNoDialog",
            {
                title: i18n.getMessage("noticeTitle"),
                text: i18n.getMessage("resetToCustomDefaultsDialog"),
                yesText: i18n.getMessage("resetToCustomDefaultsAccept"),
                noText: i18n.getMessage("cancel"),
            },
            {
                yes: () => {
                    dialogStore.close(questionId);

                    const buffer = [];
                    buffer.push(mspHelper.RESET_TYPES.CUSTOM_DEFAULTS);
                    MSP.send_message(MSPCodes.MSP_RESET_CONF, buffer, false);

                    addTimeout(
                        "disconnect",
                        function () {
                            hooks().disconnect();
                        },
                        0,
                    );
                },
                no: () => {
                    dialogStore.close(questionId);

                    hooks().startHandshakeTimeout();
                    void checkReportProblems();
                },
            },
        );
        handshakeQuestionId = questionId;

        hooks().stopHandshakeTimeout();
    } else {
        void checkReportProblems();
    }
}

function processBoardInfo() {
    const fcStore = useFlightControllerStore();
    gui_log(i18n.getMessage("boardInfoReceived", [fcStore.config.hardwareName, fcStore.config.boardVersion]));

    if (semver.gte(fcStore.config.apiVersion, API_VERSION_1_46)) {
        void checkReportProblems();
    } else {
        processCustomDefaults();
    }
}

function checkReportProblem(
    problemName: keyof typeof CONFIGURATION_PROBLEM_FLAGS,
    problems: ReportedProblem[],
): boolean {
    const fcStore = useFlightControllerStore();
    if (bit_check(fcStore.config.configurationProblems, fcStore.CONFIGURATION_PROBLEM_FLAGS[problemName])) {
        problems.push({ name: problemName, description: i18n.getMessage(`reportProblemsDialog${problemName}`) });
        return true;
    }
    return false;
}

async function checkReportProblems() {
    const fcStore = useFlightControllerStore();
    try {
        await MSP.promise(MSPCodes.MSP_STATUS);
    } catch (error) {
        // A cancel means that the attempt was aborted: stop the handshake.
        if (isMspCancelled(error)) {
            return;
        }
        console.error("Failed to request MSP_STATUS:", error);
    }

    let needsProblemReportingDialog = false;
    const problems: ReportedProblem[] = [];
    const apiVersionTooNew = semver.gt(fcStore.config.apiVersion, API_VERSION_MAX_SUPPORTED);

    // only check for more problems if we are not already aborting
    needsProblemReportingDialog =
        checkReportProblem("MOTOR_PROTOCOL_DISABLED", problems) || needsProblemReportingDialog;

    if (have_sensor(fcStore.config.activeSensors, "acc")) {
        needsProblemReportingDialog =
            checkReportProblem("ACC_NEEDS_CALIBRATION", problems) || needsProblemReportingDialog;
    }

    if (needsProblemReportingDialog) {
        const dialogStore = useDialogStore();
        dialogStore.open("ReportProblemsDialog", { problems }, { close: () => dialogStore.close() });
    }

    if (apiVersionTooNew) {
        const message = i18n.getMessage(
            isNativeShell() ? "firmwareApiVersionUnsupportedInstalled" : "firmwareApiVersionUnsupportedWeb",
            [useAppInfoStore().displayVersion, fcStore.config.flightControllerVersion],
        );
        openWarningDialog(message);
    }

    void processUid();
}

async function processBuildConfiguration() {
    const fcStore = useFlightControllerStore();
    const buildOptionsSupported = semver.gte(fcStore.config.apiVersion, API_VERSION_1_45);

    if (buildOptionsSupported) {
        // get build key from firmware
        try {
            await MSP.promise(MSPCodes.MSP2_GET_TEXT, mspHelper.crunch(MSPCodes.MSP2_GET_TEXT, MSP2TextType.BUILDKEY));
        } catch (error) {
            if (isMspCancelled(error)) {
                return;
            }
            console.error("Failed to request build key:", error);
        }
        gui_log(i18n.getMessage("buildKey", fcStore.config.buildKey));

        if (!(await requestCloudBuildOptions())) {
            return;
        }
    }

    await processCraftName();
}

/**
 * Gets the build options of the firmware from the cloud build server.
 * @returns false when the handshake is stale
 */
async function requestCloudBuildOptions(): Promise<boolean> {
    const fcStore = useFlightControllerStore();
    // firmware 1_45 or higher is required to support cloud build options
    // firmware 1_46 or higher retrieves build options from the flight controller
    if (
        fcStore.config.buildKey.length !== 32 ||
        !ispConnected() ||
        !semver.lt(fcStore.config.apiVersion, API_VERSION_1_46)
    ) {
        return true;
    }

    const buildApi = new BuildApi();
    const attempt = handshakeAttempt;
    let options;
    try {
        options = await buildApi.requestBuildOptions(fcStore.config.buildKey);
    } catch (error) {
        console.error("Failed to request build options: ", error);
    }
    // The link closed or opened again during the request: this handshake is stale.
    if (attempt !== handshakeAttempt) {
        return false;
    }
    if (options) {
        fcStore.config.buildOptions = options?.request?.options ?? [];
    }
    return true;
}

async function processUid() {
    const fcStore = useFlightControllerStore();
    try {
        await MSP.promise(MSPCodes.MSP_UID);
    } catch (error) {
        console.error("Failed to request MSP_UID:", error);
        return;
    }

    setConnectionTimestamp(Date.now());

    gui_log(i18n.getMessage("uniqueDeviceIdReceived", fcStore.config.deviceIdentifier));

    await processBuildConfiguration();
}

async function processCraftName() {
    const fcStore = useFlightControllerStore();
    try {
        if (semver.gte(fcStore.config.apiVersion, API_VERSION_1_45)) {
            await MSP.promise(
                MSPCodes.MSP2_GET_TEXT,
                mspHelper.crunch(MSPCodes.MSP2_GET_TEXT, MSP2TextType.CRAFT_NAME),
            );
        } else {
            await MSP.promise(MSPCodes.MSP_NAME);
        }
    } catch (error) {
        if (isMspCancelled(error)) {
            return;
        }
        console.error("Failed to request craft name:", error);
    }

    gui_log(
        i18n.getMessage(
            "craftNameReceived",
            semver.gte(fcStore.config.apiVersion, API_VERSION_1_45)
                ? [fcStore.config.craftName]
                : [fcStore.config.name],
        ),
    );

    if (semver.gte(fcStore.config.apiVersion, API_VERSION_1_45)) {
        try {
            await MSP.promise(
                MSPCodes.MSP2_GET_TEXT,
                mspHelper.crunch(MSPCodes.MSP2_GET_TEXT, MSP2TextType.PILOT_NAME),
            );
        } catch (error) {
            if (isMspCancelled(error)) {
                return;
            }
            console.error("Failed to request pilot name:", error);
        }
    }

    await disableArmingUnlessArmed();
}

/**
 * Disables arming for the MSP session, which makes the firmware disarm an armed craft. When the FC
 * is armed, or does not report its state, the user decides first.
 */
async function disableArmingUnlessArmed() {
    if (useConnectionStore().virtualMode) {
        mspHelper.disableArming(setRtc);
        return;
    }

    // A full timeout for the status read, so that a silent FC gives the question.
    hooks().stopHandshakeTimeout();
    hooks().startHandshakeTimeout();

    let questionKey: string | null = null;
    try {
        // The mode in the store dates from the start of the handshake, so read it again.
        if (await readArmed()) {
            questionKey = "connectArmedText";
        }
    } catch (error) {
        if (isMspCancelled(error)) {
            return;
        }
        console.error("Failed to read the armed state:", error);
        questionKey = "connectArmedStateUnknownText";
    }

    if (questionKey) {
        askToDisarm(questionKey);
    } else {
        mspHelper.disableArming(setRtc);
    }
}

function askToDisarm(textKey: string) {
    const attempt = handshakeAttempt;
    const dialogStore = useDialogStore();
    hooks().stopHandshakeTimeout();
    const questionId = dialogStore.open(
        "YesNoDialog",
        {
            title: i18n.getMessage("connectArmedTitle"),
            text: i18n.getMessage(textKey),
            yesText: i18n.getMessage("connectArmedConfirm"),
            noText: i18n.getMessage("disconnect"),
            destructive: true,
        },
        {
            yes: () => {
                dialogStore.close(questionId);
                // The link closed while the question was open: this handshake is stale.
                if (attempt !== handshakeAttempt) {
                    return;
                }
                hooks().startHandshakeTimeout();
                mspHelper.disableArming(setRtc);
            },
            no: () => {
                dialogStore.close(questionId);
                if (attempt === handshakeAttempt) {
                    hooks().disconnect();
                }
            },
        },
    );
    handshakeQuestionId = questionId;
}

function setRtc() {
    MSP.send_message(MSPCodes.MSP_SET_RTC, mspHelper.crunch(MSPCodes.MSP_SET_RTC), false, finishOpen);
}

function finishOpen() {
    const connectionStore = useConnectionStore();
    const fcStore = useFlightControllerStore();
    // Only a completed handshake is reported. A CLI-only session is reported too.
    sendConfigTracking();
    connectionStore.connectionValid = true;

    if (isCliOnlyMode()) {
        connectCli();
        return;
    }

    if (semver.gte(fcStore.config.apiVersion, API_VERSION_1_45) && fcStore.config.buildOptions.length) {
        useNavigationStore().allowedTabs = allowedTabsForBuildOptions(fcStore.config.buildOptions);
    } else {
        useNavigationStore().allowedTabs = [...DEFAULT_ALLOWED_FC_TABS_WHEN_CONNECTED];
    }

    onConnect();

    // Readiness edge #1: full MSP chain complete -> CONNECTED (FULLY_READY).
    getConnectionState().setPhase(ConnPhase.CONNECTED);

    selectDefaultTabWhenConnected();
}

function connectCli() {
    const connectionStore = useConnectionStore();
    connectionStore.connectionValid = true; // making it possible to open the CLI tab
    useNavigationStore().allowedTabs = ["cli"];

    MSP.clearListeners();
    MSP.disconnect_cleanup();

    onConnect();

    // Readiness edge #2: CLI-only / version-mismatch session -> CLI (CLI_ONLY).
    getConnectionState().setPhase(ConnPhase.CLI);

    // A CLI-only session never runs selectDefaultTabWhenConnected, so the tab a save-and-reboot
    // was heading for will not open here. Drop it, so a later full connect does not jump to it.
    hooks().dropTabAfterReconnect();

    switchTab("cli", { mode: "cli" });
}

function onConnect() {
    hooks().stopHandshakeTimeout();

    // A connection is now established: any pending save/reboot reconnect has completed.
    // Reaching a ready state (CONNECTED/CLI, dispatched right after this in
    // finishOpen/connectCli) leaves the reconnecting window, so selectActivePort()
    // resumes its normal fallback behavior automatically.

    hide("#tabs ul.mode-disconnected");
    show("#tabs ul.mode-connected-cli");

    // update tab visibility and initialize features/UI on connect
    updateTabVisibility();
    initFeaturesOnConnect();
}

// Update which tabs are visible based on the navigation store's allowedTabs and board type
function updateTabVisibility() {
    const fcStore = useFlightControllerStore();
    const connectedItems = document.querySelectorAll<HTMLElement>("#tabs ul.mode-connected li");
    for (const li of connectedItems) {
        const classes = new Set(li.className.split(/\s+/));
        let found = false;

        for (const value of useNavigationStore().allowedTabs) {
            const tabName = `tab_${value}`;
            if (classes.has(tabName)) {
                found = true;
                break;
            }
        }

        if (fcStore.config.boardType == 0 && classes.has("osd-required")) {
            found = false;
        }

        li.style.display = found ? "" : "none";
    }
}

// Initialize feature-related UI and fetch configs from the flight controller
function initFeaturesOnConnect() {
    const connectionStore = useConnectionStore();
    const fcStore = useFlightControllerStore();
    if (fcStore.config.flightControllerVersion !== "" && !isCliOnlyMode()) {
        if (!connectionStore.virtualMode && useDevicesStore().selected?.type !== "virtual") {
            fcStore.features.features = new Features(fcStore.config);
            fcStore.beepers.beepers = new Beepers(fcStore.config);
            fcStore.beepers.dshotBeaconConditions = new Beepers(fcStore.config, ["RX_LOST", "RX_SET"]);
        }

        show("#tabs ul.mode-connected");

        MSP.send_message(MSPCodes.MSP_FEATURE_CONFIG, false, false);
        MSP.send_message(MSPCodes.MSP_BATTERY_CONFIG, false, false);
        MSP.send_message(MSPCodes.MSP_BLACKBOX_CONFIG, false, false);
        MSP.send_message(MSPCodes.MSP_DATAFLASH_SUMMARY, false, false);
        MSP.send_message(MSPCodes.MSP_SDCARD_SUMMARY, false, false);

        if (fcStore.config.boardType === 0 || fcStore.config.boardType === 2) {
            startLiveDataRefreshTimer();
        }
    }
}

export function read_serial(info: ReadInfo) {
    const connectionStore = useConnectionStore();
    if (connectionStore.cliActive) {
        MSP.clearListeners();
        MSP.disconnect_cleanup();
        // CliTab.vue registers useCli's read here while the CLI tab is mounted.
        (TABS.cli?.read as ((readInfo: ReadInfo) => void) | undefined)?.(info);
    } else {
        MSP.read(info);
    }
}

// Request one live-data value. Returns false when the poll cycle should stop because the
// MSP queue was cleared out from under us — a tab switch (tab_switch_cleanup) or a
// disconnect settles the in-flight request with MspCancelledError. That is an expected
// lifecycle event for a background poller that outlives any single tab, so it is swallowed
// silently; genuine failures (timeout, CRC) are still logged and the cycle continues.
async function requestLiveData(code: number, name: string): Promise<boolean> {
    try {
        await MSP.promise(code);
        return true;
    } catch (error) {
        if (isMspCancelled(error)) {
            return false;
        }
        console.error(`Failed to request ${name}:`, error);
        return true;
    }
}

export async function update_sensor_status() {
    const fcStore = useFlightControllerStore();
    if (!(await requestLiveData(MSPCodes.MSP_ANALOG, "MSP_ANALOG"))) {
        return;
    }
    if (!(await requestLiveData(MSPCodes.MSP_BATTERY_STATE, "MSP_BATTERY_STATE"))) {
        return;
    }
    if (!(await requestLiveData(MSPCodes.MSP_BOXNAMES, "MSP_BOXNAMES"))) {
        return;
    }
    if (!(await requestLiveData(MSPCodes.MSP_STATUS_EX, "MSP_STATUS_EX"))) {
        return;
    }

    if (have_sensor(fcStore.config.activeSensors, "gps")) {
        await requestLiveData(MSPCodes.MSP_RAW_GPS, "MSP_RAW_GPS");
    }
}

async function update_live_status() {
    // Don't poll while a tab switch is tearing down the old tab and mounting the new one:
    // tab_switch_cleanup() clears the MSP queue, so a poll issued now would just be cancelled.
    // Skipping keeps the background poller from firing requests straight into that cleanup;
    // the interval resumes normally on the next tick once the switch has settled.
    if (useNavigationStore().tabSwitchInProgress) {
        return;
    }

    // Check if live data is paused via Pinia store
    const connectionStore = useConnectionStore();
    if (connectionStore.liveDataPaused) {
        return;
    }

    if (useNavigationStore().liveDataPolled) {
        await update_sensor_status();
    }
}

function clearLiveDataRefreshTimer() {
    if (liveDataRefreshTimerId) {
        clearInterval(liveDataRefreshTimerId);
        liveDataRefreshTimerId = false;
    }
}

function startLiveDataRefreshTimer() {
    // live data refresh
    clearLiveDataRefreshTimer();
    liveDataRefreshTimerId = setInterval(update_live_status, 250);
}
