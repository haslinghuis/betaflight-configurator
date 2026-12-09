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
import type { LeaseLink } from "../../src/js/connection_manager";

const serial = vi.hoisted(() => {
    // The listeners that AutoDetect registers, so that disconnect() sends the close event as
    // the real facade does.
    const listeners = new Map<string, (event: Event) => void>();
    return {
        connected: false,
        connectionId: null,
        connect: vi.fn(),
        cancelPendingOpen: vi.fn(),
        disconnect: vi.fn(async () => {
            const onClose = listeners.get("disconnect");
            listeners.delete("disconnect"); // registered with once
            onClose?.(new CustomEvent("disconnect", { detail: true }));
            return true;
        }),
        addEventListener: vi.fn((type: string, listener: (event: Event) => void) => listeners.set(type, listener)),
        removeEventListener: vi.fn((type: string) => listeners.delete(type)),
    };
});

vi.mock("../../src/js/serial", async () => {
    // The facade registers itself as the link of the leases; this mock does it in its place.
    const { registerLeaseLink } = await import("../../src/js/connection_manager");
    registerLeaseLink(serial as unknown as LeaseLink);
    return { serial };
});
const { gui_log } = vi.hoisted(() => ({ gui_log: vi.fn() }));
vi.mock("../../src/js/gui_log", () => ({ gui_log }));
vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));
vi.mock("../../src/js/BuildApi", () => ({
    default: class {
        loadTargets = async () => [{ target: "STM32F405" }];
    },
}));
vi.mock("../../src/js/msp", () => ({
    default: { clearListeners: vi.fn(), disconnect_cleanup: vi.fn(), listen: vi.fn(), promise: vi.fn() },
}));

const { default: AutoDetect } = await import("../../src/js/utils/AutoDetect");
const { createPinia, setActivePinia } = await import("pinia");
const { useDevicesStore } = await import("../../src/stores/devices");
const { default: MSP } = await import("../../src/js/msp");
const { useFlightControllerStore } = await import("../../src/stores/fc");
const { getConnectionManager, __resetConnectionManagerForTests } = await import("../../src/js/connection_manager");

beforeEach(() => {
    __resetConnectionManagerForTests();
    setActivePinia(createPinia());
    const devices = useDevicesStore();
    devices.setDevices("serial", [{ path: "serial_1", displayName: "STM32" }]);
    // A network target: WebSocket resolves connect() with no value.
    devices.portOverride = "ws://10.0.0.1:81";
    devices.select({ type: "manual" });
    serial.connect.mockReset();
    serial.disconnect.mockClear();
    gui_log.mockClear();
    vi.mocked(MSP.promise).mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
    // A probe that a test leaves open holds the operation lease. Close it through the real path.
    await AutoDetect.cleanup();
    vi.useRealTimers();
});

describe("AutoDetect.verifyBoard", () => {
    it("does not take the link while a flash holds its lease", async () => {
        // The flash takes its lease at the Flash click, also while the probe loads its targets.
        const flash = getConnectionManager().acquireOperation("firmware_flasher");

        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).not.toHaveBeenCalled();
        expect(getConnectionManager().operation).toBe(flash);
        expect(gui_log).toHaveBeenCalledWith("serialPortOpenFail");
        flash?.release();
    });

    it("keeps a connection whose transport reports success only through the connect event", async () => {
        // WebSocket resolves connect() with no value.
        serial.connect.mockResolvedValue(undefined);

        await AutoDetect.verifyBoard(() => true);

        expect(serial.disconnect).not.toHaveBeenCalled();
    });

    it("tears down once when a failure is reported both by the result and by the connect event", async () => {
        serial.connect.mockImplementation(async () => {
            AutoDetect.onConnect(false);
            return false;
        });

        await AutoDetect.verifyBoard(() => true);

        expect(serial.disconnect).toHaveBeenCalledTimes(1);
    });

    it("tears down a failure reported only through the connect event", async () => {
        serial.connect.mockResolvedValue(undefined);

        await AutoDetect.verifyBoard(() => true);
        AutoDetect.onConnect(false);

        await vi.waitFor(() => expect(serial.disconnect).toHaveBeenCalledTimes(1));
        expect(getConnectionManager().held.value).toBe(false);
        expect(gui_log.mock.calls.filter((c) => c[0] === "firmwareFlasherBoardVerificationFail")).toHaveLength(1);
    });

    it("tears down when connect throws", async () => {
        serial.connect.mockRejectedValue(new Error("boom"));

        await AutoDetect.verifyBoard(() => true);

        expect(serial.disconnect).toHaveBeenCalledTimes(1);
    });
});

