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

import { describe, expect, it } from "vitest";
import { extractCurrentSliders } from "../../src/composables/useAutotune";
import { buildProposedSliders } from "../../src/js/blackbox/spectral_analysis";

/*
 * A simplified-tuning slider logged as 0 (feedforward switched off for the
 * chirp flight, for example) must stay 0 through the current-slider ratio and
 * the proposal, so applying the recommendation does not turn the term back on.
 */

const allDefault = {
    simplified_master_multiplier: 100,
    simplified_pi_gain: 100,
    simplified_i_gain: 100,
    simplified_d_gain: 100,
    simplified_feedforward_gain: 100,
    simplified_dterm_filter_multiplier: 100,
};

const unitScales = { piScale: 1, iScale: 1, dScale: 1, ffScale: 1, filterScale: 1 };

describe("extractCurrentSliders", () => {
    it("keeps a logged feedforward of 0", () => {
        const sliders = extractCurrentSliders({ ...allDefault, simplified_feedforward_gain: 0 });
        expect(sliders).toEqual({
            masterMultiplier: 1,
            piGain: 1,
            iGain: 1,
            dGain: 1,
            feedforwardGain: 0,
            dtermFilterMultiplier: 1,
        });
    });

    it("keeps a logged master multiplier of 0", () => {
        const sliders = extractCurrentSliders({ ...allDefault, simplified_master_multiplier: 0 });
        expect(sliders.masterMultiplier).toBe(0);
        expect(sliders.feedforwardGain).toBe(1);
    });

    it("falls back to 100 for a missing or unparsable value", () => {
        expect(extractCurrentSliders({ ...allDefault, simplified_feedforward_gain: undefined }).feedforwardGain).toBe(
            1,
        );
        expect(extractCurrentSliders({ ...allDefault, simplified_feedforward_gain: Number.NaN }).feedforwardGain).toBe(
            1,
        );
    });

    it("scales an ordinary value", () => {
        expect(extractCurrentSliders({ ...allDefault, simplified_feedforward_gain: 200 }).feedforwardGain).toBe(2);
    });
});

describe("buildProposedSliders", () => {
    const current = extractCurrentSliders(allDefault);

    it("proposes 0 when the logged slider is 0", () => {
        const proposed = buildProposedSliders({ ...current, feedforwardGain: 0 }, { ...unitScales, ffScale: 2 });
        expect(proposed.slider_feedforward_gain).toBe(0);
        // The same scale on a ratio of 1 lands at 200.
        expect(buildProposedSliders(current, { ...unitScales, ffScale: 2 }).slider_feedforward_gain).toBe(200);
    });

    it("proposes 0 for any of the six sliders logged at 0", () => {
        const zero = {
            masterMultiplier: 0,
            piGain: 0,
            iGain: 0,
            dGain: 0,
            feedforwardGain: 0,
            dtermFilterMultiplier: 0,
        };
        const proposed = buildProposedSliders(zero, {
            piScale: 1.5,
            iScale: 1.2,
            dScale: 1,
            ffScale: 2,
            filterScale: 0.8,
        });
        expect(Object.values(proposed).every((v) => v === 0)).toBe(true);
    });

    it("still floors a non-zero ratio at 25 and caps at 250", () => {
        expect(
            buildProposedSliders({ ...current, feedforwardGain: 0.1 }, { ...unitScales, ffScale: 0.5 })
                .slider_feedforward_gain,
        ).toBe(25);
        expect(
            buildProposedSliders({ ...current, feedforwardGain: 2 }, { ...unitScales, ffScale: 2 })
                .slider_feedforward_gain,
        ).toBe(250);
    });
});
