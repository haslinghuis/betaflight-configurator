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
import { flushPromises, shallowMount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import PresetsTab from "../../src/components/tabs/PresetsTab.vue";
import { usePresetsStore } from "../../src/stores/presets";

const { runBatch, saveAndReconnect } = vi.hoisted(() => ({ runBatch: vi.fn(), saveAndReconnect: vi.fn() }));

vi.mock("../../src/composables/useMspCliSession", () => ({
    MIN_FC_VERSION_FOR_MSP_CLI: "4.5.0",
    cancelScheduledReconnect: vi.fn(),
    isConnectionClosedError: () => false,
    isMspCliSupported: () => true,
    saveAndReconnect,
    scheduleReconnect: vi.fn(),
    useMspCliSession: () => ({ runBatch, send: vi.fn(), cancel: vi.fn() }),
}));
vi.mock("../../src/js/serial_backend", () => ({ update_sensor_status: vi.fn() }));
vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));

interface PresetsTabVm {
    isSaving: boolean;
    applyPickedPresets: () => Promise<boolean>;
    saveAnywayAfterCliErrors: () => Promise<void>;
}

function mountTab() {
    return shallowMount(PresetsTab, {
        global: {
            renderStubDefaultSlot: true,
            mocks: { $t: (key: string) => key },
        },
    });
}

describe("Presets Save Anyway recovery", () => {
    let wrapper: ReturnType<typeof mountTab>;

    beforeEach(() => {
        vi.resetAllMocks();
        setActivePinia(createPinia());
        runBatch.mockResolvedValue({ cancelled: false, errors: [{ command: "set foo = 1", response: ["###ERROR"] }] });
    });

    afterEach(() => {
        wrapper.unmount();
    });

    it("holds the save guard until save and reconnect finish, refusing a second preset batch", async () => {
        wrapper = mountTab();
        const vm = wrapper.vm as unknown as PresetsTabVm;
        const store = usePresetsStore();

        // First batch reports CLI errors: the dialog opens and the batch's own save settles.
        await vm.applyPickedPresets();
        expect(store.applyState.cliErrorsDialogOpen).toBe(true);
        expect(vm.isSaving).toBe(false);
        expect(runBatch).toHaveBeenCalledOnce();

        let reconnected!: () => void;
        saveAndReconnect.mockReturnValue(new Promise<void>((resolve) => (reconnected = resolve)));

        const recovering = vm.saveAnywayAfterCliErrors();
        await flushPromises();
        expect(store.applyState.cliErrorsDialogOpen).toBe(false);
        expect(saveAndReconnect).toHaveBeenCalledOnce();
        expect(vm.isSaving).toBe(true);

        // A second batch, or a second Save Anyway, is refused while the save and reboot are pending.
        expect(await vm.applyPickedPresets()).toBe(false);
        await vm.saveAnywayAfterCliErrors();
        expect(runBatch).toHaveBeenCalledOnce();
        expect(saveAndReconnect).toHaveBeenCalledOnce();

        reconnected();
        await recovering;
        expect(vm.isSaving).toBe(false);

        // Once settled, a new batch can start again.
        await vm.applyPickedPresets();
        expect(runBatch).toHaveBeenCalledTimes(2);
    });
});
