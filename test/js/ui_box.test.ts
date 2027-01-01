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

import { createApp, h, nextTick, reactive, type App, type Component } from "vue";
import { afterEach, describe, expect, it } from "vitest";
import UiBox from "../../src/components/elements/UiBox.vue";

function mountWithProps(component: Component, initialProps: Record<string, unknown>) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const props = reactive({ ...initialProps });

    const app = createApp({
        render() {
            return h(component, { ...props });
        },
    });

    app.config.globalProperties.$t = ((key: string) => key) as never;
    app.mount(container);

    return {
        container,
        app,
        props,
        async setProps(nextProps: Record<string, unknown>) {
            Object.assign(props, nextProps);
            await nextTick();
            await nextTick();
        },
        unmount() {
            app.unmount();
            container.remove();
        },
    };
}

describe("UiBox collapsible behaviour", () => {
    let wrapper: ReturnType<typeof mountWithProps> | null;

    afterEach(() => {
        wrapper?.unmount();
        wrapper = null;
        document.body.innerHTML = "";
    });

    it("shows body by default when collapsible is false", async () => {
        wrapper = mountWithProps(UiBox, { title: "Test Box", collapsible: false });
        await nextTick();

        // The body slot container uses v-show, so it is present in the DOM.
        // v-show sets display:none when hidden; when shown it should not have display:none.
        const bodies = wrapper.container.querySelectorAll("div");
        // Find the body div: it has no v-if removal, just v-show
        // When collapsible=false the condition !collapsible||isOpen is always true
        const hiddenBodies = Array.from(bodies).filter((el) => el.style.display === "none");
        expect(hiddenBodies).toHaveLength(0);
    });

    it("hides body when collapsible=true and defaultOpen=false", async () => {
        wrapper = mountWithProps(UiBox, {
            title: "Collapsed Box",
            collapsible: true,
            defaultOpen: false,
        });
        await nextTick();

        const hiddenBodies = Array.from(wrapper.container.querySelectorAll("div")).filter(
            (el) => el.style.display === "none",
        );
        expect(hiddenBodies.length).toBeGreaterThan(0);
    });

    it("shows body when collapsible=true and defaultOpen=true", async () => {
        wrapper = mountWithProps(UiBox, {
            title: "Open Box",
            collapsible: true,
            defaultOpen: true,
        });
        await nextTick();

        const hiddenBodies = Array.from(wrapper.container.querySelectorAll("div")).filter(
            (el) => el.style.display === "none",
        );
        expect(hiddenBodies).toHaveLength(0);
    });

    it("toggles body open when the title pill is clicked while collapsed", async () => {
        wrapper = mountWithProps(UiBox, {
            title: "Toggle Box",
            collapsible: true,
            defaultOpen: false,
        });
        await nextTick();

        // Confirm initially hidden
        let hiddenBodies = Array.from(wrapper.container.querySelectorAll("div")).filter(
            (el) => el.style.display === "none",
        );
        expect(hiddenBodies.length).toBeGreaterThan(0);

        // Click the title pill. When collapsed it is rendered in normal flow
        // (relative, not absolute) so it stays visible, hence select by role.
        const pill = wrapper.container.querySelector<HTMLElement>("[role='button']")!;
        expect(pill).toBeTruthy();
        pill.click();
        await nextTick();

        hiddenBodies = Array.from(wrapper.container.querySelectorAll("div")).filter(
            (el) => el.style.display === "none",
        );
        expect(hiddenBodies).toHaveLength(0);
    });

    it("toggles body closed when the title pill is clicked while open", async () => {
        wrapper = mountWithProps(UiBox, {
            title: "Toggle Close",
            collapsible: true,
            defaultOpen: true,
        });
        await nextTick();

        // Collapsible pill is a button regardless of open/closed state.
        const pill = wrapper.container.querySelector<HTMLElement>("[role='button']")!;
        pill.click();
        await nextTick();

        const hiddenBodies = Array.from(wrapper.container.querySelectorAll("div")).filter(
            (el) => el.style.display === "none",
        );
        expect(hiddenBodies.length).toBeGreaterThan(0);
    });

    it("does not toggle when non-collapsible title pill is clicked", async () => {
        wrapper = mountWithProps(UiBox, {
            title: "Non-collapsible",
            collapsible: false,
        });
        await nextTick();

        // Non-collapsible pills carry no role="button", so select by the toggle marker.
        const pill = wrapper.container.querySelector<HTMLElement>("[data-ui-box-toggle]")!;
        expect(pill.hasAttribute("aria-expanded")).toBe(false);
        pill.click();
        await nextTick();

        // Body should still be visible — no toggle happened
        const hiddenBodies = Array.from(wrapper.container.querySelectorAll("div")).filter(
            (el) => el.style.display === "none",
        );
        expect(hiddenBodies).toHaveLength(0);
    });

    it("keeps border-2 transparent while collapsed (stable geometry) and colours it when open", async () => {
        wrapper = mountWithProps(UiBox, {
            title: "Border Test",
            collapsible: true,
            defaultOpen: false,
        });
        await nextTick();

        // border-2 is always present so the box geometry — and the title pill
        // anchored inside it — does not shift on toggle; collapsed = transparent.
        const outerDiv = wrapper.container.querySelector<HTMLElement>("div.relative.rounded-lg")!;
        expect(outerDiv).toBeTruthy();
        expect(outerDiv.classList.contains("border-2")).toBe(true);
        expect(outerDiv.classList.contains("border-transparent")).toBe(true);

        // Open it
        const pill = wrapper.container.querySelector<HTMLElement>("[role='button']")!;
        pill.click();
        await nextTick();

        // When open, the transparent border is replaced by the coloured border.
        expect(outerDiv.classList.contains("border-2")).toBe(true);
        expect(outerDiv.classList.contains("border-transparent")).toBe(false);
    });

    it("sizes a collapsed box by its title pill and keeps the pill on the top border", async () => {
        wrapper = mountWithProps(UiBox, {
            title: "Pill Position",
            collapsible: true,
            defaultOpen: false,
        });
        await nextTick();

        // Collapsed: the header row is in flow, so a w-fit box keeps the pill's width instead of
        // shrinking to its border and leaving the pill to be clipped by a scrolling parent.
        // mx-4 plus the -50% lift puts it where the absolute row sits when open.
        let header = wrapper.container.querySelector<HTMLElement>("[role='button']")!.parentElement!;
        expect(header.hasAttribute("data-ui-box-header")).toBe(true);
        expect(header.classList.contains("absolute")).toBe(false);
        expect(header.classList.contains("mx-4")).toBe(true);
        expect(header.classList.contains("translate-y-[-50%]")).toBe(true);

        wrapper.container.querySelector<HTMLElement>("[role='button']")!.click();
        await nextTick();

        // Open: the header row straddles the top border.
        header = wrapper.container.querySelector<HTMLElement>("[role='button']")!.parentElement!;
        expect(header.classList.contains("absolute")).toBe(true);
        expect(header.classList.contains("top-0")).toBe(true);
        expect(header.classList.contains("inset-x-4")).toBe(true);
        expect(header.classList.contains("translate-y-[-50%]")).toBe(true);
    });

    it("does not render spacer div when not collapsible", async () => {
        wrapper = mountWithProps(UiBox, { title: "No Spacer", collapsible: false });
        await nextTick();

        const spacer = wrapper.container.querySelector<HTMLElement>("div.pb-2");
        expect(spacer).toBeNull();
    });

    it("renders collapsible pill (role=button) only when collapsible", async () => {
        // collapsible=true: the pill div gets role="button" and aria-expanded
        wrapper = mountWithProps(UiBox, {
            title: "With Chevron",
            collapsible: true,
            defaultOpen: true,
        });
        await nextTick();

        const collapsiblePill = wrapper.container.querySelector<HTMLElement>("[role='button']")!;
        expect(collapsiblePill).toBeTruthy();
        expect(collapsiblePill.getAttribute("aria-expanded")).toBe("true");
        wrapper.unmount();
        wrapper = null;

        // collapsible=false: no role="button" on the pill
        const wrapper2 = mountWithProps(UiBox, {
            title: "No Chevron",
            collapsible: false,
        });
        await nextTick();

        const nonCollapsiblePill = wrapper2.container.querySelector<HTMLElement>("[role='button']");
        expect(nonCollapsiblePill).toBeNull();
        wrapper2.unmount();
    });
});

