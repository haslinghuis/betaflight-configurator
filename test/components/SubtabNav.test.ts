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

import { afterEach, describe, expect, it } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { defineComponent, nextTick, ref } from "vue";
import type { ComponentPublicInstance } from "vue";
import UTabs from "@nuxt/ui/components/Tabs.vue";
import SubtabNav from "../../src/components/elements/SubtabNav.vue";
import SubtabPanel from "../../src/components/elements/SubtabPanel.vue";
import { useSubtabPanels } from "../../src/composables/useSubtabPanels";

const items = [
    { label: "Rates", value: "rates" },
    { label: "Filters", value: "filters" },
];

const mountNav = (modelValue: string) => mount(SubtabNav, { props: { items, modelValue } });
const tabsOf = (wrapper: ReturnType<typeof mountNav>) => wrapper.findComponent<ComponentPublicInstance>(UTabs);

enableAutoUnmount(afterEach);

describe("SubtabNav", () => {
    it("forwards its items and selection to UTabs", () => {
        const props = tabsOf(mountNav("filters")).props() as Record<string, unknown>;

        expect(props.items).toEqual(items);
        expect(props.modelValue).toBe("filters");
    });

    it("re-emits the tab selection so the parent owns the state", async () => {
        const wrapper = mountNav("rates");

        await tabsOf(wrapper).vm.$emit("update:modelValue", "filters");

        expect(wrapper.emitted("update:modelValue")).toEqual([["filters"]]);
    });

    it("does not change the selection on its own", async () => {
        const wrapper = mountNav("rates");

        await tabsOf(wrapper).vm.$emit("update:modelValue", "filters");

        expect((tabsOf(wrapper).props() as Record<string, unknown>).modelValue).toBe("rates");
    });

    it("points no control at a panel when the parent has no SubtabPanel", async () => {
        const wrapper = mountNav("rates");
        await nextTick();

        expect(wrapper.findAll('[role="tab"]')).toHaveLength(2);
        expect(wrapper.findAll("[aria-controls]")).toHaveLength(0);
    });
});

describe("SubtabPanel", () => {
    const Host = defineComponent({
        components: { SubtabNav, SubtabPanel },
        setup() {
            return { items, active: ref("rates"), panels: useSubtabPanels(), filtersOpened: ref(true) };
        },
        template: `
            <SubtabNav :panels="panels" v-model="active" :items="items" />
            <SubtabPanel v-show="active === 'rates'" :panels="panels" value="rates">Rates content</SubtabPanel>
            <SubtabPanel v-if="filtersOpened" v-show="active === 'filters'" :panels="panels" value="filters">
                Filters content
            </SubtabPanel>`,
    });

    async function mountHost(component = Host as ReturnType<typeof defineComponent>) {
        const wrapper = mount(component, { attachTo: document.body });
        await nextTick();
        await nextTick();
        return wrapper;
    }

    /** The label of each control, and the text of the panel it points to. */
    function links(root: Element) {
        return [...root.querySelectorAll('[role="tab"]')].map((control) => {
            const id = control.getAttribute("aria-controls");
            const panel = id === null ? null : document.getElementById(id);
            if (panel) {
                expect(panel.getAttribute("role")).toBe("tabpanel");
                expect(document.getElementById(panel.getAttribute("aria-labelledby")!)).toBe(control);
            }
            return [control.textContent?.trim(), id === null ? null : panel?.textContent?.trim()];
        });
    }

    it("connects each control with its panel, in both directions", async () => {
        const wrapper = await mountHost();

        expect(links(wrapper.element.parentElement!)).toEqual([
            ["Rates", "Rates content"],
            ["Filters", "Filters content"],
        ]);
    });

    it("keeps the connection when the selection changes", async () => {
        const wrapper = await mountHost();

        await wrapper.findAll('[role="tab"]')[1].trigger("mousedown", { button: 0 });

        expect(wrapper.findAll('[role="tabpanel"]').map((panel) => panel.isVisible())).toEqual([false, true]);
        expect(links(wrapper.element.parentElement!)).toEqual([
            ["Rates", "Rates content"],
            ["Filters", "Filters content"],
        ]);
    });

    it("points a control at its panel only while the panel is in the DOM", async () => {
        const wrapper = await mountHost();
        const vm = wrapper.vm as unknown as { filtersOpened: boolean };

        vm.filtersOpened = false;
        await nextTick();
        await nextTick();
        expect(links(wrapper.element.parentElement!)[1]).toEqual(["Filters", null]);

        vm.filtersOpened = true;
        await nextTick();
        await nextTick();
        expect(links(wrapper.element.parentElement!)[1]).toEqual(["Filters", "Filters content"]);
    });

    it("gives two navs with the same values different ids", async () => {
        const wrapper = await mountHost(
            defineComponent({ components: { Host }, template: "<div><Host /><Host /></div>" }),
        );
        const ids = wrapper.findAll('[role="tab"], [role="tabpanel"]').map((element) => element.attributes("id"));

        expect(ids).toHaveLength(8);
        expect(new Set(ids).size).toBe(8);
        expect(links(wrapper.element)).toHaveLength(4);
    });
});
