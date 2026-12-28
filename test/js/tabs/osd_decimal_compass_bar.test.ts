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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { OSD } from "../../../src/components/tabs/osd/osd";
import { API_VERSION_1_49, API_VERSION_1_50 } from "../../../src/js/data_storage";
import MSP from "../../../src/js/msp";
import MSPCodes from "../../../src/js/msp/MSPCodes";
import { SYM } from "../../../src/js/utils/osdFont";
import { useFlightControllerStore } from "../../../src/stores/fc";
import { useOsdStore, type OsdDisplayItem } from "../../../src/stores/osd";
import messages from "../../../locales/en/messages.json";

const ELEMENT = "DECIMAL_COMPASS_BAR";

const WAYPOINT_FIELDS = [
    "WP_NUMBER",
    "WP_CURRENT_LAT",
    "WP_CURRENT_LON",
    "WP_CURRENT_ALT",
    "WP_DISTANCE",
    "WP_DIRECTION",
    "WP_NEXT_NUMBER",
    "WP_ETA",
];

// The tail of the firmware's osd_items_e after OSD_BATTERY_PROFILE_NAME, per set of compile flags
// (betaflight/betaflight#15123). OSD_DECIMAL_COMPASS_BAR is unconditional, and only the radar elements
// (betaflight/betaflight#15780) come after it.
const FIRMWARE_LAYOUTS: { buildOptions: string[]; gatedFields: string[]; laterFields?: string[] }[] = [
    { buildOptions: ["USE_GPS"], gatedFields: [] },
    { buildOptions: ["USE_PITOT"], gatedFields: ["PITOT_AIRSPEED"] },
    { buildOptions: ["USE_POSITION_HOLD"], gatedFields: ["POS_HOLD_READY"] },
    { buildOptions: ["USE_GPS", "USE_FLIGHT_PLAN"], gatedFields: WAYPOINT_FIELDS },
    {
        buildOptions: ["USE_GPS", "USE_FLIGHT_PLAN", "USE_OSD_HD", "USE_POSITION_HOLD", "USE_PITOT"],
        gatedFields: [...WAYPOINT_FIELDS, "NAV_MAP", "POS_HOLD_READY", "PITOT_AIRSPEED"],
    },
    { buildOptions: ["USE_RADAR"], gatedFields: [], laterFields: ["RADAR_PEER", "RADAR_HUD"] },
    {
        buildOptions: ["USE_PITOT", "USE_RADAR"],
        gatedFields: ["PITOT_AIRSPEED"],
        laterFields: ["RADAR_PEER", "RADAR_HUD"],
    },
];

function selectFields(apiVersion: string, buildOptions: string[] = []): string[] {
    const { config } = useFlightControllerStore();
    config.apiVersion = apiVersion;
    config.buildOptions = buildOptions;
    OSD.loadDisplayFields();
    OSD.chooseFields();
    return OSD.constants.DISPLAY_FIELDS.map((field) => field.name);
}

describe("OSD decimal compass bar", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        useFlightControllerStore().resetState();
        SYM.loadSymbols();
        OSD.initData();
        OSD.data.video_system = OSD.constants.VIDEO_TYPES.indexOf("PAL");
        OSD.data.osd_profiles = { number: 3, selected: 0 };
        // The previews of the other elements read these.
        OSD.data.timers = [0, 1].map((index) => ({ index, src: index, precision: 0, alarm: 0 }));
        OSD.data.parameters = { overlayRadioMode: 0, cameraFrameWidth: 24, cameraFrameHeight: 11 };
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("is not offered before API 1.50", () => {
        expect(selectFields(API_VERSION_1_49)).not.toContain(ELEMENT);
    });

    it.each(FIRMWARE_LAYOUTS)(
        "follows the firmware enum order with $buildOptions",
        ({ buildOptions, gatedFields, laterFields = [] }) => {
            const names = selectFields(API_VERSION_1_50, buildOptions);

            expect(names.slice(names.indexOf("BATTERY_PROFILE_NAME") + 1)).toEqual([
                ...gatedFields,
                ELEMENT,
                ...laterFields,
            ]);
        },
    );

    it("is listed once when the fields are chosen again on reconnect", () => {
        selectFields(API_VERSION_1_50);
        const names = selectFields(API_VERSION_1_50);

        expect(names.filter((name) => name === ELEMENT)).toHaveLength(1);
    });

    it("previews what the firmware draws when facing north", () => {
        selectFields(API_VERSION_1_50);
        const { preview } = OSD.ALL_DISPLAY_FIELDS[ELEMENT];
        const text = typeof preview === "function" ? preview(OSD.data) : preview;

        expect(text).toBe("270\x1d0\x1d\x1c90");
        expect(text).toHaveLength(9);
    });

    it("has English texts for its name and description", () => {
        selectFields(API_VERSION_1_50);
        const { text, desc } = OSD.ALL_DISPLAY_FIELDS[ELEMENT];

        expect(messages).toHaveProperty([text, "message"], expect.stringMatching(/\S/));
        expect(messages).toHaveProperty([desc, "message"], expect.stringMatching(/\S/));
    });

    it.each(FIRMWARE_LAYOUTS)(
        "reads and writes its own firmware slot with $buildOptions",
        async ({ buildOptions, gatedFields }) => {
            const names = selectFields(API_VERSION_1_50, buildOptions);
            const slot = names.indexOf("BATTERY_PROFILE_NAME") + 1 + gatedFields.length;
            const positions: number[] = Array(slot + 1).fill(0);
            positions[slot] = 0x2825; // Profiles 1 and 3, x = 5, y = 1.

            OSD.data.displayItems = [];
            OSD.msp.processOsdElements(OSD.data, positions);

            const item = OSD.data.displayItems[slot];
            expect(item).toMatchObject({
                name: ELEMENT,
                index: slot,
                position: 35,
                isVisible: [true, false, true],
            });

            const store = useOsdStore();
            store.videoSystem = OSD.data.video_system!;
            store.osdProfiles.number = 3;
            store.updateDisplaySize();
            store.displayItems = [item as OsdDisplayItem];
            item.position = 67; // x = 7, y = 2.
            const send = vi.spyOn(MSP, "promise").mockResolvedValue(undefined);

            await store.saveAllConfig();

            expect(send).toHaveBeenCalledWith(MSPCodes.MSP_SET_OSD_CONFIG, [slot, 0x47, 0x28]);
        },
    );
});
