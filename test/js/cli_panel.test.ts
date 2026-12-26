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

const { sendCliCommand, prepareRebootReconnect, scheduleReconnect, endSessionForModeReboot } = vi.hoisted(() => {
    const scheduleReconnect = vi.fn();
    return {
        sendCliCommand: vi.fn(),
        scheduleReconnect,
        prepareRebootReconnect: vi.fn(() => ({ schedule: scheduleReconnect })),
        endSessionForModeReboot: vi.fn(),
    };
});

// The real reply and command helpers of msp, with a mocked send.
vi.mock("../../src/js/msp", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/js/msp")>()),
    default: { send_cli_command: sendCliCommand },
}));
vi.mock("../../src/js/connection_session", () => ({ prepareRebootReconnect, endSessionForModeReboot }));
vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));

import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import GlobalDialogs from "../../src/components/dialogs/GlobalDialogs.vue";
import { useDialogStore } from "../../src/stores/dialog";
import { showCliPanel } from "../../src/js/cli_panel";
import type { CliCallback } from "../../src/js/msp";

const MODAL_STUB = { template: '<div><slot name="body" /><slot name="footer" /></div>' };

let wrapper: VueWrapper;

function runCommand(command: string): CliCallback {
    const input = wrapper.get<HTMLInputElement>("#cli-command");
    input.element.value = command;
    void input.trigger("keydown", { key: "Enter" });
    return sendCliCommand.mock.calls.at(-1)?.[1] as CliCallback;
}

const response = () => wrapper.get<HTMLTextAreaElement>("#cli-response").element.value;

describe("CLI panel", () => {
    beforeEach(async () => {
        sendCliCommand.mockReset();
        prepareRebootReconnect.mockClear();
        scheduleReconnect.mockClear();
        endSessionForModeReboot.mockClear();
        const pinia = createPinia();
        setActivePinia(pinia);
        wrapper = mount(GlobalDialogs, {
            global: {
                plugins: [pinia],
                stubs: { UModal: MODAL_STUB, Modal: MODAL_STUB, UButton: true, Button: true },
                mocks: { $t: (key: string) => key },
            },
        });
        showCliPanel();
        await flushPromises();
    });

    afterEach(() => wrapper.unmount());

    it("sends the command with a timeout, so an unanswered one cannot block the CLI queue", () => {
        runCommand("status");

        expect(sendCliCommand).toHaveBeenCalledWith("status", expect.any(Function), { timeoutMs: 5000 });
    });

    it("shows the response lines", async () => {
        runCommand("status")(["line 1", "line 2"]);
        await flushPromises();

        expect(response()).toBe("\nline 1\nline 2\n");
        expect(wrapper.get<HTMLInputElement>("#cli-command").element.value).toBe("");
    });

    it("starts the reboot reconnect when the reply ends on the Rebooting line", async () => {
        runCommand("save")(["", "# saving", "", "Rebooting"]);
        await vi.dynamicImportSettled();

        expect(prepareRebootReconnect).toHaveBeenCalledTimes(1);
        expect(scheduleReconnect).toHaveBeenCalledTimes(1);
        expect(endSessionForModeReboot).not.toHaveBeenCalled();
    });

    it.each(["bl", "BL rom", "msc"])(
        "ends the session with no reconnect when %s reboots the FC into a mode with no MSP",
        async (command) => {
            runCommand(command)(["", "Rebooting"]);
            await vi.dynamicImportSettled();

            expect(endSessionForModeReboot).toHaveBeenCalledTimes(1);
            expect(prepareRebootReconnect).not.toHaveBeenCalled();
        },
    );

    it("starts no reconnect for a command that does not reboot, or that fails", async () => {
        runCommand("status")(["line 1", ""]);
        runCommand("save")([], new Error("Timed out after 5000ms"));
        await vi.dynamicImportSettled();

        expect(prepareRebootReconnect).not.toHaveBeenCalled();
        expect(endSessionForModeReboot).not.toHaveBeenCalled();
    });

    it("shows the error when the command fails or times out", async () => {
        runCommand("status")([], new Error("Timed out after 5000ms"));
        await flushPromises();

        expect(response()).toBe("\nTimed out after 5000ms\n");
    });

    it("works after another dialog covered it, and shows a reply that came at that time", async () => {
        const dialogs = useDialogStore();
        const reply = runCommand("status");
        const notice = dialogs.open("InformationDialog", { title: "notice" });
        await flushPromises();
        expect(wrapper.find("#cli-command").exists()).toBe(false);
        reply(["line 1"]);

        dialogs.close(notice);
        await flushPromises();

        expect(response()).toBe("\nline 1\n");
        runCommand("version");
        expect(sendCliCommand).toHaveBeenLastCalledWith("version", expect.any(Function), { timeoutMs: 5000 });
    });

    it("does not send a command that is not complete when the input loses the focus", () => {
        const input = wrapper.get<HTMLInputElement>("#cli-command");
        input.element.value = "defau";
        void input.trigger("change");
        void input.trigger("blur");

        expect(sendCliCommand).not.toHaveBeenCalled();
    });

    it("opens only one panel when Ctrl+I comes again", async () => {
        runCommand("status")(["line 1"]);

        showCliPanel();
        await flushPromises();

        expect(useDialogStore().dialogs).toHaveLength(1);
        expect(response()).toBe("");
    });
});
