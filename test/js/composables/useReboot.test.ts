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

import { beforeEach, describe, expect, it, vi } from "vitest";
import MSP from "@/js/msp";
import MSPCodes from "@/js/msp/MSPCodes";
import { MspCancelledError, MspTimeoutError } from "@/js/msp/mspErrors";
import { reinitializeConnection } from "@/js/serial_backend";
import { useReboot } from "@/composables/useReboot";
import { useSaving } from "@/composables/useSaving";

vi.mock("@/js/serial_backend", () => ({ reinitializeConnection: vi.fn() }));
vi.mock("@/js/tab_adapters", () => ({ tabSwitchCleanup: (callback: () => void) => callback() }));
vi.mock("@/js/msp", () => ({ default: { promise: vi.fn() } }));
vi.mock("@/js/msp/MSPHelper", () => ({ mspHelper: { disableArming: vi.fn() } }));
vi.mock("@/js/gui_log", () => ({ gui_log: vi.fn() }));
vi.mock("@/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));
vi.mock("@/stores/fc", () => ({ useFlightControllerStore: () => ({ config: { armingDisabled: true } }) }));

describe("useReboot saveAndReboot", () => {
    beforeEach(() => {
        vi.resetAllMocks();
    });

    it("reboots only after the EEPROM write is acknowledged", async () => {
        let acknowledge!: () => void;
        vi.mocked(MSP.promise).mockReturnValue(new Promise((resolve) => (acknowledge = () => resolve(undefined))));

        const done = useReboot().saveAndReboot();
        await Promise.resolve();
        expect(MSP.promise).toHaveBeenCalledExactlyOnceWith(MSPCodes.MSP_EEPROM_WRITE);
        expect(reinitializeConnection).not.toHaveBeenCalled();

        acknowledge();
        await done;
        expect(reinitializeConnection).toHaveBeenCalledOnce();
    });

    it.each([
        ["times out", new MspTimeoutError("timeout", MSPCodes.MSP_EEPROM_WRITE)],
        ["is cancelled", new MspCancelledError()],
    ])("rejects without rebooting when the EEPROM write %s", async (_, error) => {
        vi.mocked(MSP.promise).mockRejectedValue(error);

        await expect(useReboot().saveAndReboot()).rejects.toBe(error);
        expect(reinitializeConnection).not.toHaveBeenCalled();
    });

    it("lets runSave settle and clear isSaving when the EEPROM write fails", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.mocked(MSP.promise).mockRejectedValue(new MspTimeoutError("timeout", MSPCodes.MSP_EEPROM_WRITE));
        const { isSaving, runSave } = useSaving();

        const saved = await runSave(() => useReboot().saveAndReboot());

        expect(saved).toBe(false);
        expect(isSaving.value).toBe(false);
        expect(reinitializeConnection).not.toHaveBeenCalled();
    });
});
