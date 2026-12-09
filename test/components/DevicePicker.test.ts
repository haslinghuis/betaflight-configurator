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

// The device picker reads its state from the device store (#5889). These mount the components and
// change the store, to show the rendered picker follows: the label, the disabled state, the
// auto-connect checkbox and the Options-dialog toggles.

import { mount, shallowMount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { defineComponent, h, nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { connectDisconnect, expertMode, DeviceHandler } = vi.hoisted(() => ({
    connectDisconnect: vi.fn(),
    expertMode: { enabled: true },
    DeviceHandler: {
        selectActivePort: vi.fn(),
        requestDevicePermission: vi.fn(),
    },
}));

vi.mock("../../src/js/device_handler", () => ({ default: DeviceHandler }));
vi.mock("../../src/js/platform", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/js/platform")>()),
    getPlatformOptions: () => ({ serial: true, bluetooth: true, usb: true, tcp: false }),
}));
vi.mock("../../src/js/connection_session", () => ({ connectDisconnect, disconnect: vi.fn() }));
vi.mock("../../src/js/localization", () => ({
    i18n: {
        getMessage: (key: string, args?: unknown) => (Array.isArray(args) ? `${key}:${args.join(",")}` : key),
        selectedLanguage: "en",
        getLanguagesAvailables: () => [],
        getSystemLocale: () => "en",
    },
}));
vi.mock("../../src/js/utils/isExpertModeEnabled", () => ({ isExpertModeEnabled: () => expertMode.enabled }));
vi.mock("../../src/js/utils/checkCompatibility", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/js/utils/checkCompatibility")>()),
    isAndroid: () => false,
    isTauri: () => false,
    isNetworkOnlyBrowser: () => false,
}));
vi.mock("../../src/js/serial", () => ({
    serial: { canOpen: () => true, capabilitiesOf: () => ({ rawTcp: false }) },
}));

import ConnectButton from "../../src/components/device-picker/ConnectButton.vue";
import OptionsDialog from "../../src/components/dialogs/OptionsDialog.vue";
import { useDevicesStore } from "../../src/stores/devices";
import { useConnectionStore } from "../../src/stores/connection";
import { get as getConfig } from "../../src/js/ConfigStorage";

interface MenuItem {
    label?: string;
    type?: string;
    checked?: boolean;
    onUpdateChecked?: (value: boolean) => void;
}

// Nuxt UI renders through portals and plugins; these stand-ins keep what the picker passes in.
const UButton = defineComponent({
    name: "UButton",
    inheritAttrs: false,
    props: { disabled: Boolean, title: String },
    setup(props, { slots, attrs }) {
        return () =>
            h("button", { class: attrs.class, disabled: props.disabled, title: props.title }, slots.default?.());
    },
});
const UDropdownMenu = defineComponent({
    name: "UDropdownMenu",
    props: { items: { type: Array, default: () => [] } },
    setup(_props, { slots }) {
        return () => h("div", { class: "menu" }, slots.default?.({ open: false }));
    },
});
const Passthrough = defineComponent({
    setup(_props, { slots }) {
        return () => h("div", slots.default?.());
    },
});

function mountButton(): VueWrapper {
    return mount(ConnectButton, {
        global: {
            mocks: { $t: (key: string) => key },
            // Keyed by both names: the auto-import registers Nuxt UI components without the U.
            stubs: {
                UButton,
                Button: UButton,
                UDropdownMenu,
                DropdownMenu: UDropdownMenu,
                UFieldGroup: Passthrough,
                FieldGroup: Passthrough,
                ConnectOptionsDialog: true,
            },
        },
    });
}

const mainButton = (wrapper: VueWrapper) => wrapper.get("button.sidebar-connect__main");
const menu = (wrapper: VueWrapper) => wrapper.getComponent(UDropdownMenu).props("items") as MenuItem[];
const autoConnectItem = (wrapper: VueWrapper) => menu(wrapper).find((item) => item.type === "checkbox");
const labels = (wrapper: VueWrapper) => menu(wrapper).map((item) => item.label);

beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    expertMode.enabled = true;
    connectDisconnect.mockClear();
});

