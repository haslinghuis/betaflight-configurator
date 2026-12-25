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
    return (await import("./leaseLinkMock")).serialModule(serial);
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
const { getConnectionManager } = await import("../../src/stores/connectionInstances");

beforeEach(() => {
    setActivePinia(createPinia());
    const devices = useDevicesStore();
    devices.setDevices("serial", [{ path: "serial_1", displayName: "STM32" }]);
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
});

describe("AutoDetect target selection", () => {
    beforeEach(() => {
        const devices = useDevicesStore();
        devices.setDevices("serial", []);
        serial.connect.mockResolvedValue(false);
    });

    it.each([
        ["a listed Bluetooth device", "bluetooth", { type: "bluetooth", id: "bluetooth_1" }],
        ["a listed bridge", "tcp", { type: "tcp", id: "tcp://10.0.0.2:5761" }],
        ["a manual target", null, { type: "manual", target: "ws://10.0.0.1:81" }],
    ] as const)("probes %s when no serial port is listed", async (_name, list, address) => {
        const devices = useDevicesStore();
        if (list && "id" in address) {
            devices.setDevices(list, [{ path: address.id, displayName: "Device" }]);
            devices.select(address);
        }

        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).toHaveBeenCalledWith(address, expect.anything(), undefined);
    });

    it.each([
        ["an empty manual target", () => (useDevicesStore().portOverride = "  ")],
        [
            "a selected device that is no longer listed",
            () => {
                useDevicesStore().setDevices("serial", [{ path: "serial_2", displayName: "Other" }]);
                useDevicesStore().select({ type: "serial", id: "serial_1" });
            },
        ],
        [
            "a DFU device",
            () => {
                useDevicesStore().setDevices("serial", [{ path: "serial_1", displayName: "STM32" }]);
                useDevicesStore().setDevices("usb", [{ path: "usb_1", displayName: "DFU" }]);
                useDevicesStore().select({ type: "usb", id: "usb_1" });
            },
        ],
        [
            "nothing selected",
            () => {
                useDevicesStore().setDevices("serial", [{ path: "serial_1", displayName: "STM32" }]);
                useDevicesStore().select(null);
            },
        ],
    ])("does not probe %s", async (_name, setup) => {
        setup();

        await AutoDetect.verifyBoard(() => true);

        expect(serial.connect).not.toHaveBeenCalled();
    });
});

describe("AutoDetect operation lease", () => {
    beforeEach(() => {
        serial.connect.mockResolvedValue(true);
        vi.mocked(MSP.promise).mockReturnValue(new Promise(() => {})); // an FC that does not answer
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

    it.each([
        ["the connect fails", () => serial.connect.mockResolvedValue(false)],
        ["the connect throws", () => serial.connect.mockRejectedValue(new Error("boom"))],
        ["an MSP request is rejected", () => vi.mocked(MSP.promise).mockRejectedValueOnce(new Error("MSP timeout"))],
    ])("closes the port and releases the lease when %s", async (_name, setup) => {
        setup();

        await AutoDetect.verifyBoard(() => true);

        await vi.waitFor(() => expect(getConnectionManager().held.value).toBe(false));
        expect(serial.disconnect).toHaveBeenCalledTimes(1);
    });

    it("removes its disconnect listener when the open fails with no link to close", async () => {
        serial.connect.mockResolvedValue(false);
        // With no link, the close sends no close event, so the once listener stays registered.
        serial.disconnect.mockImplementationOnce(async () => false);
        serial.removeEventListener.mockClear();

        await AutoDetect.verifyBoard(() => true);
        await AutoDetect.cleanup();

        expect(serial.removeEventListener).toHaveBeenCalledWith("disconnect", AutoDetect.boundHandleDisconnect);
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
        serial.connect.mockResolvedValue(true);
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

        await vi.waitFor(() => expect(check).toHaveBeenCalledWith("STM32F405"));

        expect(leaseHeldInCheck).toBe(false);
        expect(disconnectsInCheck).toBe(1);
    });

    it("does not report a failure when the probe closes the link after the board information", async () => {
        await AutoDetect.verifyBoard(async () => true);

        await vi.waitFor(() => expect(getConnectionManager().held.value).toBe(false));
        AutoDetect.onClosed(true); // the close event of the probe's own disconnect

        expect(failures()).toBe(0);
        expect(gui_log).toHaveBeenCalledWith("firmwareFlasherBoardVerificationSuccess");
    });

    it("ends the probe when the link drops before the board information", async () => {
        vi.mocked(MSP.promise).mockReturnValue(new Promise(() => {}));
        await AutoDetect.verifyBoard(() => true);
        expect(getConnectionManager().busy.value).toBe(true);

        AutoDetect.onClosed(false);
        await vi.waitFor(() => expect(getConnectionManager().held.value).toBe(false));

        expect(failures()).toBe(1);
    });
});

describe("AutoDetect close that does not end", () => {
    it("ends the lease and removes its listeners without waiting for the close", async () => {
        serial.connect.mockResolvedValue(true);
        vi.mocked(MSP.promise).mockReturnValue(new Promise(() => {}));
        await AutoDetect.verifyBoard(() => true);
        serial.disconnect.mockReturnValueOnce(new Promise(() => {})); // a native close that never ends

        await AutoDetect.cleanup();

        expect(getConnectionManager().held.value).toBe(false);
        expect(serial.removeEventListener).toHaveBeenCalledWith("disconnect", AutoDetect.boundHandleDisconnect);
    });
});
