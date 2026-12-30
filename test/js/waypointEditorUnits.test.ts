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
import type { DefineComponent } from "vue";
import USelect from "@nuxt/ui/components/Select.vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { defineComponent, nextTick, ref } from "vue";
import InputNumber from "@nuxt/ui/components/InputNumber.vue";
import WaypointEditor from "@/components/tabs/FlightPlan/WaypointEditor.vue";
import { useDisplayUnits } from "@/composables/useDisplayUnits";

const showEditorDialog = ref(false);
const editingWaypointUid = ref<string | null>(null);
const editingWaypoint = ref<unknown>(null);
const addWaypoint = vi.fn<(waypoint: { speed: number }) => boolean>(() => true);
const updateWaypoint = vi.fn(() => true);
const validationError = ref<string | null>(null);
const cancelEdit = vi.fn();
vi.mock("@/composables/useFlightPlan", () => ({
    useFlightPlan: () => ({
        showEditorDialog,
        editingWaypointUid,
        editingWaypoint,
        addWaypoint,
        updateWaypoint,
        cancelEdit,
        defaultPatternFor: (type: string | undefined) => (type === "hold" ? "orbit" : "none"),
        hasWaypointPosition: (type: string) => !["yaw_rate", "alt_change", "delay", "rtl"].includes(type),
        validationError,
        clearValidationError: () => {
            validationError.value = null;
        },
    }),
}));
vi.mock("i18next-vue", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const Input = defineComponent({
    props: ["modelValue"],
    emits: ["update:modelValue"],
    template: `<input type="number" :value="modelValue" @input="$emit('update:modelValue', Number($event.target.value))">`,
});
const Dialog = defineComponent({ template: "<div><slot/><slot name='footer'/></div>" });
const Row = defineComponent({ template: "<div><slot/></div>" });
const Button = defineComponent({ template: "<button><slot/></button>" });

/** `real` mounts the real number input: it is the one that rounds or snaps a value on blur. */
function editor(real = false) {
    return mount(WaypointEditor, {
        attachTo: real ? document.body : undefined,
        global: {
            mocks: { $t: (key: string) => key },
            stubs: {
                Dialog,
                SettingRow: Row,
                UInputNumber: real ? InputNumber : Input,
                USelect: true,
                UButton: Button,
            },
        },
    });
}
type Editor = ReturnType<typeof editor>;

const stored = (fields: Record<string, unknown>) => ({
    latitude: 1,
    longitude: 2,
    altitude: 400,
    speed: 10,
    type: "flyover",
    duration: 0,
    pattern: "none",
    ...fields,
});
async function open(waypoint: Record<string, unknown>) {
    editingWaypointUid.value = "wp";
    editingWaypoint.value = waypoint;
    showEditorDialog.value = true;
    await nextTick();
}
async function openEmpty() {
    showEditorDialog.value = true;
    await nextTick();
}
const field = (wrapper: Editor, name: string) => wrapper.find(`input[aria-label="${name}"]`);
const shown = (wrapper: Editor, name: string) => (field(wrapper, name).element as HTMLInputElement).value;
/** The number field takes a typed value when it is left. */
async function type(input: ReturnType<Editor["find"]>, value: string) {
    await input.setValue(value);
    await input.trigger("blur");
    await nextTick();
}
async function passThrough(input: ReturnType<Editor["find"]>) {
    await input.trigger("focus");
    await input.trigger("blur");
    await nextTick();
}
async function setType(wrapper: Editor, type: string) {
    wrapper.findComponent<DefineComponent>(USelect as unknown as DefineComponent).vm.$emit("update:modelValue", type);
    await nextTick();
}
const submit = (wrapper: Editor) => wrapper.find("form").trigger("submit");
const error = (wrapper: Editor) => wrapper.find('[data-testid="waypoint-editor-error"]');

describe("WaypointEditor", () => {
    beforeEach(() => {
        useDisplayUnits().setUnitSystem("imperial");
        showEditorDialog.value = false;
        editingWaypointUid.value = null;
        editingWaypoint.value = null;
        validationError.value = null;
        addWaypoint.mockClear();
        updateWaypoint.mockClear();
    });

    it("preserves edited physical values across repeated switches and save", async () => {
        const wrapper = editor();
        showEditorDialog.value = true;
        await nextTick();
        const inputs = wrapper.findAll("input");
        await inputs[0]!.setValue("52.1");
        await inputs[1]!.setValue("5.1");
        await inputs[2]!.setValue("401");
        await inputs[3]!.setValue("10.3");
        await inputs[2]!.trigger("blur");
        await inputs[3]!.trigger("blur");
        expect((inputs[2]!.element as HTMLInputElement).value).toBe("401");
        useDisplayUnits().setUnitSystem("metric");
        await nextTick();
        expect((inputs[2]!.element as HTMLInputElement).value).toBe("122");
        useDisplayUnits().setUnitSystem("imperial");
        await nextTick();
        expect((inputs[2]!.element as HTMLInputElement).value).toBe("401");
        useDisplayUnits().setUnitSystem("british");
        await nextTick();
        expect((inputs[2]!.element as HTMLInputElement).value).toBe("122");
        expect((inputs[3]!.element as HTMLInputElement).value).toBe("10.3");
        await wrapper.find("form").trigger("submit");
        expect(addWaypoint).toHaveBeenCalledWith(expect.objectContaining({ altitude: 401 }));
        expect(addWaypoint.mock.calls[0]![0].speed).toBeCloseTo(10.3 / 1.150779448, 6);
        wrapper.unmount();
    });

    it("does not round an untouched saved waypoint when units change", async () => {
        const wrapper = editor();
        await open(stored({ altitude: 400.3, speed: 10.26, duration: 1, pattern: "orbit" }));
        useDisplayUnits().setUnitSystem("metric");
        await nextTick();
        await wrapper.find("form").trigger("submit");
        expect(updateWaypoint).toHaveBeenCalledWith("wp", expect.objectContaining({ altitude: 400.3, speed: 10.26 }));
        wrapper.unmount();
    });

    it.each([
        ["finer than the field's step", 100 / 600, "0.17"],
        ["longer than an hour, which another ground station stored", 65535 / 600, "109.22"],
    ])(
        "shows a duration %s rounded, and saves it as it was when the field is only passed through",
        async (_name, duration, rounded) => {
            const wrapper = editor(true);
            await open(stored({ type: "hold", duration, pattern: "orbit" }));
            const input = field(wrapper, "flightPlanDurationAria");
            expect(shown(wrapper, "flightPlanDurationAria")).toBe(rounded);
            await passThrough(input);
            expect(shown(wrapper, "flightPlanDurationAria")).toBe(rounded);

            await submit(wrapper);
            expect(updateWaypoint).toHaveBeenCalledWith("wp", expect.objectContaining({ duration }));
            wrapper.unmount();
        },
    );

    it.each(["flyover", "flyby", "land", "takeoff"])(
        "shows the time a %s waypoint stays at its point, and keeps it on an edit",
        async (type) => {
            const wrapper = editor();
            await open(stored({ type, duration: 0.5 }));
            expect(shown(wrapper, "flightPlanStayDurationAria")).toBe("0.5");
            await submit(wrapper);
            expect(updateWaypoint).toHaveBeenCalledWith("wp", expect.objectContaining({ type, duration: 0.5 }));
            wrapper.unmount();
        },
    );

    it("lets the time a waypoint stays be removed", async () => {
        const wrapper = editor();
        await open(stored({ type: "land", duration: 0.5 }));
        await type(field(wrapper, "flightPlanStayDurationAria"), "0");
        await submit(wrapper);
        expect(updateWaypoint).toHaveBeenCalledWith("wp", expect.objectContaining({ type: "land", duration: 0 }));
        wrapper.unmount();
    });

    it("adds no waypoint without a position, as 0°, 0° is not a default, and one that does not stay with it", async () => {
        const wrapper = editor();
        await openEmpty();
        expect(shown(wrapper, "flightPlanLatitudeAria")).toBe("");
        expect(shown(wrapper, "flightPlanLongitudeAria")).toBe("");
        await submit(wrapper);
        expect(addWaypoint).not.toHaveBeenCalled();

        await type(field(wrapper, "flightPlanLatitudeAria"), "52.1");
        await type(field(wrapper, "flightPlanLongitudeAria"), "5.1");
        await submit(wrapper);
        expect(addWaypoint).toHaveBeenCalledWith(
            expect.objectContaining({ type: "flyover", duration: 0, latitude: 52.1, longitude: 5.1 }),
        );
        wrapper.unmount();
    });

    it("saves once when the button is clicked twice, the second time while the dialog closes", async () => {
        // The mocked save closes nothing itself: the editor does, and stays mounted while it closes.
        const wrapper = editor();
        await open(stored({ latitude: 12.5, longitude: 7.25, altitude: 400 }));
        await wrapper.find("form").trigger("submit");
        expect(showEditorDialog.value).toBe(false);
        await wrapper.find("form").trigger("submit");
        expect(updateWaypoint).toHaveBeenCalledTimes(1);
        expect(updateWaypoint).toHaveBeenCalledWith("wp", expect.objectContaining({ latitude: 12.5, longitude: 7.25 }));
        wrapper.unmount();
    });

    it("shows the stored values again when the same waypoint is opened right after a cancel", async () => {
        const wrapper = editor();
        await open(stored({ latitude: 12.5, longitude: 7.25 }));
        await type(field(wrapper, "flightPlanLatitudeAria"), "40");
        expect(shown(wrapper, "flightPlanLatitudeAria")).toBe("40");
        showEditorDialog.value = false;
        await nextTick();
        // Before the reset that follows a close.
        await openEmpty();
        expect(shown(wrapper, "flightPlanLatitudeAria")).toBe("12.5");
        wrapper.unmount();
    });

    it("saves from the footer button, which is outside the form", async () => {
        const wrapper = editor(true);
        await open(stored({ latitude: 12.5 }));
        const save = wrapper.find('[data-testid="waypoint-editor-save"]');
        expect(wrapper.find("form").element.contains(save.element)).toBe(false);
        await save.trigger("click");
        expect(updateWaypoint).toHaveBeenCalledTimes(1);
        wrapper.unmount();
    });

    // The firmware has one orbit; "Circle" was a second name for it that came back as "Orbit".
    it("offers each hold pattern of the firmware once", async () => {
        const wrapper = editor();
        await open(stored({ type: "hold", pattern: "orbit", duration: 1 }));
        const selects = wrapper.findAllComponents<DefineComponent>(USelect as unknown as DefineComponent);
        const patterns = (selects[selects.length - 1].props() as { items: { value: string }[] }).items;
        expect(patterns.map((item) => item.value)).toEqual(["none", "figure8", "orbit"]);
        wrapper.unmount();
    });

    it("gives a waypoint made a hold the pattern of a new hold", async () => {
        const wrapper = editor();
        await open(stored({ type: "flyover", pattern: "none", duration: 0 }));
        await setType(wrapper, "hold");
        await submit(wrapper);
        expect(updateWaypoint).toHaveBeenCalledWith("wp", expect.objectContaining({ type: "hold", pattern: "orbit" }));
        wrapper.unmount();
    });

    it.each(["rtl", "delay", "yaw_rate", "alt_change"])(
        "asks for a position when a %s waypoint, which has none, is made one that has",
        async (type) => {
            // Such a waypoint stores zeros where it has no value: they are not a place, height or speed.
            const wrapper = editor();
            await open(stored({ latitude: 0, longitude: 0, altitude: 0, speed: 0, type }));
            await setType(wrapper, "flyover");
            expect(shown(wrapper, "flightPlanLatitudeAria")).toBe("");
            expect(shown(wrapper, "flightPlanLongitudeAria")).toBe("");
            expect(shown(wrapper, "flightPlanSpeedAria")).toBe("11.5");
            if (type !== "alt_change") {
                expect(shown(wrapper, "flightPlanAltitudeAria")).toBe("400");
            }
            await wrapper.find("form").trigger("submit");
            expect(updateWaypoint).not.toHaveBeenCalled();
            wrapper.unmount();
        },
    );

    // A hold of 0.1 s shows 0 min. As a fly-over it starts from 0, which is what is saved: not the 0.1 s.
    it("does not bring back a stored duration that the change of type reset", async () => {
        const wrapper = editor();
        await open(stored({ type: "hold", duration: 1 / 600, pattern: "none" }));
        await setType(wrapper, "flyover");
        await wrapper.find("form").trigger("submit");
        expect(updateWaypoint).toHaveBeenCalledWith("wp", expect.objectContaining({ type: "flyover", duration: 0 }));
        wrapper.unmount();
    });

    it("does not take a yaw rate for a speed, or a speed for a yaw rate, when the type changes", async () => {
        const wrapper = editor();
        await open(stored({ latitude: 0, longitude: 0, altitude: 0, speed: 90, type: "yaw_rate" }));
        expect(shown(wrapper, "flightPlanYawRateAria")).toBe("90");
        await setType(wrapper, "flyover");
        expect(shown(wrapper, "flightPlanSpeedAria")).toBe("11.5");
        // Back to what was stored.
        await setType(wrapper, "yaw_rate");
        expect(shown(wrapper, "flightPlanYawRateAria")).toBe("90");
        wrapper.unmount();

        // A flown waypoint made a yaw rate cap starts with no cap, not with its speed as a rate.
        const other = editor();
        await open(stored({ speed: 30 }));
        await setType(other, "yaw_rate");
        expect(shown(other, "flightPlanYawRateAria")).toBe("0");
        await setType(other, "hold");
        expect(shown(other, "flightPlanSpeedAria")).toBe("34.5");
        other.unmount();
    });

    it("keeps a typed speed when the type passes through one that has no speed", async () => {
        const wrapper = editor();
        await open(stored({ speed: 30 }));
        await type(field(wrapper, "flightPlanSpeedAria"), "25");
        await setType(wrapper, "rtl");
        await setType(wrapper, "flyover");
        expect(shown(wrapper, "flightPlanSpeedAria")).toBe("25");
        wrapper.unmount();
    });

    it("closes with the tab, so that it does not come back empty over the waypoint that was open", async () => {
        const wrapper = editor();
        await open(stored({ latitude: 12.5 }));
        wrapper.unmount();
        expect(showEditorDialog.value).toBe(false);
        expect(cancelEdit).toHaveBeenCalled();
    });

    it("says by the fields why a waypoint was refused, until the form is changed", async () => {
        const wrapper = editor();
        await openEmpty();
        expect(error(wrapper).exists()).toBe(false);
        validationError.value = "flightPlanAltitudeTooLow";
        await nextTick();
        expect(error(wrapper).text()).toBe("flightPlanAltitudeTooLow");
        expect(error(wrapper).attributes("role")).toBe("alert");

        await field(wrapper, "flightPlanAltitudeAria").setValue("300");
        await nextTick();
        expect(error(wrapper).exists()).toBe(false);
        wrapper.unmount();
    });

    it("keeps a position's 7 decimals when its fields are only passed through", async () => {
        const wrapper = editor(true);
        await open(stored({ latitude: -33.8512345, longitude: 151.2098765 }));
        expect(shown(wrapper, "flightPlanLatitudeAria")).toBe("-33.8512345");
        await passThrough(field(wrapper, "flightPlanLatitudeAria"));
        await passThrough(field(wrapper, "flightPlanLongitudeAria"));
        expect(shown(wrapper, "flightPlanLatitudeAria")).toBe("-33.8512345");
        expect(shown(wrapper, "flightPlanLongitudeAria")).toBe("151.2098765");
        await submit(wrapper);
        expect(updateWaypoint).toHaveBeenCalledWith(
            "wp",
            expect.objectContaining({ latitude: -33.8512345, longitude: 151.2098765 }),
        );
        wrapper.unmount();
    });

    it("saves an untouched position as it was stored, finer than the field shows", async () => {
        const wrapper = editor();
        await open(stored({ latitude: -33.85123456789, longitude: 151.20987654321 }));
        await wrapper.find("form").trigger("submit");
        expect(updateWaypoint).toHaveBeenCalledWith(
            "wp",
            expect.objectContaining({ latitude: -33.85123456789, longitude: 151.20987654321 }),
        );
        wrapper.unmount();
    });

    it("keeps pattern as none when editing a non-hold waypoint loaded from FC", async () => {
        const wrapper = editor();
        await open(stored({ speed: 0 }));
        await wrapper.find("form").trigger("submit");
        expect(updateWaypoint).toHaveBeenCalledWith(
            "wp",
            expect.objectContaining({ type: "flyover", pattern: "none" }),
        );
        wrapper.unmount();
    });

    it("preserves none pattern when editing a hold waypoint loaded from FC", async () => {
        const wrapper = editor();
        await open(stored({ speed: 0, type: "hold", duration: 1 }));
        await wrapper.find("form").trigger("submit");
        expect(updateWaypoint).toHaveBeenCalledWith("wp", expect.objectContaining({ type: "hold", pattern: "none" }));
        wrapper.unmount();
    });
});
