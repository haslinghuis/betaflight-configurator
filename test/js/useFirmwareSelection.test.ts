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

import { afterEach, describe, expect, it, vi } from "vitest";
import { reactive } from "vue";
import { useFirmwareSelection, type FirmwareSelectionDeps } from "../../src/composables/useFirmwareSelection";
import { createFlasherState, type TargetDetail } from "../../src/components/tabs/firmware-flasher/flasherState";
import type BuildApi from "../../src/js/BuildApi";

/** A promise that the test settles. */
function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

const detail = (over: Partial<TargetDetail> = {}): TargetDetail => ({
    target: "MATEKH743",
    release: "4.6.0",
    cloudBuild: true,
    releaseType: "Unstable",
    configuration: ["board_name MATEKH743"],
    ...over,
});

function setup() {
    const api = {
        loadTarget: vi.fn(),
        loadCommits: vi.fn(),
        loadOptions: vi.fn().mockResolvedValue({ radioProtocols: [] }),
        loadOptionsByBuildKey: vi.fn(),
    };
    const state = createFlasherState();
    const selection = reactive({ selectedBoard: "MATEKH743" as string | null, selectedFirmwareVersion: "4.6.0" });
    const deps = {
        state,
        buildApi: api as unknown as BuildApi,
        selection,
        cloudBuildState: { cloudBuildKey: null },
        firmwareFlashing: { getParsedHex: vi.fn(), clearFirmwareState: vi.fn() },
        $t: (key: string) => key,
        FLASH_MESSAGE_TYPES: { NEUTRAL: "NEUTRAL", VALID: "VALID", INVALID: "INVALID", ACTION: "ACTION" },
        validateBuildKey: () => false,
        enableFlashButton: vi.fn(),
        enableLoadRemoteFileButton: vi.fn(),
        enableLoadFileButton: vi.fn(),
        clearLoadedFirmwareInfo: vi.fn(),
        flashingMessage: vi.fn(),
        clearBoardConfig: vi.fn(),
        setBoardConfig: vi.fn(),
        showReleaseNotes: vi.fn(),
        loadFailed: vi.fn(),
        updateTargetQualification: vi.fn(),
        buildOptions: vi.fn(),
    } as unknown as FirmwareSelectionDeps;
    const { selectFirmware } = useFirmwareSelection(deps);
    return { api, state, selection, deps, selectFirmware };
}

describe("useFirmwareSelection.selectFirmware", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("writes nothing for a version that is no longer selected", async () => {
        const { api, state, selection, deps, selectFirmware } = setup();
        const target = deferred<TargetDetail>();
        api.loadTarget.mockReturnValue(target.promise);

        const done = selectFirmware("4.6.0");
        selection.selectedFirmwareVersion = "4.5.2";
        target.resolve(detail({ cloudBuild: false }));
        await done;

        expect(state.targetDetail).toBeNull();
        expect(deps.setBoardConfig).not.toHaveBeenCalled();
        expect(deps.showReleaseNotes).not.toHaveBeenCalled();
        expect(deps.buildOptions).not.toHaveBeenCalled();
    });

    it("applies no build options for a board that is no longer selected", async () => {
        const { api, selection, deps, selectFirmware } = setup();
        api.loadTarget.mockResolvedValue(detail({ cloudBuild: false }));
        const options = deferred<unknown>();
        api.loadOptions.mockReturnValue(options.promise);

        const done = selectFirmware("4.6.0");
        await vi.waitFor(() => expect(api.loadOptions).toHaveBeenCalled());
        selection.selectedBoard = "SPEEDYBEEF405V4";
        options.resolve({ radioProtocols: [] });
        await done;

        expect(deps.buildOptions).not.toHaveBeenCalled();
    });

    it("shows no error for a failed fetch of a selection that changed", async () => {
        const { api, selection, deps, selectFirmware } = setup();
        const target = deferred<TargetDetail>();
        api.loadTarget.mockReturnValue(target.promise);
        vi.spyOn(console, "error").mockImplementation(() => {});

        const done = selectFirmware("4.6.0");
        selection.selectedBoard = "SPEEDYBEEF405V4";
        target.reject(new Error("404"));
        await done;

        expect(deps.loadFailed).not.toHaveBeenCalled();
        expect(deps.updateTargetQualification).not.toHaveBeenCalled();
    });

    it("shows the error for a failed fetch of the selection", async () => {
        const { api, deps, selectFirmware } = setup();
        api.loadTarget.mockRejectedValue(new Error("404"));
        vi.spyOn(console, "error").mockImplementation(() => {});

        await selectFirmware("4.6.0");

        expect(deps.loadFailed).toHaveBeenCalledTimes(1);
        expect(deps.updateTargetQualification).toHaveBeenCalledWith(null);
    });

    it("clears the target detail, the build server config and the commit pick when the selection changes", async () => {
        const { api, state, deps, selectFirmware } = setup();
        state.targetDetail = detail({ release: "4.5.2" });
        state.selectedCommit = { label: "fix", value: "abc123" };
        state.commitOptions = [{ label: "fix", value: "abc123" }];
        const target = deferred<TargetDetail>();
        api.loadTarget.mockReturnValue(target.promise);

        const done = selectFirmware("4.6.0");

        // Cleared before the fetch ends: Load Online must not build the earlier selection.
        expect(state.targetDetail).toBeNull();
        expect(deps.clearBoardConfig).toHaveBeenCalledTimes(1);
        expect(state.selectedCommit).toBeUndefined();
        expect(state.commitOptions).toEqual([]);

        target.resolve(detail());
        await done;
    });

    it("keeps a local board config when the selection changes", async () => {
        const { api, state, deps, selectFirmware } = setup();
        state.isConfigLocal = true;
        api.loadTarget.mockResolvedValue(detail());

        await selectFirmware("4.6.0");

        expect(deps.clearBoardConfig).not.toHaveBeenCalled();
        expect(deps.setBoardConfig).not.toHaveBeenCalled();
    });

    it("leaves the release buildable when the commit fetch fails", async () => {
        const { api, state, deps, selectFirmware } = setup();
        state.expertMode = true;
        api.loadTarget.mockResolvedValue(detail());
        api.loadCommits.mockRejectedValue(new Error("500"));
        vi.spyOn(console, "error").mockImplementation(() => {});

        await selectFirmware("4.6.0");

        expect(state.targetDetail).toEqual(detail());
        expect(state.commitSelectionVisible).toBe(true);
        expect(state.commitOptions).toEqual([]);
        expect(deps.loadFailed).not.toHaveBeenCalled();
        expect(deps.enableLoadRemoteFileButton).toHaveBeenLastCalledWith(true);
    });
});
