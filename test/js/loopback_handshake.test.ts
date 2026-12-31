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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { stubWebDeviceApis } from "./webDeviceApis";

// The loopback takes the facade's serial slot. The facade, MSP, MSPHelper and serial_backend are real.
vi.mock("../../src/js/protocols/WebSerial", async () => ({
    default: (await import("./loopbackFc")).LoopbackFc,
}));
// Opening the default tab mounts Vue tabs, which is not under test here.
vi.mock("../../src/js/tab_switch", () => ({
    selectDefaultTabWhenConnected: vi.fn(),
    switchTab: vi.fn(),
}));

// The browser registry makes the serial slot only where Web Serial exists.
stubWebDeviceApis("serial");

const { LoopbackFc } = await import("./loopbackFc");
const { serial } = await import("../../src/js/serial");
const { connectDisconnect, disconnect } = await import("../../src/js/connection_session");
const { default: MSP } = await import("../../src/js/msp");
const { default: MSPCodes } = await import("../../src/js/msp/MSPCodes");
const { getConnectionState } = await import("../../src/stores/connectionInstances");
const { State } = await import("../../src/js/connection_state");
const { useConnectionStore } = await import("../../src/stores/connection");
const { useDevicesStore } = await import("../../src/stores/devices");
const { useFlightControllerStore } = await import("../../src/stores/fc");
const { useAppInfoStore } = await import("../../src/stores/appInfo");
const { API_VERSION_MAX_SUPPORTED } = await import("../../src/js/data_storage");
const { i18n } = await import("../../src/js/localization");
const { removeTimeout } = await import("../../src/js/timers");
const { useDialogStore } = await import("../../src/stores/dialog");

const LOOPBACK = { type: "serial", id: "loopback_1" } as const;

function loopback() {
    const fc = LoopbackFc.last;
    if (!fc) {
        throw new Error("the facade did not make a loopback transport");
    }
    return fc;
}

beforeEach(() => {
    vi.spyOn(i18n, "getMessage").mockImplementation((key: string) => key);
    setActivePinia(createPinia());
    const devices = useDevicesStore();
    devices.setDevices("serial", [{ path: LOOPBACK.id, displayName: "Loopback FC" }]);
    devices.select(LOOPBACK);
    loopback().reset();
});

