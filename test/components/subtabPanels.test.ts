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
/**
 * Connects one SubtabNav with its SubtabPanels: pass the result to the `panels` prop of each.
 *
 * The ids are the ones that Reka makes. Reka sets the first on the control, and points the
 * control's aria-controls at the second while that panel is registered.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { defineComponent } from "vue";
import type { Component } from "vue";
import PidTuningTab from "../../src/components/tabs/PidTuningTab.vue";
import FirmwareFlasherTab from "../../src/components/tabs/FirmwareFlasherTab.vue";

vi.mock("../../src/composables/pidTuning/usePidTuningMsp", () => ({
    CopyProfileType: { PID: 0, RATE: 1 },
    usePidTuningMsp: () => ({ loadPidTuningData: vi.fn(async () => {}) }),
}));
vi.mock("i18next-vue", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const stub = (template: string) => defineComponent({ template });

/** Mounts the tab with the real SubtabNav, SubtabPanel and UTabs; the content is stubbed. */
async function mountTab(tab: Component) {
    const wrapper = mount(tab, {
        attachTo: document.body,
        global: {
            mocks: { $t: (key: string) => key },
            stubs: {
                BaseTab: stub("<div><slot /></div>"),
                WikiButton: true,
                SponsorTile: true,
                SettingRow: true,
                Button: true,
                DropdownMenu: true,
                FieldGroup: true,
                Modal: true,
                PidSubTab: stub("<p>pid</p>"),
                RatesSubTab: stub("<p>rates</p>"),
                FilterSubTab: stub("<p>filter</p>"),
                FlasherBoardBuildTab: stub("<p>board-build</p>"),
                FlasherFlashTab: stub("<p>flash</p>"),
            },
        },
    });
    await flushPromises();
    return wrapper;
}

enableAutoUnmount(afterEach);

describe("tabs with sub-tabs", () => {
    beforeEach(() => setActivePinia(createPinia()));

    it.each([
        ["PID Tuning", PidTuningTab, ["pid", "rates", "filter"]],
        ["Firmware Flasher", FirmwareFlasherTab, ["board-build", "flash"]],
    ])("%s: each control points at the panel that it shows", async (_name, tab, contents) => {
        const wrapper = await mountTab(tab as Component);
        const controls = wrapper.findAll('[role="tab"]');
        expect(controls).toHaveLength(contents.length);

        for (const [index, content] of contents.entries()) {
            await controls[index].trigger("mousedown", { button: 0 });
            await flushPromises();

            const panels = controls.map((control) => document.getElementById(control.attributes("aria-controls")!));
            expect(panels.map((panel) => panel?.getAttribute("role"))).toEqual(contents.map(() => "tabpanel"));
            expect(panels.map((panel) => panel?.getAttribute("aria-labelledby"))).toEqual(
                controls.map((control) => control.attributes("id")),
            );
            expect(panels.map((panel) => panel?.style.display)).toEqual(
                contents.map((_content, i) => (i === index ? "" : "none")),
            );
            expect(panels.map((panel) => panel?.textContent)).toEqual(
                contents.map((_content, i) => (i === index ? content : "")),
            );
        }
    });
});
