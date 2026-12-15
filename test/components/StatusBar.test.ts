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
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { ref } from "vue";
import StatusBar from "../../src/components/status-bar/StatusBar.vue";
import { useFlightControllerStore } from "../../src/stores/fc";
import { useNavigationStore } from "../../src/stores/navigation";

vi.mock("i18next-vue", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("../../src/components/sidebar/useVisibleTabs.js", () => ({ useVisibleTabs: () => ref([]) }));
vi.mock("../../src/js/tab_switch.js", () => ({ navigateToTab: vi.fn() }));
vi.mock("../../src/js/utils/isExpertModeEnabled", () => ({ isExpertModeEnabled: () => true }));

const passthrough = { template: "<span><slot /></span>" };

function mountStatusBar() {
    return mount(StatusBar, {
        props: { connectionTimestamp: 1, cycleTime: 125, cpuLoad: 9, cpuTemperature: 40 },
        global: {
            mocks: { $t: (key: string) => key },
            stubs: {
                Tooltip: passthrough,
                Icon: true,
                Button: true,
                Separator: true,
                PortUtilization: true,
                SensorStatus: true,
                BatteryIcon: true,
                BatteryLegend: true,
                BottomStatusIcons: true,
                DataFlash: true,
            },
        },
    });
}

function values(wrapper: ReturnType<typeof mountStatusBar>) {
    return wrapper.findAll(".status-bar__items .value").map((v) => v.text());
}

describe("StatusBar live readouts", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        useFlightControllerStore().config.apiVersion = "1.47.0";
    });

    it("shows the live values on a tab that polls them", () => {
        useNavigationStore().activeTab = "setup";
        const wrapper = mountStatusBar();

        expect(values(wrapper)).toContain("125");
        expect(values(wrapper)).toContainEqual(expect.stringMatching(/^\d+°[CF]$/));
        expect(wrapper.find(".cpu-bar").exists()).toBe(true);
        expect(wrapper.findComponent({ name: "SensorStatus" }).exists()).toBe(true);
        expect(wrapper.findComponent({ name: "BatteryIcon" }).exists()).toBe(true);
        expect(wrapper.findComponent({ name: "BottomStatusIcons" }).exists()).toBe(true);
    });

    it.each(["cli", "presets"])("dashes and hides the frozen values on the %s tab", (tab) => {
        useNavigationStore().activeTab = tab;
        const wrapper = mountStatusBar();

        expect(values(wrapper)).not.toContain("125");
        expect(values(wrapper)).not.toContainEqual(expect.stringMatching(/°/));
        expect(values(wrapper).filter((v) => v === "-")).toHaveLength(3);
        expect(wrapper.find(".cpu-bar").exists()).toBe(false);
        expect(wrapper.findComponent({ name: "SensorStatus" }).exists()).toBe(false);
        expect(wrapper.findComponent({ name: "BatteryIcon" }).exists()).toBe(false);
        expect(wrapper.findComponent({ name: "BottomStatusIcons" }).exists()).toBe(false);
    });
});