describe("UiBox actions slot", () => {
    let container: HTMLElement;
    let app: App | undefined;

    afterEach(() => {
        app?.unmount();
        container?.remove();
    });

    function mountWithActions(props: Record<string, unknown>) {
        container = document.createElement("div");
        document.body.appendChild(container);
        app = createApp({
            render: () => h(UiBox, props, { actions: () => h("button", { class: "action" }, "A") }),
        });
        app.config.globalProperties.$t = ((key: string) => key) as never;
        app.mount(container);
    }

    it("puts the actions in the header row beside the title, outside the pill", () => {
        mountWithActions({ title: "With actions" });
        const header = container.querySelector<HTMLElement>("[data-ui-box-header]");
        const actions = container.querySelector<HTMLElement>("[data-ui-box-actions]");
        expect(actions?.parentElement).toBe(header);
        expect(container.querySelector<HTMLElement>("[data-ui-box-toggle] .action")).toBeNull();
    });

    it("hides the actions while the box is collapsed", async () => {
        mountWithActions({ title: "Collapsible", collapsible: true, defaultOpen: false });
        expect(container.querySelector<HTMLElement>("[data-ui-box-actions]")).toBeNull();
        container.querySelector<HTMLElement>("[role='button']")!.click();
        await nextTick();
        expect(container.querySelector<HTMLElement>("[data-ui-box-actions]")).not.toBeNull();
    });
});
