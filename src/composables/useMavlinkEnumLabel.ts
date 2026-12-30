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

import { useTranslation } from "i18next-vue";
import { mavlinkEnumName } from "@/js/protocols/mavlink/enumName";

/**
 * A MAVLink enum value in words: the text of `<group>_<ENTRY>` (mavlinkSeverity_WARNING), or the
 * entry's protocol name for a value this version has no text for.
 */
export function useMavlinkEnumLabel() {
    const { t, i18next } = useTranslation();
    return (group: string, entries: Readonly<Record<string, number>>, value: number, prefix = ""): string => {
        const name = mavlinkEnumName(entries, value, prefix);
        const key = `${group}_${name}`;
        return i18next.exists(key) ? t(key) : name;
    };
}
