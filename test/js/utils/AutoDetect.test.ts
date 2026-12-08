import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const { guiLog } = vi.hoisted(() => ({ guiLog: vi.fn() }));
vi.mock("../../../src/js/gui_log", () => ({ gui_log: guiLog }));
vi.mock("../../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));

import AutoDetect from "../../../src/js/utils/AutoDetect";
import { useFlightControllerStore } from "../../../src/stores/fc";
import { __resetConnectionManagerForTests, getConnectionManager } from "../../../src/js/connection_manager";

/**
 * Run onFinishClose with this detection callback, as the current probe (it holds the probe's
 * lease); cleanup (the serial disconnect) is stubbed.
 */
async function finishWith(onBoardDetected: (boardName: string) => boolean | Promise<boolean>) {
    const lease = getConnectionManager().acquireOperation("AutoDetect");
    Object.assign(AutoDetect, { _onBoardDetected: onBoardDetected, _lease: lease });
    await AutoDetect.onFinishClose();
}

describe("AutoDetect.onFinishClose", () => {
    beforeEach(() => {
        __resetConnectionManagerForTests();
        setActivePinia(createPinia());
        useFlightControllerStore().config.boardName = "NOSUCHBOARD";
        vi.spyOn(AutoDetect, "cleanup").mockResolvedValue();
        guiLog.mockClear();
        AutoDetect.targetAvailable = false;
    });

    it("reports not available when the async callback resolves false", async () => {
        await finishWith(async () => false);

        expect(AutoDetect.targetAvailable).toBe(false);
        expect(guiLog).toHaveBeenCalledWith("firmwareFlasherBoardVerficationTargetNotAvailable");
    });

    it("reports success when the async callback resolves true", async () => {
        await finishWith(async () => true);

        expect(AutoDetect.targetAvailable).toBe(true);
        expect(guiLog).toHaveBeenCalledWith("firmwareFlasherBoardVerificationSuccess");
    });

    it("treats a rejecting callback as not found and still cleans up", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        await finishWith(() => Promise.reject(new Error("boom")));

        expect(AutoDetect.targetAvailable).toBe(false);
        expect(AutoDetect.cleanup).toHaveBeenCalledOnce();
    });

    // The callback can wait for the build server with no timeout. The probe must not hold the
    // link (and the lease that blocks tab changes) for that time.
    it("closes the link before the callback runs", async () => {
        let cleanedUpAtCallback: boolean | undefined;

        await finishWith(async () => {
            cleanedUpAtCallback = vi.mocked(AutoDetect.cleanup).mock.calls.length === 1;
            return true;
        });

        expect(cleanedUpAtCallback).toBe(true);
    });

    it("ignores the board information of a probe that has ended", async () => {
        const callback = vi.fn(async () => true);
        Object.assign(AutoDetect, { _onBoardDetected: callback, _lease: null });

        await AutoDetect.onFinishClose();

        expect(callback).not.toHaveBeenCalled();
        expect(AutoDetect.cleanup).not.toHaveBeenCalled();
    });
});