describe("ConnectButton follows the device store", () => {
    let wrapper: VueWrapper;

    afterEach(() => wrapper?.unmount());

    it("labels the main button with the selected device, and updates when the selection changes", async () => {
        const devices = useDevicesStore();
        devices.setDevices("serial", [{ path: "serial_1", displayName: "STM32 Virtual COM" }]);
        devices.setDevices("bluetooth", [{ path: "bluetooth_1", displayName: "SpeedyBee BLE" }]);
        wrapper = mountButton();

        expect(mainButton(wrapper).text()).toBe("connect");

        devices.select({ type: "serial", id: "serial_1" });
        await nextTick();
        expect(mainButton(wrapper).text()).toBe("STM32 Virtual COM");

        devices.select({ type: "bluetooth", id: "bluetooth_1" });
        await nextTick();
        expect(mainButton(wrapper).text()).toBe("SpeedyBee BLE");

        devices.select({ type: "virtual" });
        await nextTick();
        expect(mainButton(wrapper).text()).toBe("connectVirtual");

        devices.setPortOverride("ws://192.168.4.1:81");
        devices.select({ type: "manual" });
        await nextTick();
        expect(mainButton(wrapper).text()).toBe("ws://192.168.4.1:81");
    });

    it("disables the main button while the picker is locked", async () => {
        wrapper = mountButton();
        expect(mainButton(wrapper).attributes("disabled")).toBeUndefined();

        useDevicesStore().setPickerDisabled(true);
        await nextTick();
        expect(mainButton(wrapper).attributes("disabled")).toBeDefined();

        useDevicesStore().setPickerDisabled(false);
        await nextTick();
        expect(mainButton(wrapper).attributes("disabled")).toBeUndefined();
    });

    it("shows the auto-connect setting as a checkbox that writes it back", async () => {
        wrapper = mountButton();
        expect(autoConnectItem(wrapper)?.checked).toBe(false);

        useDevicesStore().setAutoConnect(true);
        await nextTick();
        expect(autoConnectItem(wrapper)?.checked).toBe(true);

        autoConnectItem(wrapper)?.onUpdateChecked?.(false);
        await nextTick();
        expect(useDevicesStore().autoConnect).toBe(false);
        expect(getConfig("autoConnect").autoConnect).toBe(false);
        expect(autoConnectItem(wrapper)?.checked).toBe(false);
    });

    it("offers the virtual and manual entries when their development options are on", async () => {
        wrapper = mountButton();
        expect(labels(wrapper)).not.toContain("portsSelectVirtual");
        expect(labels(wrapper)).not.toContain("portsSelectManual");

        useDevicesStore().setShowVirtualMode(true);
        useDevicesStore().setShowManualMode(true);
        await nextTick();
        expect(labels(wrapper)).toContain("portsSelectVirtual");
        expect(labels(wrapper)).toContain("portsSelectManual");
    });

    it("labels the disconnect button by what was connected", async () => {
        const connection = useConnectionStore();
        connection.connectionValid = true;
        connection.connectedTo = { type: "manual", target: "ws://192.168.4.1:81" };
        wrapper = mountButton();
        expect(wrapper.get("button").text()).toBe("disconnectManual");

        // Editing the manual target after connecting does not relabel the connection.
        useDevicesStore().setPortOverride("/dev/rfcomm0");
        await nextTick();
        expect(wrapper.get("button").text()).toBe("disconnectManual");

        connection.connectedTo = { type: "bluetooth", id: "bluetooth_1" };
        await nextTick();
        expect(wrapper.get("button").text()).toBe("disconnectBluetooth");

        connection.connectedTo = { type: "manual", target: "/dev/rfcomm0" };
        await nextTick();
        expect(wrapper.get("button").text()).toBe("disconnect");
    });
});

describe("OptionsDialog development toggles reach the device store", () => {
    const USwitch = defineComponent({
        name: "USwitch",
        props: { modelValue: Boolean },
        emits: ["update:modelValue"],
        setup: () => () => h("input", { type: "checkbox" }),
    });
    const SettingRow = defineComponent({
        name: "SettingRow",
        props: { label: String },
        setup(props, { slots }) {
            return () => h("div", { "data-label": props.label }, slots.default?.());
        },
    });

    const Modal = defineComponent({
        setup:
            (_p, { slots }) =>
            () =>
                h("div", slots.body?.()),
    });

    function toggle(wrapper: VueWrapper, label: string, value: boolean) {
        wrapper.get(`[data-label="${label}"]`).getComponent(USwitch).vm.$emit("update:modelValue", value);
    }

    it.each([
        ["showManualMode", "showManualMode"],
        ["showVirtualMode", "showVirtualMode"],
        ["showAllSerialDevices", "showAllSerialDevices"],
    ] as const)("the %s switch updates the store and persists it", async (label, key) => {
        localStorage.setItem("expertMode", "true");
        const wrapper = shallowMount(OptionsDialog, {
            props: { modelValue: true },
            global: {
                renderStubDefaultSlot: true,
                mocks: { $t: (key: string) => key },
                stubs: {
                    UModal: Modal,
                    Modal,
                    USwitch,
                    Switch: USwitch,
                    SettingRow,
                },
            },
        });
        // The expert-only rows render once expert mode is on.
        toggle(wrapper, "expertMode", true);
        await nextTick();

        toggle(wrapper, label, true);
        await nextTick();

        expect(useDevicesStore()[key]).toBe(true);
        expect(getConfig(key)[key]).toBe(true);
        wrapper.unmount();
    });
});
