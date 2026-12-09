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
import { flushPromises, shallowMount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { nextTick, ref } from "vue";
import FlightPlanTab from "../../src/components/tabs/FlightPlanTab.vue";
import { useConnectionStore } from "../../src/stores/connection";
import { useDialogStore } from "../../src/stores/dialog";

vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));
vi.mock("../../src/composables/useBuildOptions", () => ({ useBuildOptions: () => ({ hasBuildOption: () => true }) }));
// A cached plan with one waypoint: the tab asks whether to load the plan from the FC.
vi.mock("../../src/composables/useFlightPlan", () => ({
    useFlightPlan: () => ({
        loadFromFC: vi.fn(),
        saveToFC: vi.fn(),
        clearOnFC: vi.fn(),
        clearPlan: vi.fn(),
        loadPlan: vi.fn(),
        waypoints: ref([{ uid: "a" }]),
    }),
}));

async function mountWithGlobalDialog(open: boolean) {
    setActivePinia(createPinia());
    useConnectionStore().connectionValid = true;
    const dialogStore = useDialogStore();
    if (open) {
        dialogStore.open("ReportProblemsDialog", { problems: [] });
    }
    const wrapper = shallowMount(FlightPlanTab, {
        global: { renderStubDefaultSlot: true, mocks: { $t: (key: string) => key } },
    });
    await flushPromises();
    const loadPrompt = () => wrapper.find('dialog-stub[title="flightPlanLoadPromptTitle"]').attributes("modelvalue");
    return { dialogStore, loadPrompt };
}

// After a connect, the problems report can be open when the tab mounts. The load prompt must not
// open over it.
describe("FlightPlanTab load prompt", () => {
    it("waits while a global dialog is open, and shows when it closes", async () => {
        const { dialogStore, loadPrompt } = await mountWithGlobalDialog(true);
        expect(loadPrompt()).toBe("false");

        dialogStore.close();
        await nextTick();

        expect(loadPrompt()).toBe("true");
    });

    it("shows at once when no global dialog is open", async () => {
        const { loadPrompt } = await mountWithGlobalDialog(false);
        expect(loadPrompt()).toBe("true");
    });

    // A global dialog that opens later hides the prompt. The prompt stays pending and shows again.
    it("hides while a later global dialog is open, and shows again when it closes", async () => {
        const { dialogStore, loadPrompt } = await mountWithGlobalDialog(false);

        dialogStore.open("WaitDialog");
        await nextTick();
        expect(loadPrompt()).toBe("false");

        dialogStore.close();
        await nextTick();
        expect(loadPrompt()).toBe("true");
    });
});
