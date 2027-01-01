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

import { computed, reactive, ref, watch } from "vue";
import { useTranslation } from "i18next-vue";
import type { CommandResult } from "../js/protocols/mavlink/commands";
import { MAV_RESULT } from "../js/protocols/mavlink/definitions";
import { useMavlinkStore } from "../stores/mavlink";

export interface CommandOutcome {
    ok: boolean;
    text: string;
}

/** The text key for how the vehicle answered a command. */
function resultKey(result: CommandResult, unsupportedKey: string, acceptedKey: string): string {
    switch (result.result) {
        case MAV_RESULT.ACCEPTED:
            return acceptedKey;
        case MAV_RESULT.TEMPORARILY_REJECTED:
            return "mavlinkResultTemporarilyRejected";
        case MAV_RESULT.UNSUPPORTED:
            return unsupportedKey;
        case null:
            return result.superseded ? "mavlinkResultSuperseded" : "mavlinkResultNoAnswer";
        default:
            return "mavlinkResultRefused";
    }
}

/**
 * Runs vehicle commands and words the vehicle's answer for the user. The outcome shown is the
 * newest command's: an urgent command can be sent while another one waits, and the older one's answer
 * must not be read as the newer one's.
 */
export function useMavlinkCommandOutcome() {
    const { t } = useTranslation();
    const mavlink = useMavlinkStore();
    /** The commands waiting for their answer: Pause or Land can be sent while another one waits. */
    const pending = ref(0);
    const busy = computed(() => pending.value > 0);
    /** How many of each command wait, by the command's name: its button shows progress meanwhile. */
    const waiting = reactive(new Map<string, number>());
    const isRunning = (command: string) => (waiting.get(command) ?? 0) > 0;
    let newest = 0;
    const outcome = ref<CommandOutcome | null>(null);

    // An outcome belongs to the vehicle the command went to; another vehicle taking over clears it.
    watch(
        () => mavlink.vehicleId,
        () => (outcome.value = null),
    );

    /**
     * @param command - the message key of the command's name, as on its button: the outcome names it,
     * since a command sent from the other panel, or an urgent one, can end this one
     * @param unsupportedKey - the message for MAV_RESULT_UNSUPPORTED, when a command has a known reason for it
     * @param acceptedKey - the message for MAV_RESULT_ACCEPTED, when the user has to do more
     */
    async function run(
        command: string,
        task: () => Promise<CommandResult>,
        unsupportedKey = "mavlinkResultUnsupported",
        acceptedKey = "mavlinkResultAccepted",
    ): Promise<void> {
        pending.value++;
        waiting.set(command, (waiting.get(command) ?? 0) + 1);
        outcome.value = null;
        const vehicleId = mavlink.vehicleId;
        const call = ++newest;
        try {
            const result = await task();
            // A command cancelled by a vehicle change says nothing about the vehicle now shown.
            if (mavlink.vehicleId === vehicleId && call === newest) {
                outcome.value = {
                    ok: result.result === MAV_RESULT.ACCEPTED,
                    // Both parts are the app's own texts: escaping would show "m&#x2F;s" for "m/s".
                    text: t("mavlinkResultFor", {
                        command: t(command),
                        result: t(resultKey(result, unsupportedKey, acceptedKey)),
                        interpolation: { escapeValue: false },
                    }),
                };
            }
        } finally {
            pending.value--;
            waiting.set(command, (waiting.get(command) ?? 1) - 1);
        }
    }

    return { busy, outcome, run, isRunning };
}
