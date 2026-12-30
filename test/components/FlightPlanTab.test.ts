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
import { beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, nextTick, reactive, ref, watch, type Component } from "vue";
import { createPinia, setActivePinia } from "pinia";
import MSPCodes from "@/js/msp/MSPCodes";

const connectionState = reactive({ connectionValid: true });
const buildOptionsState = reactive({ hasFlightPlan: true });
const sendCliCommandMock = vi.fn();
const mspPromiseMock = vi.fn();
const scheduleReconnectMock = vi.fn();

vi.mock("@/js/gui_log", () => ({ gui_log: vi.fn() }));
/** A text as its key, with the numbers it names: a waypoint's, or the places of a move. */
function translate(key: string, params?: { number?: number; from?: number; to?: number }): string {
    if (params?.from) {
        return `${key}:${params.from}>${params.to}`;
    }
    return params?.number ? `${key}:${params.number}` : key;
}
vi.mock("i18next-vue", () => ({ useTranslation: () => ({ t: translate }) }));
vi.mock("@/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));
vi.mock("@/js/msp", () => ({
    default: { send_cli_command: sendCliCommandMock, promise: mspPromiseMock },
}));
vi.mock("@/js/msp/armedState", () => ({ readArmed: async () => false }));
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

/** What the tab gives the automatic mission read; the read itself has its own tests. */
const autoReadOptions: { mspBusy?: { value: boolean } } = {};
vi.mock("@/composables/useMavlinkMissionAutoRead", () => ({
    useMavlinkMissionAutoRead: (options: { mspBusy: { value: boolean } }) => {
        autoReadOptions.mspBusy = options.mspBusy;
    },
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

/** The view switch: one button per view, as the tabs it stands for. */
const SubtabNavStub = defineComponent({
    props: ["items", "modelValue"],
    emits: ["update:modelValue"],
    template: `<div class="views"><button v-for="item in items" :key="item.value" :data-view="item.value" @click="$emit('update:modelValue', item.value)">{{ item.label }}</button></div>`,
});
/** Counts its mounts, to show that a view is built once and kept. */
const guidedMounts = { count: 0 };
const GuidedStub = defineComponent({
    setup() {
        guidedMounts.count++;
        return {};
    },
    template: `<div class="guided" />`,
});

/** The list, as far as the tab uses it: it is told of a clear in the app alone. */
const planCleared = vi.fn(async () => {});
const WaypointListStub = defineComponent({
    setup(_props, { expose }) {
        expose({ planCleared });
        return () => null;
    },
});

const TooltipStub = defineComponent({ template: "<span><slot /></span>" });
/** The waypoint list's own parts stand in for the Nuxt UI ones. */
const listGlobal = {
    mocks: { $t: translate },
    stubs: {
        UiBox: defineComponent({ template: "<div><slot /></div>" }),
        Dialog: DialogStub,
        UButton: ButtonStub,
        // Under both names: the component registers as Tooltip.
        UTooltip: TooltipStub,
        Tooltip: TooltipStub,
    },
};

/** Mounts in the page when focus is looked at, and unmounts when the test is over unless it did so itself. */
function mountKept(component: Component, options: Parameters<typeof mount>[1]): VueWrapper {
    const wrapper = mount(component, options) as VueWrapper;
    onTestFinished(() => {
        if (wrapper.exists()) {
            wrapper.unmount();
        }
    });
    return wrapper;
}

function mountIn(tab: Component) {
    return mountKept(tab, {
        global: {
            mocks: { $t: (key: string) => key },
            stubs: {
                BaseTab: defineComponent({ template: "<div><slot /></div>" }),
                WikiButton: true,
                FlightPlanMap: true,
                WaypointList: WaypointListStub,
                WaypointEditor: true,
                ElevationProfile: true,
                SubtabNav: SubtabNavStub,
                UiBox: defineComponent({ template: "<div><slot /></div>" }),
                MavlinkLinkPanel: true,
                MavlinkMissionPanel: true,
                MavlinkVehicleMission: true,
                MavlinkGuidedPanel: GuidedStub,
                MavlinkControlPanel: true,
                MavlinkTelemetryPanel: true,
                MavlinkStatusPanel: true,
                MavlinkParamsPanel: true,
                Dialog: DialogStub,
                UButton: ButtonStub,
            },
        },
    });
}

/** The tab with one waypoint in the editor. */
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

    const wrapper = mountIn(FlightPlanTab);
    await flushPromises();
    /** The tab opened again, as after a visit to another tab: the plan and the stores are the same. */
    const mountAgain = async () => {
        const again = mountIn(FlightPlanTab);
        await flushPromises();
        return again;
    };
    return { wrapper, plan, dialogStore, mountAgain };
}

/** The waypoint list, with three waypoints at latitudes 1, 2 and 3 unless others are given. */
async function mountList({ attachTo, waypoints }: { attachTo?: HTMLElement; waypoints?: object[] } = {}) {
    vi.resetModules();
    setActivePinia(createPinia());
    const { useFlightPlan } = await import("@/composables/useFlightPlan");
    const { default: WaypointList } = await import("@/components/tabs/FlightPlan/WaypointList.vue");
    const plan = useFlightPlan();
    for (const waypoint of waypoints ?? [1, 2, 3].map((latitude) => ({ latitude }))) {
        plan.addWaypoint({ longitude: 5, altitude: 100, speed: 10, type: "flyover", ...waypoint });
    }
    const wrapper = mountKept(WaypointList, { global: listGlobal, attachTo });
    await flushPromises();
    return { wrapper, plan };
}

type CliCallback = (lines: string[], err?: Error | null) => void;
const CLI_REFUSED = "###ERROR IN waypoint: FAILED";
const CLI_WAYPOINT = "waypoint insert 0 52.1000000 5.1000000 3048 0 FLYOVER 0 NONE";
/** The flight controller answers every CLI command at once, with these lines. */
const cliAnswers = (...lines: string[]) =>
    sendCliCommandMock.mockImplementation((_cmd: string, cb?: CliCallback) => cb?.(lines, null));
/** The flight controller answers no CLI command by itself: the returned list answers them, in order. */
function holdCli() {
    const answers: ((lines?: string[]) => void)[] = [];
    sendCliCommandMock.mockImplementation((_cmd: string, cb?: CliCallback) => {
        answers.push((lines = ["# ok"]) => cb?.(lines, null));
    });
    return answers;
}

/** The mission store says that it uploads as the returned ref says; the store counts its own transfers. */
function mockMavlinkUploading(initial: boolean) {
    const uploading = ref(initial);
    vi.doMock("@/stores/mavlinkMission", async () => {
        const actual = await vi.importActual<typeof import("@/stores/mavlinkMission")>("@/stores/mavlinkMission");
        return {
            ...actual,
            useMavlinkMissionStore: () =>
                new Proxy(actual.useMavlinkMissionStore(), {
                    get: (store, key, receiver) =>
                        key === "uploading" ? uploading.value : Reflect.get(store, key, receiver),
                }),
        };
    });
    onTestFinished(() => vi.doUnmock("@/stores/mavlinkMission"));
    return uploading;
}

const byId = (wrapper: VueWrapper, id: string) => wrapper.find(`[data-testid="${id}"]`);
const spins = (wrapper: VueWrapper, id: string) => byId(wrapper, id).find(".animate-spin").exists();
/** Whether Clear, Load and Save are off, in the toolbar's order. */
const toolbarOff = (wrapper: VueWrapper) =>
    ["flight-plan-clear", "flight-plan-load", "flight-plan-save"].map(
        (id) => (byId(wrapper, id).element as HTMLButtonElement).disabled,
    );
const button = (wrapper: VueWrapper, scope: string, label: string) => {
    const found = wrapper.findAll(`${scope} button`).find((b) => b.text().trim() === label);
    expect(found).toBeDefined();
    return found!;
};

/** Clear plan and its confirmation, without a wait for what the clear does. */
async function askClear(wrapper: VueWrapper) {
    await button(wrapper, ".content_toolbar", "flightPlanClearPlan").trigger("click");
    await button(wrapper, '.dialog[data-title="flightPlanClearTitle"]', "flightPlanClearPlan").trigger("click");
}
async function triggerClearConfirm(wrapper: VueWrapper) {
    await askClear(wrapper);
    await flushPromises();
}

function resetTab() {
    localStorage.clear();
    connectionState.connectionValid = true;
    buildOptionsState.hasFlightPlan = true;
    guidedMounts.count = 0;
    sendCliCommandMock.mockReset();
    mspPromiseMock.mockReset().mockResolvedValue({ unsupported: 0 });
    scheduleReconnectMock.mockReset();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
}

describe("FlightPlanTab toolbar and waypoint list", () => {
    beforeEach(resetTab);

    it("keeps local plan and localStorage when FC clear fails, and says so until the tab is opened again", async () => {
        cliAnswers(CLI_REFUSED);

        const { wrapper, plan, mountAgain } = await mountTab();
        expect(plan.waypoints.value).toHaveLength(1);

        await triggerClearConfirm(wrapper);

        expect(sendCliCommandMock).toHaveBeenCalledWith("waypoint clear", expect.any(Function), { timeoutMs: 2000 });
        // The FC goes back to its stored plan, so nothing may be saved.
        expect(sendCliCommandMock).toHaveBeenCalledWith("exit", expect.any(Function), expect.anything());
        expect(mspPromiseMock).not.toHaveBeenCalled();
        expect(plan.waypoints.value).toHaveLength(1);
        const stored = JSON.parse(localStorage.getItem("flightPlans") ?? "{}");
        expect(stored.flightPlans?.currentPlan?.waypoints).toHaveLength(1);
        // Said in the tab, in the words of what was asked for: a clear, not a save.
        const outcome = byId(wrapper, "flight-plan-fc-outcome");
        expect(outcome.text()).toBe("flightPlanFCClearReverted");
        expect(outcome.classes()).toContain("text-error");

        // The plan's state outlives the tab; what an earlier visit ended with is not news on the next.
        wrapper.unmount();
        const again = await mountAgain();
        expect(byId(again, "flight-plan-fc-outcome").exists()).toBe(false);
    });

    it("holds Save, Load and Clear back while the plan is written over MAVLink, and says why", async () => {
        const uploading = mockMavlinkUploading(false);
        const { wrapper } = await mountTab();
        const note = () => byId(wrapper, "flight-plan-mavlink-busy");
        expect(toolbarOff(wrapper)).toEqual([false, false, false]);
        expect(note().exists()).toBe(false);

        // An upload stores the whole mission at its last item: a save in between would mix the two.
        uploading.value = true;
        await flushPromises();
        expect(toolbarOff(wrapper)).toEqual([true, true, true]);
        expect(note().text()).toBe("flightPlanMavlinkBusy");
        // One line of text in the toolbar, which the page keeps room for.
        expect(byId(wrapper, "flight-plan-fc-outcome").exists()).toBe(false);
        sendCliCommandMock.mockClear();
        await byId(wrapper, "flight-plan-save").trigger("click");
        expect(sendCliCommandMock).not.toHaveBeenCalled();

        uploading.value = false;
        await flushPromises();
        expect(toolbarOff(wrapper)).toEqual([false, false, false]);
        expect(note().exists()).toBe(false);
    });

    // Leaving the tab only cancels MSP requests: the CLI commands of a save stay queued and go on.
    it("finds a save that still runs when the tab is opened again, and starts nothing beside it", async () => {
        const answers = holdCli();
        // With a plan in the editor the tab asks which plan to use; Keep current leaves the editor's.
        const { wrapper, mountAgain } = await mountTab();
        await byId(wrapper, "flight-plan-load-keep").trigger("click");
        await byId(wrapper, "flight-plan-save").trigger("click");
        await flushPromises();
        expect(answers).toHaveLength(1);
        wrapper.unmount();

        const again = await mountAgain();
        expect(toolbarOff(again)).toEqual([true, true, true]);
        // The Mission box and the automatic read hold back as well.
        expect(again.findComponent({ name: "MavlinkMissionPanel" }).props("mspBusy")).toBe(true);
        expect(autoReadOptions.mspBusy?.value).toBe(true);
        // Nothing is asked and nothing is loaded in between the save's commands.
        expect(again.find(".dialog").exists()).toBe(false);
        await byId(again, "flight-plan-save").trigger("click");
        await flushPromises();
        expect(sendCliCommandMock).toHaveBeenCalledTimes(1);

        while (answers.length > 0) {
            answers.shift()?.();
            await flushPromises();
        }
        expect(sendCliCommandMock.mock.calls.map(([command]) => command)).toEqual([
            "waypoint clear",
            expect.stringMatching(/^waypoint insert 0 /),
        ]);
        expect(toolbarOff(again)[2]).toBe(false);
        expect(byId(again, "flight-plan-fc-outcome").text()).toBe("flightPlanSavedToFC");
    });

    it("waits with its load on opening for a mission upload over MAVLink to end", async () => {
        const uploading = mockMavlinkUploading(true);
        cliAnswers();
        const { wrapper, plan, mountAgain } = await mountTab();
        wrapper.unmount();
        // An empty editor loads the stored plan on opening, without a question.
        plan.clearPlan();
        sendCliCommandMock.mockClear();

        await mountAgain();
        expect(sendCliCommandMock).not.toHaveBeenCalled();

        uploading.value = false;
        await flushPromises();
        expect(sendCliCommandMock.mock.calls.map(([command]) => command)).toEqual(["waypoint list"]);
    });

    // An empty plan saved would erase the stored one without a question; Clear plan asks. With no flight
    // controller the plan is only in the app, and an empty one has nothing to clear.
    it.each([
        { fc: "a flight controller, which may still store one", connected: true, off: [false, false, true] },
        { fc: "no flight controller", connected: false, off: [true, true, true] },
    ])("offers no save of an empty plan, and a clear as fits $fc", async ({ connected, off }) => {
        connectionState.connectionValid = connected;
        cliAnswers();
        const { wrapper, plan } = await mountTab();
        expect(toolbarOff(wrapper)).toEqual([false, !connected, !connected]);

        plan.clearPlan();
        await flushPromises();
        expect(toolbarOff(wrapper)).toEqual(off);
        // Why Load and Save are off.
        expect(byId(wrapper, "flight-plan-not-connected").exists()).toBe(!connected);
        sendCliCommandMock.mockClear();
        await byId(wrapper, "flight-plan-save").trigger("click");
        expect(sendCliCommandMock).not.toHaveBeenCalled();
    });

    it("says in the Plan view that the plan stored in the app could not be read", async () => {
        const spoilt = JSON.stringify({ flightPlans: { currentPlan: { waypoints: "none" } } });
        connectionState.connectionValid = false;
        const { wrapper, plan, mountAgain } = await mountTab();
        // mountTab added a waypoint, which was stored: the stored plan is spoilt for the next visit.
        wrapper.unmount();
        localStorage.setItem("flightPlans", spoilt);

        const again = await mountAgain();
        const box = byId(again, "flight-plan-storage-error");
        expect(box.text()).toBe("flightPlanLoadError");
        expect(box.attributes("role")).toBe("alert");

        plan.addWaypoint({ latitude: 52.1, longitude: 5.1, altitude: 100, speed: 10, type: "flyover" });
        await flushPromises();
        expect(byId(again, "flight-plan-storage-error").exists()).toBe(false);
    });

    it("marks the mission read over MAVLink as possibly outdated before a failed clear is over, for the automatic read that follows", async () => {
        cliAnswers(CLI_REFUSED);
        const { wrapper } = await mountTab();
        const { useMavlinkMissionStore } = await import("@/stores/mavlinkMission");
        const mission = useMavlinkMissionStore();
        const mspBusy = autoReadOptions.mspBusy;
        expect(mspBusy?.value).toBe(false);
        expect(mission.possiblyOutdated).toBe(false);
        const markedWhenOver: boolean[] = [];
        watch(
            () => mspBusy?.value,
            (busy) => {
                if (!busy) {
                    markedWhenOver.push(mission.possiblyOutdated);
                }
            },
            { flush: "sync" },
        );

        await triggerClearConfirm(wrapper);
        expect(markedWhenOver).toEqual([true]);
    });

    it("considers a vehicle's first mission for the editor when a read completes, telling whether MSP is connected", async () => {
        await mountTab();
        const { useMavlinkMissionStore } = await import("@/stores/mavlinkMission");
        const { useMavlinkPlanReadStore } = await import("@/stores/mavlinkPlanRead");
        const consider = vi.fn();
        useMavlinkPlanReadStore().considerFirstLoad = consider;
        expect(consider).not.toHaveBeenCalled();

        useMavlinkMissionStore().readAt = Date.now();
        await flushPromises();
        expect(consider).toHaveBeenCalledExactlyOnceWith(true);
    });

    it("clears local plan after FC clear succeeds", async () => {
        cliAnswers("ok");

        const { wrapper, plan } = await mountTab();
        expect(plan.waypoints.value).toHaveLength(1);

        await triggerClearConfirm(wrapper);

        expect(sendCliCommandMock).toHaveBeenCalledWith("waypoint clear", expect.any(Function), { timeoutMs: 2000 });
        expect(mspPromiseMock).toHaveBeenCalledWith(MSPCodes.MSP_EEPROM_WRITE);
        expect(scheduleReconnectMock).not.toHaveBeenCalled();
        expect(plan.waypoints.value).toHaveLength(0);
        const stored = JSON.parse(localStorage.getItem("flightPlans") ?? "{}");
        expect(stored.flightPlans?.currentPlan?.waypoints).toHaveLength(0);
    });

    it("preserves waypoints added while FC clear is pending, and shows the progress on Clear, not on Save", async () => {
        let resolveClear: (() => void) | undefined;
        sendCliCommandMock.mockImplementation((cmd: string, cb?: CliCallback) => {
            if (cmd === "waypoint clear") {
                resolveClear = () => cb?.(["ok"], null);
                return;
            }
            const err = Object.assign(new Error("Connection closed"), { connectionClosed: true });
            cb?.([], err);
        });

        const { wrapper, plan } = await mountTab();
        expect(plan.waypoints.value).toHaveLength(1);

        await askClear(wrapper);
        expect(spins(wrapper, "flight-plan-clear")).toBe(true);
        expect(spins(wrapper, "flight-plan-save")).toBe(false);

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
    });

    it("clears local plan directly when disconnected", async () => {
        connectionState.connectionValid = false;

        const { wrapper, plan } = await mountTab();
        expect(plan.waypoints.value).toHaveLength(1);

        await triggerClearConfirm(wrapper);

        expect(sendCliCommandMock).not.toHaveBeenCalled();
        expect(plan.waypoints.value).toHaveLength(0);
        // The Clear button is off for the empty plan: the list takes the keyboard and says what was done.
        expect(planCleared).toHaveBeenCalledOnce();
    });

    it("asks before Load from FC replaces waypoints, and loads only on the answer", async () => {
        cliAnswers(CLI_WAYPOINT);
        const { wrapper, plan } = await mountTab();
        // The tab asked on opening, since the plan has a waypoint: keep it.
        await button(wrapper, ".dialog", "flightPlanKeepLocal").trigger("click");
        expect(wrapper.find(".dialog").exists()).toBe(false);
        plan.addWaypoint({ latitude: 1, longitude: 2 });
        expect(plan.waypoints.value).toHaveLength(2);

        await button(wrapper, ".content_toolbar", "flightPlanLoadFromFC").trigger("click");
        await flushPromises();
        // Asked as Read mission (MAVLink) asks: the same title and buttons, with the plan's size.
        const asked = wrapper.find('.dialog[data-title="mavlinkPlanReplaceTitle"]');
        expect(asked.exists()).toBe(true);
        expect(asked.text()).toContain("flightPlanLoadReplaceBody");
        expect(sendCliCommandMock).not.toHaveBeenCalled();
        expect(plan.waypoints.value).toHaveLength(2);

        await button(wrapper, ".dialog", "mavlinkPlanKeep").trigger("click");
        expect(sendCliCommandMock).not.toHaveBeenCalled();
        expect(plan.waypoints.value).toHaveLength(2);

        await button(wrapper, ".content_toolbar", "flightPlanLoadFromFC").trigger("click");
        await button(wrapper, ".dialog", "mavlinkPlanReplace").trigger("click");
        await flushPromises();
        expect(sendCliCommandMock).toHaveBeenCalledWith("waypoint list", expect.any(Function), expect.anything());
        expect(plan.waypoints.value).toHaveLength(1);
    });

    it("shows progress on Load from FC while it runs, with Save and Clear off, and names the Plan view", async () => {
        const answers = holdCli();
        const { wrapper } = await mountTab();
        const panel = byId(wrapper, "flight-plan-view-plan");
        expect(panel.attributes("role")).toBe("tabpanel");
        expect(panel.attributes("aria-label")).toBe("flightPlanViewPlan");

        // The tab asked on opening: load.
        await button(wrapper, ".dialog", "flightPlanLoadFromFC").trigger("click");
        await flushPromises();
        expect(spins(wrapper, "flight-plan-load")).toBe(true);
        expect(spins(wrapper, "flight-plan-save")).toBe(false);
        expect(toolbarOff(wrapper)).toEqual([true, true, true]);

        answers.shift()?.([CLI_WAYPOINT]);
        await flushPromises();
        expect(spins(wrapper, "flight-plan-load")).toBe(false);
        expect(toolbarOff(wrapper)[2]).toBe(false);
    });

    it("renders localised none pattern label for a HOLD waypoint in WaypointList", async () => {
        const { wrapper } = await mountList({
            waypoints: [{ latitude: 52.1, longitude: 5.1, type: "hold", duration: 1, pattern: "none" }],
        });
        expect(wrapper.find(".hold-details").text()).toContain("flightPlanPatternNone");
    });

    const rows = (wrapper: VueWrapper) => wrapper.findAll('[data-testid="waypoint-item"]');
    const announcement = (wrapper: VueWrapper) => byId(wrapper, "waypoint-announcement");
    /** The list in the page, with the timers that its announcements and its focus wait for. */
    async function mountListWithTimers() {
        vi.useFakeTimers();
        onTestFinished(() => void vi.useRealTimers());
        return mountList({ attachTo: document.body });
    }
    async function confirmDelete(wrapper: VueWrapper) {
        await button(wrapper, ".dialog", "delete").trigger("click");
        await vi.runAllTimersAsync();
    }

    it("keeps the keyboard on the waypoint that was moved, and says where it went", async () => {
        const { wrapper } = await mountList({ attachTo: document.body });
        const control = (row: number, name: string) => rows(wrapper)[row]!.find(`[data-testid="waypoint-${name}"]`);
        expect(announcement(wrapper).attributes("aria-live")).toBe("polite");
        expect(announcement(wrapper).text()).toBe("");

        // Down from the first row: the same waypoint's Down button, now in the second row.
        await control(0, "down").trigger("click");
        await flushPromises();
        expect(document.activeElement).toBe(control(1, "down").element);
        expect(announcement(wrapper).text()).toBe("flightPlanWaypointMoved:1>2");

        // Down again reaches the end, where Down is off: the focus goes to Up, not to nothing.
        await control(1, "down").trigger("click");
        await flushPromises();
        expect((control(2, "down").element as HTMLButtonElement).disabled).toBe(true);
        expect(document.activeElement).toBe(control(2, "up").element);
        expect(announcement(wrapper).text()).toBe("flightPlanWaypointMoved:2>3");
    });

    it("puts the keyboard on the row that took a deleted waypoint's place, and on Add when none is left", async () => {
        const { wrapper, plan } = await mountListWithTimers();
        const select = (row: number) => rows(wrapper)[row]!.find('[data-testid="waypoint-select"]').element;
        const askDelete = (row: number) => rows(wrapper)[row]!.find('[data-testid="waypoint-delete"]').trigger("click");

        await askDelete(1);
        // Plain text, with the waypoint's number.
        expect(wrapper.find(".dialog p").text()).toBe("flightPlanDeleteWaypointConfirm:2");
        await confirmDelete(wrapper);
        expect(plan.sortedWaypoints.value.map((wp) => wp.latitude)).toEqual([1, 3]);
        expect(document.activeElement).toBe(select(1));
        expect(announcement(wrapper).text()).toBe("flightPlanWaypointDeleted:2");

        // The last row has none after it: the row before.
        await askDelete(1);
        await confirmDelete(wrapper);
        expect(document.activeElement).toBe(select(0));
        await askDelete(0);
        await confirmDelete(wrapper);
        expect(rows(wrapper)).toHaveLength(0);
        expect(document.activeElement).toBe(byId(wrapper, "waypoint-add").element);
    });

    it("announces a delete each time, also when its text is the same as the last one", async () => {
        const { wrapper } = await mountListWithTimers();
        const output = announcement(wrapper);
        const texts: string[] = [];
        const seen = new MutationObserver(() => texts.push(output.text()));
        seen.observe(output.element, { childList: true, characterData: true, subtree: true });
        for (let i = 0; i < 2; i++) {
            await wrapper.findAll('[data-testid="waypoint-delete"]')[1]!.trigger("click");
            await confirmDelete(wrapper);
        }
        // Twice "Waypoint 2 deleted.": the text changed in between, or the second is not read out.
        expect(texts.filter((text) => text === "flightPlanWaypointDeleted:2")).toHaveLength(2);
        seen.disconnect();
    });

    it("says that the plan was cleared and takes the keyboard to Add, and forgets what it said of a plan that is gone", async () => {
        const { wrapper, plan } = await mountListWithTimers();
        await wrapper.findAll('[data-testid="waypoint-down"]')[0]!.trigger("click");
        await vi.runAllTimersAsync();
        expect(announcement(wrapper).text()).toBe("flightPlanWaypointMoved:1>2");

        // Cleared from outside the list, as after a clear on the flight controller: nothing stale stays.
        plan.clearPlan();
        await vi.runAllTimersAsync();
        expect(announcement(wrapper).text()).toBe("");

        // Cleared in the app alone: the tab tells the list.
        await (wrapper.vm as unknown as { planCleared: () => Promise<void> }).planCleared();
        expect(announcement(wrapper).text()).toBe("flightPlanCleared");
        expect(document.activeElement).toBe(byId(wrapper, "waypoint-add").element);
    });

    it("lists a speed of 0 as the default speed, not as a speed of nothing", async () => {
        const { wrapper, plan } = await mountList();
        const first = plan.sortedWaypoints.value[0]!;
        plan.updateWaypoint(first.uid, { ...first, speed: 0 });
        await flushPromises();
        const details = wrapper.findAll(".waypoint-details")[0]!.text();
        expect(details).toContain("flightPlanSpeedDefault");
        expect(details).not.toMatch(/\b0 (mph|km\/h|kn)/);
    });
});

// After a connect, the problems report can be open when the tab mounts. The load prompt must not
// open over it.
describe("FlightPlanTab load prompt", () => {
    const loadPromptShown = (wrapper: VueWrapper) =>
        wrapper.find('.dialog[data-title="flightPlanLoadPromptTitle"]').exists();

    beforeEach(resetTab);

    it("waits while a global dialog is open, and shows when it closes", async () => {
        const { wrapper, dialogStore } = await mountTab({ withGlobalDialog: true });
        expect(loadPromptShown(wrapper)).toBe(false);

        dialogStore.close();
        await nextTick();

        expect(loadPromptShown(wrapper)).toBe(true);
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
    });
});

describe("FlightPlanTab views", () => {
    beforeEach(() => {
        resetTab();
        connectionState.connectionValid = false;
    });

    it("opens in Plan with the Fly view not built, builds it once, and keeps both mounted across a change of view", async () => {
        const { wrapper } = await mountTab();
        const planView = () => byId(wrapper, "flight-plan-view-plan");
        const flyView = () => byId(wrapper, "flight-plan-view-fly");
        const show = async (view: string) => {
            await wrapper.find(`.views [data-view="${view}"]`).trigger("click");
            await nextTick();
        };
        expect(planView().isVisible()).toBe(true);
        expect(flyView().exists()).toBe(false);
        expect(guidedMounts.count).toBe(0);
        expect(wrapper.find(".content_toolbar").exists()).toBe(true);
        const plan = planView().element;

        await show("fly");
        expect(flyView().attributes("style") ?? "").not.toContain("display: none");
        expect(planView().attributes("style")).toContain("display: none");
        expect(planView().element).toBe(plan);

        await show("plan");
        expect(planView().attributes("style") ?? "").not.toContain("display: none");
        expect(flyView().attributes("style")).toContain("display: none");

        await show("fly");
        expect(guidedMounts.count).toBe(1);
    });

    it.each([
        { build: "a build with MAVLink telemetry only", connected: true, reason: true },
        { build: "no MSP connection", connected: false, reason: false },
    ])("holds the MSP transfer back with $build, and gives the build as the reason: $reason", async (row) => {
        connectionState.connectionValid = row.connected;
        buildOptionsState.hasFlightPlan = !row.connected;
        const { wrapper } = await mountTab();
        expect(byId(wrapper, "flight-plan-no-msp").exists()).toBe(row.reason);
        const transfer = wrapper.findAll(".content_toolbar button").filter((b) => /FC$/.test(b.text().trim()));
        expect(transfer).toHaveLength(2);
        expect(transfer.every((b) => b.attributes("disabled") !== undefined)).toBe(true);
    });
});
