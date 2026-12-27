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

import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reactive, watchEffect } from "vue";

vi.mock("../../../src/js/Analytics", () => ({ checkSetupAnalytics: vi.fn() }));

import { get as getConfig, set as setConfig } from "../../../src/js/ConfigStorage";
import { applyExpertMode } from "../../../src/js/utils/applyExpertMode";
import { isExpertModeEnabled } from "../../../src/js/utils/isExpertModeEnabled";

describe("applyExpertMode", () => {
    const originalVm = globalThis.vm;

    beforeEach(() => {
        localStorage.clear();
        setActivePinia(createPinia());
    });

    afterEach(() => {
        globalThis.vm = originalVm;
    });

    it.each([true, false])("sets the Vue model to %s and notifies its readers", (enabled) => {
        const model = reactive({ expertMode: !enabled });
        globalThis.vm = model;
        const seen: boolean[] = [];
        const stop = watchEffect(() => seen.push(model.expertMode), { flush: "sync" });

        applyExpertMode(enabled);
        stop();

        expect(seen).toEqual([!enabled, enabled]);
        expect(isExpertModeEnabled()).toBe(enabled);
        expect(getConfig("expertMode").expertMode).toBe(enabled);
    });

    it("does not add the field to a model that does not define it", () => {
        const model = reactive({});
        globalThis.vm = model;

        applyExpertMode(true);

        expect("expertMode" in model).toBe(false);
        expect(isExpertModeEnabled()).toBe(true);
    });

    it("updates the model but not the stored setting when persist is off", () => {
        setConfig({ expertMode: false });
        globalThis.vm = reactive({ expertMode: false });

        applyExpertMode(true, { persist: false });

        expect(isExpertModeEnabled()).toBe(true);
        expect(getConfig("expertMode").expertMode).toBe(false);
    });
});