describe("AutoDetect target selection", () => {
    beforeEach(() => {
        const devices = useDevicesStore();
        devices.setDevices("serial", []);
        serial.connect.mockResolvedValue(undefined);
    });

    it("probes a listed Bluetooth device when no serial port is listed", async () => {
        const devices = useDevicesStore();
        devices.setDevices("bluetooth", [{ path: "bluetooth_1", displayName: "HM-10" }]);
        devices.select({ type: "bluetooth", id: "bluetooth_1" });

        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).toHaveBeenCalledWith(
            { type: "bluetooth", id: "bluetooth_1" },
            expect.anything(),
            undefined,
        );
    });

    it("probes a listed bridge when no serial port is listed", async () => {
        const devices = useDevicesStore();
        devices.setDevices("tcp", [{ path: "tcp://10.0.0.2:5761", displayName: "Bridge" }]);
        devices.select({ type: "tcp", id: "tcp://10.0.0.2:5761" });

        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).toHaveBeenCalledWith(
            { type: "tcp", id: "tcp://10.0.0.2:5761" },
            expect.anything(),
            undefined,
        );
    });

    it("probes a manual target when no serial port is listed", async () => {
        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).toHaveBeenCalledWith(
            { type: "manual", target: "ws://10.0.0.1:81" },
            expect.anything(),
            undefined,
        );
    });

    it("does not probe an empty manual target", async () => {
        useDevicesStore().portOverride = "  ";

        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).not.toHaveBeenCalled();
    });

    it("does not probe a selected device that is no longer listed", async () => {
        const devices = useDevicesStore();
        devices.setDevices("serial", [{ path: "serial_2", displayName: "Other" }]);
        devices.select({ type: "serial", id: "serial_1" });

        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).not.toHaveBeenCalled();
    });

    it("does not probe a DFU device", async () => {
        const devices = useDevicesStore();
        devices.setDevices("serial", [{ path: "serial_1", displayName: "STM32" }]);
        devices.setDevices("usb", [{ path: "usb_1", displayName: "DFU" }]);
        devices.select({ type: "usb", id: "usb_1" });

        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).not.toHaveBeenCalled();
    });

    it("does not probe when nothing is selected", async () => {
        const devices = useDevicesStore();
        devices.setDevices("serial", [{ path: "serial_1", displayName: "STM32" }]);
        devices.select(null);

        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).not.toHaveBeenCalled();
    });
});

describe("AutoDetect operation lease", () => {
    beforeEach(() => {
        serial.connect.mockResolvedValue(undefined);
    });

    it("holds the operation lease while the probe runs", async () => {
        await AutoDetect.verifyBoard(() => true);

        expect(getConnectionManager().operation?.owner).toBe("AutoDetect");
        expect(getConnectionManager().busy.value).toBe(true);
    });

    it("does not probe while the session lease is held", async () => {
        getConnectionManager().acquireSession("connection_session");

        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).not.toHaveBeenCalled();
    });

    it("does not probe while another owner holds the operation lease", async () => {
        getConnectionManager().acquireOperation("flasher");

        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).not.toHaveBeenCalled();
        expect(getConnectionManager().operation?.owner).toBe("flasher");
    });

    it("releases the lease when the connect fails", async () => {
        serial.connect.mockResolvedValue(false);

        await AutoDetect.verifyBoard(() => true);

        expect(getConnectionManager().held.value).toBe(false);
    });

    it("releases the lease when connect throws", async () => {
        serial.connect.mockRejectedValue(new Error("boom"));

        await AutoDetect.verifyBoard(() => true);

        expect(getConnectionManager().held.value).toBe(false);
    });

    it("closes the port and releases the lease when an MSP request is rejected", async () => {
        vi.mocked(MSP.promise).mockRejectedValueOnce(new Error("MSP timeout"));
        await AutoDetect.verifyBoard(() => true);

        AutoDetect.onConnect(true);
        await vi.waitFor(() => expect(getConnectionManager().held.value).toBe(false));

        expect(serial.disconnect).toHaveBeenCalledTimes(1);
    });

    it("closes the port and releases the lease when the probe hangs", async () => {
        vi.useFakeTimers();
        await AutoDetect.verifyBoard(() => true);
        expect(getConnectionManager().busy.value).toBe(true);

        await vi.advanceTimersByTimeAsync(15000);

        expect(serial.disconnect).toHaveBeenCalledTimes(1);
        expect(getConnectionManager().held.value).toBe(false);
    });
});

