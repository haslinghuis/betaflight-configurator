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

vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));
vi.mock("../../src/composables/useTabLoad", () => ({ runTabLoad: vi.fn(async () => {}) }));

import OsdTab from "../../src/components/tabs/OsdTab.vue";
import { FONT } from "../../src/js/utils/osdFont";
import { useDialogStore } from "../../src/stores/dialog";

interface OsdTabVm {
    selectedFontPreset: number;
    uploadFont: (leaseHeld: () => boolean) => Promise<boolean>;
}

describe("OsdTab font upload with a font that does not match the OSD", () => {
    let upload: ReturnType<typeof vi.spyOn>;
    let linkUp: boolean;

    beforeEach(() => {
        setActivePinia(createPinia());
        linkUp = true;
        FONT.initData();
        FONT.requireData().loaded_font_file = "custom";
        vi.spyOn(FONT, "isSmallFont").mockReturnValue(true);
        upload = vi.spyOn(FONT, "upload").mockResolvedValue(undefined as never);
        // The Tauri dialog plugin makes confirm() async, so its result is always truthy.
        vi.stubGlobal("confirm", async () => false);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    async function startUpload() {
        const wrapper = shallowMount(OsdTab, { global: { mocks: { $t: (key: string) => key } } });
        const vm = wrapper.vm as unknown as OsdTabVm;
        vm.selectedFontPreset = -1;
        await flushPromises();
        const result = vm.uploadFont(() => linkUp);
        await flushPromises();
        return { result, store: useDialogStore() };
    }

    it("uploads nothing until the user answers, and nothing on cancel", async () => {
        const { result, store } = await startUpload();
        expect(store.activeDialog?.props.text).toBe("osdSetupUploadFontWarningNeedStandardFont");
        expect(upload).not.toHaveBeenCalled();

        store.activeDialog?.listeners.no();
        expect(await result).toBe(false);
        expect(upload).not.toHaveBeenCalled();
    });

    it("uploads when the user confirms", async () => {
        const { result, store } = await startUpload();
        store.activeDialog?.listeners.yes();

        expect(await result).toBe(true);
        expect(upload).toHaveBeenCalledOnce();
    });

    it("uploads nothing when the link drops while the dialog is open", async () => {
        const { result, store } = await startUpload();
        linkUp = false;
        store.activeDialog?.listeners.yes();

        expect(await result).toBe(false);
        expect(upload).not.toHaveBeenCalled();
    });
});
