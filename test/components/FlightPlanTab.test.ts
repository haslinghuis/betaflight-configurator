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
import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, nextTick, reactive } from "vue";
import { createPinia, setActivePinia } from "pinia";

const connectionState = reactive({ connectionValid: true });
const buildOptionsState = reactive({ hasFlightPlan: true });
const sendCliCommandMock = vi.fn();
const scheduleReconnectMock = vi.fn();

vi.mock("@/js/gui_log", () => ({ gui_log: vi.fn() }));
vi.mock("@/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));
vi.mock("@/js/msp", () => ({ default: { send_cli_command: sendCliCommandMock } }));
vi.mock("@/js/connection_session", () => ({
    prepareRebootReconnect: () => ({ schedule: scheduleReconnectMock, cancel: vi.fn() }),
}));
vi.mock("@/stores/connection", () => ({ useConnectionStore: () => connectionState }));
vi.mock("@/composables/useBuildOptions", () => ({
    useBuildOptions: () => ({
        hasBuildOption: (opt: string) => opt === "USE_FLIGHT_PLAN" && buildOptionsState.hasFlightPlan,
    }),
}));
vi.mock("@/components/tabs/FlightPlan/FlightPlanMap.vue", () => ({
    default: { template: "<div />" },
}));
vi.mock("@/components/tabs/FlightPlan/ElevationProfile.vue", () => ({
    default: { template: "<div />" },
}));

const DialogStub = defineComponent({
    props: ["modelValue", "title"],
    emits: ["update:modelValue"],
    template: `<div v-if="modelValue" class="dialog" :data-title="title"><slot /><slot name="footer" /></div>`,
});
const ButtonStub = defineComponent({
    props: ["disabled", "loading"],
    emits: ["click"],
    template: `<button :disabled="disabled" @click="$emit('click')"><slot /></button>`,
});

async function mountTab({ withGlobalDialog = false } = {}) {
    vi.resetModules();
    setActivePinia(createPinia());
    const { useFlightPlan } = await import("@/composables/useFlightPlan");
    const { default: FlightPlanTab } = await import("@/components/tabs/FlightPlanTab.vue");

    const { useDialogStore } = await import("@/stores/dialog");

    const plan = useFlightPlan();
    plan.addWaypoint({ latitude: 52.1, longitude: 5.1, altitude: 100, speed: 10, type: "flyover" });

    const dialogStore = useDialogStore();
    if (withGlobalDialog) {
        dialogStore.open("ReportProblemsDialog", { problems: [] });
    }

    const wrapper = mount(FlightPlanTab, {
        global: {
            mocks: { $t: (key: string) => key },
            stubs: {
                BaseTab: defineComponent({ template: "<div><slot /></div>" }),
                WikiButton: true,
                FlightPlanMap: true,
                WaypointList: true,
                WaypointEditor: true,
                ElevationProfile: true,
                Dialog: DialogStub,
                UButton: ButtonStub,
            },
        },
    });
    await flushPromises();
    return { wrapper, plan, dialogStore };
}

async function triggerClearConfirm(wrapper: ReturnType<typeof mount>) {
    const clearButton = wrapper.findAll(".content_toolbar button").find((b) => b.text().trim() === "flightPlanClear");
    expect(clearButton).toBeDefined();
    await clearButton!.trigger("click");
    const confirmButton = wrapper
        .findAll('.dialog[data-title="flightPlanClearTitle"] button')
        .find((b) => b.text().trim() === "flightPlanClear");
    expect(confirmButton).toBeDefined();
    await confirmButton!.trigger("click");
    await flushPromises();
}

describe("FlightPlanTab clear flow", () => {
    beforeEach(() => {
        localStorage.clear();
        connectionState.connectionValid = true;
        buildOptionsState.hasFlightPlan = true;
        sendCliCommandMock.mockReset();
        scheduleReconnectMock.mockReset();
        vi.spyOn(console, "log").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
    });

    it("keeps local plan and localStorage when FC clear fails", async () => {
        sendCliCommandMock.mockImplementation((_cmd: string, cb?: (lines: string[], err?: Error | null) => void) => {
            cb?.(["###ERROR IN waypoint: FAILED"], null);
        });

        const { wrapper, plan } = await mountTab();
        expect(plan.waypoints.value).toHaveLength(1);

        await triggerClearConfirm(wrapper);

        expect(sendCliCommandMock).toHaveBeenCalledWith("waypoint clear", expect.any(Function), { timeoutMs: 2000 });
        // The FC goes back to its stored plan, so nothing may be saved.
        expect(sendCliCommandMock).toHaveBeenCalledWith("exit", expect.any(Function), expect.anything());
        expect(sendCliCommandMock).not.toHaveBeenCalledWith("save", expect.anything(), expect.anything());
        expect(plan.waypoints.value).toHaveLength(1);
        const stored = JSON.parse(localStorage.getItem("flightPlans") ?? "{}");
        expect(stored.flightPlans?.currentPlan?.waypoints).toHaveLength(1);
        wrapper.unmount();
    });

    it("clears local plan after FC clear succeeds", async () => {
        sendCliCommandMock.mockImplementation((_cmd: string, cb?: (lines: string[], err?: Error | null) => void) => {
            cb?.(["ok"], null);
        });

        const { wrapper, plan } = await mountTab();
        expect(plan.waypoints.value).toHaveLength(1);

        await triggerClearConfirm(wrapper);

        expect(sendCliCommandMock).toHaveBeenCalledWith("waypoint clear", expect.any(Function), { timeoutMs: 2000 });
        expect(sendCliCommandMock).toHaveBeenCalledWith("save", expect.any(Function), { timeoutMs: 5000 });
        expect(scheduleReconnectMock).toHaveBeenCalledTimes(1);
        expect(plan.waypoints.value).toHaveLength(0);
        const stored = JSON.parse(localStorage.getItem("flightPlans") ?? "{}");
        expect(stored.flightPlans?.currentPlan?.waypoints).toHaveLength(0);
        wrapper.unmount();
    });

    it("preserves waypoints added while FC clear is pending", async () => {
        let resolveClear: (() => void) | undefined;
        sendCliCommandMock.mockImplementation((cmd: string, cb?: (lines: string[], err?: Error | null) => void) => {
            if (cmd === "waypoint clear") {
                resolveClear = () => cb?.(["ok"], null);
                return;
            }
            const err = Object.assign(new Error("Connection closed"), { connectionClosed: true });
            cb?.([], err);
        });

        const { wrapper, plan } = await mountTab();
        expect(plan.waypoints.value).toHaveLength(1);

        const clearButton = wrapper
            .findAll(".content_toolbar button")
            .find((b) => b.text().trim() === "flightPlanClear");
        await clearButton!.trigger("click");
        const confirmButton = wrapper
            .findAll('.dialog[data-title="flightPlanClearTitle"] button')
            .find((b) => b.text().trim() === "flightPlanClear");
        await confirmButton!.trigger("click");

        // User adds a new waypoint while the FC clear command is still in flight
        plan.addWaypoint({ latitude: 52.5, longitude: 5.5, altitude: 150, speed: 12, type: "flyover" });
        expect(plan.waypoints.value).toHaveLength(2);

        resolveClear?.();
        await flushPromises();

        expect(plan.waypoints.value).toHaveLength(1);
        expect(plan.waypoints.value[0].latitude).toBe(52.5);
        expect(plan.waypoints.value[0].order).toBe(0);
        const stored = JSON.parse(localStorage.getItem("flightPlans") ?? "{}");
        expect(stored.flightPlans?.currentPlan?.waypoints).toHaveLength(1);
        expect(stored.flightPlans?.currentPlan?.waypoints[0].latitude).toBe(52.5);
        wrapper.unmount();
    });

    it("clears local plan directly when disconnected", async () => {
        connectionState.connectionValid = false;

        const { wrapper, plan } = await mountTab();
        expect(plan.waypoints.value).toHaveLength(1);

        await triggerClearConfirm(wrapper);

        expect(sendCliCommandMock).not.toHaveBeenCalled();
        expect(plan.waypoints.value).toHaveLength(0);
        wrapper.unmount();
    });

    it("renders localised none pattern label for a HOLD waypoint in WaypointList", async () => {
        vi.resetModules();
        setActivePinia(createPinia());
        const { useFlightPlan } = await import("@/composables/useFlightPlan");
        const { default: WaypointList } = await import("@/components/tabs/FlightPlan/WaypointList.vue");

        const plan = useFlightPlan();
        plan.addWaypoint({
            latitude: 52.1,
            longitude: 5.1,
            altitude: 100,
            speed: 10,
            type: "hold",
            duration: 1,
            pattern: "none",
        });

        const wrapper = mount(WaypointList, {
            global: {
                mocks: { $t: (key: string) => key },
                stubs: {
                    UiBox: defineComponent({ template: "<div><slot /></div>" }),
                    Dialog: DialogStub,
                    UButton: ButtonStub,
                },
            },
        });
        await flushPromises();

        expect(wrapper.find(".hold-details").text()).toContain("flightPlanPatternNone");
        wrapper.unmount();
    });
});

// After a connect, the problems report can be open when the tab mounts. The load prompt must not
// open over it.
describe("FlightPlanTab load prompt", () => {
    const loadPromptShown = (wrapper: ReturnType<typeof mount>) =>
        wrapper.find('.dialog[data-title="flightPlanLoadPromptTitle"]').exists();

    beforeEach(() => {
        localStorage.clear();
        connectionState.connectionValid = true;
        buildOptionsState.hasFlightPlan = true;
        vi.spyOn(console, "log").mockImplementation(() => {});
    });

    it("waits while a global dialog is open, and shows when it closes", async () => {
        const { wrapper, dialogStore } = await mountTab({ withGlobalDialog: true });
        expect(loadPromptShown(wrapper)).toBe(false);

        dialogStore.close();
        await nextTick();

        expect(loadPromptShown(wrapper)).toBe(true);
        wrapper.unmount();
    });

    // A global dialog that opens later hides the prompt. The prompt stays pending and shows again.
    it("shows at once with no global dialog, hides while a later one is open, and shows again", async () => {
        const { wrapper, dialogStore } = await mountTab();
        expect(loadPromptShown(wrapper)).toBe(true);

        dialogStore.open("WaitDialog");
        await nextTick();
        expect(loadPromptShown(wrapper)).toBe(false);

        dialogStore.close();
        await nextTick();
        expect(loadPromptShown(wrapper)).toBe(true);
        wrapper.unmount();
    });
});
