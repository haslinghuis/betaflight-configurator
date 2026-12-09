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

const { DEFAULT_IDENTITY, LoopbackFc } = await import("./loopbackFc");
const { serial } = await import("../../src/js/serial");
const { connectDisconnect } = await import("../../src/js/connection_session");
const { default: MSP } = await import("../../src/js/msp");
const { default: MSPCodes } = await import("../../src/js/msp/MSPCodes");
const { getConnectionState } = await import("../../src/stores/connectionInstances");
const { State } = await import("../../src/js/connection_state");
const { useConnectionStore } = await import("../../src/stores/connection");
const { useDevicesStore } = await import("../../src/stores/devices");
const { useFlightControllerStore } = await import("../../src/stores/fc");

const LOOPBACK = { type: "serial", id: "loopback_1" } as const;

function loopback() {
    const fc = LoopbackFc.last;
    if (!fc) {
        throw new Error("the facade did not make a loopback transport");
    }
    return fc;
}

beforeEach(() => {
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
});

describe("loopback mock FC", () => {
    it("is the transport in the facade's serial slot", () => {
        expect(serial.selectProtocol(LOOPBACK)).toBe(loopback());
    });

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
            MSPCodes.MSP_SET_ARMING_DISABLED,
            MSPCodes.MSP_SET_RTC,
        ];
        expect(codes.slice(0, handshake.length)).toEqual(handshake);
    });

    it("finishes a disconnect when the FC does not answer the arming release", async () => {
        connectDisconnect();
        await vi.waitFor(() => expect(useConnectionStore().connectionValid).toBe(true), { timeout: 2000 });
        expect(useFlightControllerStore().config.armingDisabled).toBe(true); // set by the handshake

        // The FC stops answering MSP_SET_ARMING_DISABLED. The release ends after its retries.
        loopback().overrides.set(MSPCodes.MSP_SET_ARMING_DISABLED, () => null);
        connectDisconnect();

        await vi.waitFor(() => expect(serial.connected).toBe(false), { timeout: 3 * MSP.TIMEOUT + 2000 });
        expect(useDevicesStore().pickerDisabled).toBe(false);
    }, 10000);

    it("finishes a disconnect when a cleanup of the MSP queue cancels the arming release", async () => {
        connectDisconnect();
        await vi.waitFor(() => expect(useConnectionStore().connectionValid).toBe(true), { timeout: 2000 });

        // The FC does not answer the release, and a tab switch clears the MSP queue meanwhile.
        loopback().overrides.set(MSPCodes.MSP_SET_ARMING_DISABLED, () => null);
        connectDisconnect();
        await vi.waitFor(() =>
            expect(loopback().requestCodes.filter((c) => c === MSPCodes.MSP_SET_ARMING_DISABLED)).toHaveLength(2),
        );
        MSP.callbacks_cleanup();

        // The close does not wait for the retries of the release (3 x MSP.TIMEOUT).
        await vi.waitFor(() => expect(serial.connected).toBe(false), { timeout: MSP.TIMEOUT / 2 });
    });

    it("finishes a disconnect when the arming release is cancelled because the link closed", async () => {
        connectDisconnect();
        await vi.waitFor(() => expect(useConnectionStore().connectionValid).toBe(true), { timeout: 2000 });

        loopback().overrides.set(MSPCodes.MSP_SET_ARMING_DISABLED, () => null);
        connectDisconnect();
        await vi.waitFor(() =>
            expect(loopback().requestCodes.filter((c) => c === MSPCodes.MSP_SET_ARMING_DISABLED)).toHaveLength(2),
        );
        MSP.disconnect_cleanup(); // cancels with the reason "disconnected"

        await vi.waitFor(() => expect(serial.connected).toBe(false), { timeout: MSP.TIMEOUT / 2 });
        expect(getConnectionState().linkOpen).toBe(false);
        expect(useDevicesStore().pickerDisabled).toBe(false);
    });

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

    it("aborts the handshake when the FC reports an API version it cannot parse", async () => {
        loopback().overrides.set(MSPCodes.MSP_API_VERSION, () => []);

        connectDisconnect();

        await vi.waitFor(() => expect(getConnectionState().state).toBe(State.FAILED));
        const connection = useConnectionStore();
        expect(connection.connectionValid).toBe(false);
        expect(connection.connectedTo).toBeNull();
        expect(loopback().requestCodes).toEqual([MSPCodes.MSP_API_VERSION]);
    });

    it("closes the link when the handshake is rejected, so the next connect completes", async () => {
        loopback().overrides.set(MSPCodes.MSP_API_VERSION, () => []);
        connectDisconnect();
        await vi.waitFor(() => expect(getConnectionState().state).toBe(State.FAILED));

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
        fc.closeDelayMs = 50;
        fc.overrides.set(MSPCodes.MSP_API_VERSION, () => []);
        connectDisconnect();
        await vi.waitFor(() => expect(getConnectionState().state).toBe(State.FAILED));

        // The close is still running. Connect again at once.
        fc.overrides.clear();
        connectDisconnect();

        const connection = useConnectionStore();
        await vi.waitFor(() => expect(connection.connectionValid).toBe(true), { timeout: 2000 });
        expect(getConnectionState().state).toBe(State.CONNECTED);
        expect(serial.connected).toBe(true);
    });

    it("gives no answer to a request from an earlier session", async () => {
        const fc = loopback();
        const received = vi.fn();
        fc.addEventListener("receive", received);
        await fc.connect("loopback_1");
        await fc.send(Uint8Array.from([36, 77, 60, 0, MSPCodes.MSP_API_VERSION, MSPCodes.MSP_API_VERSION]));
        await fc.disconnect();
        await fc.connect("loopback_1");

        await new Promise((resolve) => setTimeout(resolve, 10));

        fc.removeEventListener("receive", received);
        expect(fc.requests).toEqual([]);
        expect(received).not.toHaveBeenCalled();
    });

    it("keeps an identity change local to one instance until reset", () => {
        const fc = loopback();
        fc.identity.apiVersion[1] = 46;

        expect(DEFAULT_IDENTITY.apiVersion).toEqual([1, 47]);
        fc.reset();
        expect(fc.identity.apiVersion).toEqual([1, 47]);
    });
});