describe("AutoDetect probe lifecycle", () => {
    const failures = () => gui_log.mock.calls.filter((c) => c[0] === "firmwareFlasherBoardVerificationFail").length;

    beforeEach(() => {
        serial.connect.mockResolvedValue(undefined);
        vi.mocked(MSP.promise).mockResolvedValue(undefined);
        const fcStore = useFlightControllerStore();
        fcStore.config.apiVersion = "1.38.0"; // no build info: the board information is all
        fcStore.config.boardName = "STM32F405";
    });

    it("closes the link and ends the lease before the board check waits for the build server", async () => {
        let leaseHeldInCheck: boolean | undefined;
        let disconnectsInCheck = -1;
        const check = vi.fn(
            () =>
                new Promise<boolean>(() => {
                    leaseHeldInCheck = getConnectionManager().held.value;
                    disconnectsInCheck = serial.disconnect.mock.calls.length;
                    // A build server that does not answer: the check never settles.
                }),
        );
        await AutoDetect.verifyBoard(check);

        AutoDetect.onConnect(true);
        await vi.waitFor(() => expect(check).toHaveBeenCalledWith("STM32F405"));

        expect(leaseHeldInCheck).toBe(false);
        expect(disconnectsInCheck).toBe(1);
    });

    it("does not report a failure when the probe closes the link after the board information", async () => {
        await AutoDetect.verifyBoard(async () => true);

        AutoDetect.onConnect(true);
        await vi.waitFor(() => expect(getConnectionManager().held.value).toBe(false));
        AutoDetect.onClosed(true); // the close event of the probe's own disconnect

        expect(failures()).toBe(0);
        expect(gui_log).toHaveBeenCalledWith("firmwareFlasherBoardVerificationSuccess");
    });

    it("ends the probe when the link drops before the board information", async () => {
        await AutoDetect.verifyBoard(() => true);
        expect(getConnectionManager().busy.value).toBe(true);

        AutoDetect.onClosed(false);
        await vi.waitFor(() => expect(getConnectionManager().held.value).toBe(false));

        expect(failures()).toBe(1);
    });

    it("reports a watchdog timeout once, also when the end of the probe rejects its MSP request", async () => {
        vi.useFakeTimers();
        let rejectRequest: (error: Error) => void = () => {};
        vi.mocked(MSP.promise).mockReturnValueOnce(
            new Promise((_resolve, reject) => {
                rejectRequest = reject;
            }),
        );
        vi.mocked(MSP.disconnect_cleanup).mockImplementationOnce(() => rejectRequest(new Error("cancelled")));
        await AutoDetect.verifyBoard(() => true);
        AutoDetect.onConnect(true);

        await vi.advanceTimersByTimeAsync(15000);

        expect(getConnectionManager().held.value).toBe(false);
        expect(failures()).toBe(1);
    });

    it("does not end a later probe when the connect of a timed-out probe returns", async () => {
        vi.useFakeTimers();
        let finishFirstConnect: (result: boolean) => void = () => {};
        serial.connect.mockReturnValueOnce(
            new Promise<boolean>((resolve) => {
                finishFirstConnect = resolve;
            }),
        );
        const first = AutoDetect.verifyBoard(() => true);
        await vi.advanceTimersByTimeAsync(15000); // the watchdog ends the first probe
        expect(getConnectionManager().held.value).toBe(false);

        await AutoDetect.verifyBoard(() => true); // a second probe
        const second = getConnectionManager().operation;
        expect(second?.owner).toBe("AutoDetect");
        serial.disconnect.mockClear();

        finishFirstConnect(false);
        await first;

        expect(getConnectionManager().operation).toBe(second);
        expect(serial.disconnect).not.toHaveBeenCalled();
    });
});

describe("AutoDetect close that stalls", () => {
    it("ends the lease when the close does not end in time", async () => {
        vi.useFakeTimers();
        serial.connect.mockResolvedValue(undefined);
        await AutoDetect.verifyBoard(() => true);
        serial.disconnect.mockReturnValueOnce(new Promise(() => {})); // a native close that never ends

        const ended = AutoDetect.cleanup();
        await vi.advanceTimersByTimeAsync(5000);
        await ended;

        expect(getConnectionManager().held.value).toBe(false);
        expect(serial.removeEventListener).toHaveBeenCalledWith("disconnect", AutoDetect.boundHandleDisconnect);
    });
});
