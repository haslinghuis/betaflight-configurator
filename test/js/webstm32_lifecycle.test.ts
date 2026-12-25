import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (k: string) => k } }));
vi.mock("../../src/js/serial", async () => {
    // Like serial.js, calls the callback as a plain function once the port has closed.
    const serial = {
        connectionId: "serial_1",
        disconnect: vi.fn(async (callback?: (result: boolean) => void) => {
            callback?.(true);
        }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
    };
    return (await import("./leaseLinkMock")).serialModule(serial);
});

import STM32 from "../../src/js/protocols/webstm32";
import { State } from "../../src/js/connection_state";
import { serial } from "../../src/js/serial";
import { useConnectionStore } from "../../src/stores/connection";

describe("webstm32 lifecycle", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
    });

    it("finishes a flash through the serial disconnect callback", async () => {
        const done = vi.fn();
        STM32.callback = done;
        const { getConnectionManager, getConnectionState } = await import("../../src/stores/connectionInstances");
        const lease = getConnectionManager().acquireOperation("firmware_flasher", { flash: true })!;
        // connect() sets both before an upload step runs.
        STM32.serialOptions = { lease };
        STM32.flashLease = lease;

        STM32.upload_procedure(99);
        await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));

        expect(serial.disconnect).toHaveBeenCalledTimes(1);
        expect(lease.released).toBe(true);
        expect(getConnectionState().state).not.toBe(State.FLASHING);
    });

    it("resets the flasher tab when the user rejects a board mismatch", () => {
        const reboot = vi.spyOn(STM32, "reboot").mockImplementation(() => {});
        const resetFlashingState = vi.fn();
        STM32.serialOptions = { resetFlashingState };

        expect(() => STM32.onAbort()).not.toThrow();

        expect(reboot).toHaveBeenCalledTimes(1);
        expect(resetFlashingState).toHaveBeenCalledTimes(1);
        expect(useConnectionStore().bootloaderRebootMode).toBe(0);
    });

    it("drops the pending bootloader reboot when the serial port fails to close", async () => {
        const connectionStore = useConnectionStore();
        const resetFlashingState = vi.fn();
        const { getConnectionManager } = await import("../../src/stores/connectionInstances");
        const lease = getConnectionManager().acquireOperation("firmware_flasher");
        STM32.serialOptions = { resetFlashingState, lease };
        connectionStore.bootloaderRebootMode = 1;

        await STM32.handleDisconnect(false);

        expect(connectionStore.bootloaderRebootMode).toBe(0);
        expect(lease?.released).toBe(true);
        expect(connectionStore.connectLock).toBe(false);
        expect(resetFlashingState).toHaveBeenCalledTimes(1);
    });

    it("ends the flash lease when the serial flash ends", async () => {
        const { getConnectionManager } = await import("../../src/stores/connectionInstances");
        const lease = getConnectionManager().acquireOperation("firmware_flasher")!;
        STM32.serialOptions = { lease };
        STM32.flashLease = lease;
        STM32.callback = null;

        STM32.upload_procedure(99);
        await vi.waitFor(() => expect(lease?.released).toBe(true));
    });

    it("ends the flash lease when the user rejects a board mismatch", async () => {
        const { getConnectionManager } = await import("../../src/stores/connectionInstances");
        vi.spyOn(STM32, "reboot").mockImplementation(() => {});
        const lease = getConnectionManager().acquireOperation("firmware_flasher");
        STM32.serialOptions = { lease };

        STM32.onAbort();

        expect(lease?.released).toBe(true);
    });

    it("ends the flash when the serial bootloader port does not open", async () => {
        const { getConnectionManager } = await import("../../src/stores/connectionInstances");
        const lease = getConnectionManager().acquireOperation("firmware_flasher");
        const resetFlashingState = vi.fn();
        STM32.serialOptions = { lease, resetFlashingState };
        vi.mocked(serial.removeEventListener).mockClear();

        STM32.handleConnect(false);

        expect(lease?.released).toBe(true);
        expect(resetFlashingState).toHaveBeenCalledTimes(1);
        // No close comes for a port that did not open: the once listener must not end a later flash.
        expect(serial.removeEventListener).toHaveBeenCalledWith("disconnect", expect.any(Function));
    });
});
