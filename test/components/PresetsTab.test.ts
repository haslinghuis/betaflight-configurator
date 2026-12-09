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
    it("disables the buttons that send CLI commands while the connection is not valid", () => {
        expect(fcButtons(false)).toEqual([true, true, true]);
    });

    it("enables them when the connection is valid", () => {
        expect(fcButtons(true)).toEqual([false, false, false]);
    });
});