afterEach(async () => {
    await serial.disconnect();
    MSP.clearListeners();
    MSP.disconnect_cleanup();
    getConnectionState().shutdown();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe("loopback mock FC", () => {
    it("completes the serial_backend handshake through the facade", async () => {
        connectDisconnect();

        const connection = useConnectionStore();
        await vi.waitFor(() => expect(connection.connectionValid).toBe(true), { timeout: 2000 });

        expect(serial.connected).toBe(true);
        expect(serial.protocol).toBe("serial");
        expect(serial.connectionId).toBe(LOOPBACK.id);
        expect(connection.connectedTo).toEqual(LOOPBACK);
        expect(getConnectionState().state).toBe(State.CONNECTED);

        const fc = useFlightControllerStore();
        expect(fc.config.apiVersion).toBe("1.47.0");
        expect(fc.config.flightControllerIdentifier).toBe("BTFL");
        expect(fc.config.flightControllerVersion).toBe("4.5.0");
        expect(fc.config.boardIdentifier).toBe("S405");
        expect(fc.config.targetName).toBe("STM32F405");
        expect(fc.config.craftName).toBe("loopback");
        expect(fc.config.deviceIdentifier).toBe("111111112222222233333333");

        // The handshake order, up to the step that marks the connection valid.
        const codes = loopback().requestCodes;
        const handshake = [
            MSPCodes.MSP_API_VERSION,
            MSPCodes.MSP_FC_VARIANT,
            MSPCodes.MSP_FC_VERSION,
            MSPCodes.MSP_BUILD_INFO,
            MSPCodes.MSP_BOARD_INFO,
            MSPCodes.MSP_STATUS,
            MSPCodes.MSP_UID,
            MSPCodes.MSP2_GET_TEXT, // build key
            MSPCodes.MSP2_GET_TEXT, // craft name
            MSPCodes.MSP2_GET_TEXT, // pilot name
            MSPCodes.MSP_STATUS, // the armed state
            MSPCodes.MSP_SET_ARMING_DISABLED,
            MSPCodes.MSP_SET_RTC,
        ];
        expect(codes.slice(0, handshake.length)).toEqual(handshake);
    });

    async function expectUnsupportedApiWarning(messageKey: string) {
        const [major, minor] = API_VERSION_MAX_SUPPORTED.split(".").map(Number);
        loopback().overrides.set(MSPCodes.MSP_API_VERSION, () => [0, major, minor + 1]);

        connectDisconnect();

        await vi.waitFor(
            () => expect(useDialogStore().activeDialog?.type).toBe("InformationDialog"),
            { timeout: 2000 },
        );
        await vi.waitFor(() => expect(getConnectionState().state).toBe(State.CONNECTED), { timeout: 2000 });
        expect(useConnectionStore().connectionValid).toBe(true);

        const dialogs = useDialogStore();
        expect(dialogs.activeDialog?.type).toBe("InformationDialog");
        expect(dialogs.dialogs.some(({ type }) => type === "ReportProblemsDialog")).toBe(false);
        const dialog = dialogs.activeDialog;
        expect(dialog?.props.text).toBe(messageKey);
        expect(i18n.getMessage).toHaveBeenCalledWith(messageKey, [
            useAppInfoStore().displayVersion,
            "4.5.0",
        ]);
    }

    it("shows web update guidance when the FC MSP API is newer than supported", async () => {
        await expectUnsupportedApiWarning("firmwareApiVersionUnsupportedWeb");
    });

    it("shows installed-app update guidance when the FC MSP API is newer than supported", async () => {
        vi.stubGlobal("__TAURI_INTERNALS__", {});
        await expectUnsupportedApiWarning("firmwareApiVersionUnsupportedInstalled");
    });

    it("shows web update guidance in an embedded browser deployment", async () => {
        document.head.insertAdjacentHTML("beforeend", '<meta name="bf-transport" content="websocket">');
        try {
            await expectUnsupportedApiWarning("firmwareApiVersionUnsupportedWeb");
        } finally {
            document.querySelector('meta[name="bf-transport"]')?.remove();
        }
    });

    it("copies the connection timestamp to the global CONNECTION object, and clears it on disconnect", async () => {
        const vm = { CONNECTION: { timestamp: null as number | null } };
        (globalThis as unknown as { vm: typeof vm }).vm = vm;
        try {
            connectDisconnect();
            await vi.waitFor(() => expect(vm.CONNECTION.timestamp).toEqual(expect.any(Number)), { timeout: 2000 });

            await serial.disconnect();
            await vi.waitFor(() => expect(vm.CONNECTION.timestamp).toBeNull(), { timeout: 2000 });
        } finally {
            delete (globalThis as unknown as { vm?: typeof vm }).vm;
        }
    });

    it("finishes a disconnect when the FC does not answer the arming release", async () => {
        connectDisconnect();
        await vi.waitFor(() => expect(useConnectionStore().connectionValid).toBe(true), { timeout: 2000 });
        expect(useFlightControllerStore().config.armingDisabled).toBe(true); // set by the handshake

        // The FC stops answering MSP_SET_ARMING_DISABLED. The close starts after the retry time.
        loopback().overrides.set(MSPCodes.MSP_SET_ARMING_DISABLED, () => null);
        connectDisconnect();

        await vi.waitFor(() => expect(serial.connected).toBe(false), { timeout: 3 * MSP.TIMEOUT + 2000 });
        expect(useDevicesStore().pickerDisabled).toBe(false);
    }, 10000);

    it("does not continue the handshake when the link drops while arming is disabled", async () => {
        // The FC does not answer MSP_SET_ARMING_DISABLED, so the handshake waits for it.
        loopback().overrides.set(MSPCodes.MSP_SET_ARMING_DISABLED, () => null);
        connectDisconnect();
        await vi.waitFor(() => expect(loopback().requestCodes).toContain(MSPCodes.MSP_SET_ARMING_DISABLED));

        await serial.disconnect(); // the link drops: the teardown cancels the request
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(useConnectionStore().connectionValid).toBe(false);
        expect(getConnectionState().state).not.toBe(State.CONNECTED);
        expect(loopback().requestCodes).not.toContain(MSPCodes.MSP_SET_RTC);
    });

    it("closes the link when the handshake is rejected, so the next connect completes", async () => {
        loopback().overrides.set(MSPCodes.MSP_API_VERSION, () => []);
        connectDisconnect();
        await vi.waitFor(() => expect(getConnectionState().state).toBe(State.FAILED));
        expect(useConnectionStore().connectedTo).toBeNull();
        expect(loopback().requestCodes).toEqual([MSPCodes.MSP_API_VERSION]);

        await vi.waitFor(() => expect(serial.connected).toBe(false));
        expect(getConnectionState().linkOpen).toBe(false);

        // The FC now answers correctly. A second attempt opens the port again and completes.
        loopback().overrides.clear();
        connectDisconnect();

        const connection = useConnectionStore();
        await vi.waitFor(() => expect(connection.connectionValid).toBe(true), { timeout: 2000 });
        expect(getConnectionState().state).toBe(State.CONNECTED);
    });

    it("starts a connect made during the close of a rejected link only after the close", async () => {
        const fc = loopback();
        const events: string[] = [];
        const onConnect = () => events.push("connect");
        const onDisconnect = () => events.push("disconnect");
        const releaseClose = fc.holdClose();
        try {
            fc.overrides.set(MSPCodes.MSP_API_VERSION, () => []);
            connectDisconnect();
            await vi.waitFor(() => expect(getConnectionState().state).toBe(State.FAILED));
            await vi.waitFor(() => expect(fc.closing).toBe(true));

            // Record the link events from here on.
            fc.addEventListener("connect", onConnect);
            fc.addEventListener("disconnect", onDisconnect);

            // The close is pending. Connect again at once.
            fc.overrides.clear();
            connectDisconnect();
            await new Promise((resolve) => setTimeout(resolve, 0));

            // The open waits for the close: no connect event yet.
            expect(fc.closing).toBe(true);
            expect(events).toEqual([]);

            releaseClose();

            const connection = useConnectionStore();
            await vi.waitFor(() => expect(connection.connectionValid).toBe(true), { timeout: 2000 });
            expect(events).toEqual(["disconnect", "connect"]);
            expect(getConnectionState().state).toBe(State.CONNECTED);
            expect(serial.connected).toBe(true);
        } finally {
            // A failed step must not leave the close held for the next test.
            releaseClose();
            fc.removeEventListener("connect", onConnect);
            fc.removeEventListener("disconnect", onDisconnect);
        }
    });
});

describe("arming guard on connect", () => {
    const ANGLE_AND_HORIZON = 0b110;
    const ARMED = 1;

    const status = (mode: number) => [125, 0, 0, 0, 0, 0, mode, 0, 0, 0, 0];

    /** The first status read belongs to the problem report. `last` answers the read before arming is disabled. */
    function answerStatus(last: number[] | null) {
        let reads = 0;
        loopback().overrides.set(MSPCodes.MSP_STATUS, () => (++reads === 1 ? status(0) : last));
    }

    // A first byte of 1 makes the FC disarm. The disconnect sends 0, which only allows arming again.
    const disarmSent = () =>
        loopback().requests.some(({ code, payload }) => code === MSPCodes.MSP_SET_ARMING_DISABLED && payload[0] === 1);

    const statusReads = () => loopback().requestCodes.filter((code) => code === MSPCodes.MSP_STATUS).length;
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

    async function connectToQuestion(timeout = 2000) {
        connectDisconnect();
        const dialogs = useDialogStore();
        await vi.waitFor(() => expect(dialogs.activeDialog?.type).toBe("YesNoDialog"), { timeout });
        const { props, listeners } = dialogs.activeDialog!;
        return { props, listeners: listeners as unknown as { yes: () => void; no: () => void } };
    }

    it("asks nothing when the FC is disarmed with other modes active", async () => {
        answerStatus(status(ANGLE_AND_HORIZON));
        connectDisconnect();

        await vi.waitFor(() => expect(useConnectionStore().connectionValid).toBe(true), { timeout: 2000 });
        expect(useDialogStore().activeDialog).toBeNull();
        expect(disarmSent()).toBe(true);
    });

    it("disables arming on an armed FC only after the user confirms", async () => {
        answerStatus(status(ARMED));
        const { props, listeners } = await connectToQuestion();

        expect(props.text).toBe("connectArmedText");
        expect(props.destructive).toBe(true);
        expect(disarmSent()).toBe(false);

        listeners.yes();

        await vi.waitFor(() => expect(useConnectionStore().connectionValid).toBe(true), { timeout: 2000 });
        expect(disarmSent()).toBe(true);
        expect(useDialogStore().activeDialog).toBeNull();
    });

    it("closes the link and leaves arming alone when the user declines", async () => {
        answerStatus(status(ARMED));
        const { listeners } = await connectToQuestion();

        listeners.no();

        await vi.waitFor(() => expect(serial.connected).toBe(false), { timeout: 2000 });
        expect(disarmSent()).toBe(false);
        expect(useConnectionStore().connectionValid).toBe(false);
        expect(useDialogStore().activeDialog).toBeNull();
    });

    it("asks when the FC does not report its state", async () => {
        answerStatus(null);
        const { props } = await connectToQuestion(3 * MSP.TIMEOUT + 2000);

        expect(props.text).toBe("connectArmedStateUnknownText");
        expect(disarmSent()).toBe(false);
    }, 10000);

    // The reply ends the request, but the store keeps the mode of the first read: disarmed.
    it("asks when the FC refuses to report its state", async () => {
        let reads = 0;
        loopback().overrides.set(MSPCodes.MSP_STATUS, () => {
            if (++reads === 2) {
                loopback().refused.add(MSPCodes.MSP_STATUS);
            }
            return status(0);
        });
        const { props } = await connectToQuestion();

        expect(props.text).toBe("connectArmedStateUnknownText");
        expect(disarmSent()).toBe(false);
    });

    it("stops when the link drops during the read", async () => {
        answerStatus(null);
        connectDisconnect();
        await vi.waitFor(() =>
            expect(loopback().requestCodes.filter((code) => code === MSPCodes.MSP_STATUS)).toHaveLength(2),
        );

        await serial.disconnect();
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(useDialogStore().activeDialog).toBeNull();
        expect(disarmSent()).toBe(false);
    });

    it("closes the question when the link drops, and ignores a late answer", async () => {
        answerStatus(status(ARMED));
        const { listeners } = await connectToQuestion();

        await serial.disconnect();
        expect(useDialogStore().activeDialog).toBeNull();

        // The next connection is not affected by the answer to the old question.
        loopback().reset();
        answerStatus(status(ARMED));
        await connectToQuestion();
        listeners.yes();
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(disarmSent()).toBe(false);
    });

    it("closes the question when the session disconnects, for example after a removed device", async () => {
        answerStatus(status(ARMED));
        await connectToQuestion();

        disconnect();

        await vi.waitFor(() => expect(serial.connected).toBe(false), { timeout: 2000 });
        expect(useDialogStore().activeDialog).toBeNull();
    });

    // The reply ends before the mode field.
    it("asks when the status reply is too short", async () => {
        answerStatus([125, 0, 0, 0, 0, 0]);
        const { props } = await connectToQuestion();

        expect(props.text).toBe("connectArmedStateUnknownText");
        expect(disarmSent()).toBe(false);
    });

    it("shows the configuration problems after the answer", async () => {
        const fc = useFlightControllerStore();
        answerStatus(status(ARMED));
        const answerArmed = loopback().overrides.get(MSPCodes.MSP_STATUS)!;
        loopback().overrides.set(MSPCodes.MSP_STATUS, (request) => {
            fc.config.configurationProblems = 1 << fc.CONFIGURATION_PROBLEM_FLAGS.MOTOR_PROTOCOL_DISABLED;
            return answerArmed(request);
        });
        const { listeners } = await connectToQuestion();
        expect(disarmSent()).toBe(false);

        listeners.yes();

        expect(useDialogStore().activeDialog?.type).toBe("ReportProblemsDialog");
    });

    // For example, the prompt about a new app version.
    it("comes back after another dialog covered it", async () => {
        answerStatus(status(ARMED));
        await connectToQuestion();
        const dialogs = useDialogStore();
        dialogs.open("YesNoDialog", { title: "update" });
        await settle();
        expect(dialogs.activeDialog?.props.title).toBe("update");

        dialogs.close();

        await vi.waitFor(() => expect(dialogs.activeDialog?.props.title).toBe("connectArmedTitle"));
        (dialogs.activeDialog!.listeners as unknown as { yes: () => void }).yes();
        await vi.waitFor(() => expect(useConnectionStore().connectionValid).toBe(true), { timeout: 2000 });
        await settle();
        expect(dialogs.activeDialog).toBeNull();
    });

    // The reboot dialog closes only when the connect completes.
    it("shows on top of the reboot dialog", async () => {
        answerStatus(status(ARMED));
        useDialogStore().open("RebootDialog");

        await connectToQuestion();
    });

    it("does not open after the link closed behind another dialog", async () => {
        answerStatus(status(ARMED));
        await connectToQuestion();
        const dialogs = useDialogStore();
        dialogs.open("YesNoDialog", { title: "update" });
        await settle();

        await serial.disconnect();
        dialogs.close();
        await settle();

        expect(dialogs.activeDialog).toBeNull();
    });

    // The link stays open until the FC answers the arming release.
    it("does not ask or disarm after a disconnect started", async () => {
        answerStatus(status(ARMED));
        await connectToQuestion();
        const dialogs = useDialogStore();
        dialogs.open("YesNoDialog", { title: "update" });
        await settle();
        loopback().overrides.set(MSPCodes.MSP_SET_ARMING_DISABLED, () => null);

        disconnect();
        dialogs.close();
        await settle();

        expect(serial.connected).toBe(true);
        expect(dialogs.activeDialog).toBeNull();
        expect(disarmSent()).toBe(false);
    });

    it("waits for the answer without a time limit", async () => {
        answerStatus(status(ARMED));
        await connectToQuestion();

        // removeTimeout tells whether the handshake timeout was running.
        expect(removeTimeout("connecting")).toBe(false);
    });
});
