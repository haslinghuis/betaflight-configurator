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

const api = vi.hoisted(() => ({
    getBackups: vi.fn(async () => ({ backups: [{ id: "b1", name: "Quad", key: "Quad", created: "2026-12-01" }] })),
    deleteBackup: vi.fn(async () => {}),
}));

vi.mock("../../src/js/LoginManager", () => ({
    default: {
        isUserLoggedIn: async () => true,
        getUserApi: () => api,
        onLogin: () => () => {},
        onLogout: () => () => {},
    },
}));
vi.mock("i18next-vue", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));

import BackupsTab from "../../src/components/tabs/BackupsTab.vue";
import { useDialogStore } from "../../src/stores/dialog";

describe("BackupsTab delete", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        api.deleteBackup.mockClear();
        // The Tauri dialog plugin makes confirm() async, so its result is always truthy.
        vi.stubGlobal("confirm", async () => false);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    async function pressDelete() {
        const wrapper = shallowMount(BackupsTab, {
            global: {
                renderStubDefaultSlot: true,
                stubs: { Button: { props: ["color"], template: '<button :data-color="color"><slot /></button>' } },
                mocks: { $t: (key: string) => key },
            },
        });
        await flushPromises();
        await wrapper.find('button[data-color="error"]').trigger("click");
        await flushPromises();
        return useDialogStore();
    }

    it("deletes nothing before the user answers", async () => {
        const store = await pressDelete();

        expect(store.activeDialog?.type).toBe("YesNoDialog");
        expect(api.deleteBackup).not.toHaveBeenCalled();
    });

    it("keeps the backup when the user cancels", async () => {
        const store = await pressDelete();
        store.activeDialog?.listeners.no();
        await flushPromises();

        expect(api.deleteBackup).not.toHaveBeenCalled();
    });

    it("deletes the backup when the user confirms", async () => {
        const store = await pressDelete();
        store.activeDialog?.listeners.yes();
        await flushPromises();

        expect(api.deleteBackup).toHaveBeenCalledExactlyOnceWith("b1");
    });
});
