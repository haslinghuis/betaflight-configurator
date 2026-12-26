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
import { createPinia, setActivePinia } from "pinia";
import { useDialogStore } from "../../src/stores/dialog";

describe("dialog store", () => {
    let store: ReturnType<typeof useDialogStore>;

    beforeEach(() => {
        setActivePinia(createPinia());
        store = useDialogStore();
    });

    it("starts with no dialog open", () => {
        expect(store.activeDialog).toBeNull();
    });

    describe("open", () => {
        it("records the type, props and listeners it was given", () => {
            const yes = vi.fn();
            const no = vi.fn();

            store.open("YesNoDialog", { title: "Title", text: "Body" }, { yes, no });

            expect(store.activeDialog).toMatchObject({
                type: "YesNoDialog",
                props: { title: "Title", text: "Body" },
            });
            expect(store.activeDialog?.listeners.yes).toBe(yes);
            expect(store.activeDialog?.listeners.no).toBe(no);
        });

        it("returns a different id for each dialog", () => {
            const first = store.open("WaitDialog");
            const second = store.open("RebootDialog");

            expect(second).not.toBe(first);
            expect(store.activeDialog?.id).toBe(second);
        });

        it("defaults to empty props and listeners", () => {
            store.open("RebootDialog");

            expect(store.activeDialog?.props).toEqual({});
            expect(store.activeDialog?.listeners).toEqual({});
        });

        it("does not share default props between dialogs", () => {
            store.open("RebootDialog");
            const first = store.activeDialog?.props;
            store.open("RebootDialog");

            expect(store.activeDialog?.props).not.toBe(first);
        });

        it("shows a new dialog on top, with its own props and listeners", () => {
            store.open("YesNoDialog", { title: "First", yesText: "Go" }, { yes: vi.fn() });

            store.open("InformationDialog", { title: "Second" });

            expect(store.activeDialog?.type).toBe("InformationDialog");
            expect(store.activeDialog?.props).toEqual({ title: "Second" });
            expect(store.activeDialog?.listeners).toEqual({});
        });

        it("shows a repeated message once", () => {
            store.open("InformationDialog", { title: "Failed" });
            store.open("InformationDialog", { title: "Failed" });

            expect(store.dialogs).toHaveLength(1);
        });
    });

    describe("close", () => {
        it("shows the dialog below again, with its listeners", () => {
            const yes = vi.fn();
            store.open("YesNoDialog", { title: "First" }, { yes });
            store.open("InformationDialog", { title: "Second" });

            store.close();

            expect(store.activeDialog?.props).toEqual({ title: "First" });
            expect(store.activeDialog?.listeners.yes).toBe(yes);
        });

        it("closes a dialog below another one by its id", () => {
            const first = store.open("WaitDialog", { title: "First" });
            store.open("InformationDialog", { title: "Second" });

            store.close(first);

            expect(store.dialogs.map((dialog) => dialog.props.title)).toEqual(["Second"]);
        });

        it("leaves the other dialogs open when the id is closed already", () => {
            const first = store.open("WaitDialog", { title: "First" });
            store.close(first);
            store.open("InformationDialog", { title: "Second" });

            store.close(first);

            expect(store.activeDialog?.props.title).toBe("Second");
        });

        it("clears the open dialog", () => {
            store.open("InformationDialog", { title: "Title" });

            store.close();

            expect(store.activeDialog).toBeNull();
        });

        it("is harmless when nothing is open", () => {
            store.close();

            expect(store.activeDialog).toBeNull();
        });
    });

    describe("updateProps", () => {
        it("merges into the open dialog's props, new values winning", () => {
            const id = store.open("WaitDialog", { title: "Waiting", cancelText: "Cancel" });

            store.updateProps(id, { title: "Still waiting", showCancel: true });

            expect(store.activeDialog?.props).toEqual({
                title: "Still waiting",
                cancelText: "Cancel",
                showCancel: true,
            });
        });

        it("leaves the caller's original props object untouched", () => {
            const props = { title: "Waiting" };
            const id = store.open("WaitDialog", props);

            store.updateProps(id, { title: "Done" });

            expect(props).toEqual({ title: "Waiting" });
        });

        it("keeps the type, id and listeners", () => {
            const cancel = vi.fn();
            const id = store.open("WaitDialog", { title: "Waiting" }, { cancel });

            store.updateProps(id, { title: "Done" });

            expect(store.activeDialog?.type).toBe("WaitDialog");
            expect(store.activeDialog?.id).toBe(id);
            expect(store.activeDialog?.listeners.cancel).toBe(cancel);
        });

        it("changes a dialog below another one", () => {
            const id = store.open("WaitDialog", { title: "Waiting" });
            store.open("InformationDialog", { title: "Second" });

            store.updateProps(id, { title: "Done" });

            expect(store.dialogs.map((dialog) => dialog.props.title)).toEqual(["Done", "Second"]);
        });

        it("does not open a dialog when none is open", () => {
            store.updateProps(1, { title: "Orphan" });

            expect(store.activeDialog).toBeNull();
        });
    });
});
