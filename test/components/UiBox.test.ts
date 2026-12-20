import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import UiBox from "../../src/components/elements/UiBox.vue";

const stubs = { global: { stubs: { UIcon: true, HelpIcon: true } } };

function mountBox(props: Record<string, unknown>) {
    return mount(UiBox, {
        props: { title: "Box", collapsible: true, ...props },
        slots: { default: "content" },
        ...stubs,
    });
}

// v-show toggles display; isVisible() would need the wrapper attached to the document.
const shown = (wrapper: ReturnType<typeof mountBox>) =>
    (wrapper.find("[data-ui-box] > div:last-child").element as HTMLElement).style.display !== "none";

describe("UiBox open state", () => {
    it("keeps its own state when uncontrolled, starting at defaultOpen", async () => {
        const wrapper = mountBox({ defaultOpen: false });
        expect(shown(wrapper)).toBe(false);

        await wrapper.find("[data-ui-box-toggle]").trigger("click");
        expect(shown(wrapper)).toBe(true);
        expect(wrapper.emitted("update:open")).toEqual([[true]]);
    });

    it("follows the open prop when controlled", async () => {
        const wrapper = mountBox({ open: false });
        expect(shown(wrapper)).toBe(false);

        await wrapper.setProps({ open: true });
        expect(shown(wrapper)).toBe(true);

        await wrapper.find("[data-ui-box-toggle]").trigger("click");
        expect(wrapper.emitted("update:open")).toEqual([[false]]);
    });
});
