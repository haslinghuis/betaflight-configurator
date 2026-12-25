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

import { describe, expect, it, vi } from "vitest";
import { shallowMount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import PresetsTab from "../../src/components/tabs/PresetsTab.vue";
import { useConnectionStore } from "../../src/stores/connection";
import { usePresetsStore } from "../../src/stores/presets";

vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));

function fcButtons(connectionValid: boolean) {
    setActivePinia(createPinia());
    useConnectionStore().connectionValid = connectionValid;
    const store = usePresetsStore();
    vi.spyOn(store, "canApply", "get").mockReturnValue(true);
    const wrapper = shallowMount(PresetsTab, {
        global: { renderStubDefaultSlot: true, mocks: { $t: (key: string) => key } },
    });
    return ["presetsBackupLoad", "presetsBackupSave", "saveAndReboot"].map((label) => {
        const button = wrapper.find(`button-stub[label="${label}"]`);
        expect(button.exists(), label).toBe(true);
        return button.attributes("disabled") === "true";
    });
}

// A CLI save sets connectionValid false while the FC reboots. The tab must send no CLI command
// then: a second save could end the reconnect of the first one.
describe("PresetsTab", () => {
    it.each([false, true])(
        "disables the buttons that send CLI commands unless the connection is valid (%s)",
        (valid) => {
            expect(fcButtons(valid)).toEqual([!valid, !valid, !valid]);
        },
    );
});
