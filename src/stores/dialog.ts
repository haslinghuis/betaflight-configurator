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

import { defineStore } from "pinia";
import { computed, ref } from "vue";

/** Component names GlobalDialogs.vue can render. */
export type DialogType =
    | "YesNoDialog"
    | "UnsavedChangesDialog"
    | "InformationDialog"
    | "WaitDialog"
    | "RebootDialog"
    | "EscDshotDirectionDialog"
    | "MotorOutputReorderingDialog"
    | "ProfileSelectionDialog"
    | "RatesTypeDialog"
    | "CopyProfileDialog"
    | "ReportProblemsDialog"
    | "InteractiveDialog"
    | "BoardAlignmentWizardDialog";

export type DialogProps = Record<string, unknown>;

// `never[]` lets a listener declare whatever payload its dialog emits.
export type DialogListener = (...args: never[]) => unknown;

/** Keyed by emitted event name (e.g. `yes`), bound with `v-on`. */
export type DialogListeners = Record<string, DialogListener>;

export interface ActiveDialog {
    id: number;
    type: DialogType;
    props: DialogProps;
    listeners: DialogListeners;
}

export const useDialogStore = defineStore("dialog", () => {
    /** The open dialogs. The app shows the last one; a dialog below it shows again when it closes. */
    const dialogs = ref<ActiveDialog[]>([]);
    const activeDialog = computed<ActiveDialog | null>(() => dialogs.value.at(-1) ?? null);
    let lastId = 0;

    /**
     * Shows a dialog on top of the open ones. A dialog with the same type and props replaces the
     * open one, so that a repeated message shows once.
     * @returns the id for close()
     */
    function open(type: DialogType, props: DialogProps = {}, listeners: DialogListeners = {}): number {
        const id = ++lastId;
        const content = JSON.stringify(props);
        closeAll((dialog) => dialog.type === type && JSON.stringify(dialog.props) === content);
        dialogs.value.push({ id, type, props, listeners });
        return id;
    }

    /**
     * Closes one dialog. A listener of the dialog can omit the id, because its dialog is on top. Code
     * that closes a dialog later needs the id: another dialog can be on top by then.
     */
    function close(id = activeDialog.value?.id): void {
        closeAll((dialog) => dialog.id === id);
    }

    /** Closes each dialog that matches, also one below another dialog. */
    function closeAll(matches: (dialog: ActiveDialog) => boolean): void {
        dialogs.value = dialogs.value.filter((dialog) => !matches(dialog));
    }

    /** Changes the props of one dialog, also one below another dialog. */
    function updateProps(id: number, newProps: DialogProps): void {
        const dialog = dialogs.value.find((open) => open.id === id);
        if (dialog) {
            dialog.props = { ...dialog.props, ...newProps };
        }
    }

    return {
        dialogs,
        activeDialog,
        open,
        close,
        closeAll,
        updateProps,
    };
});
