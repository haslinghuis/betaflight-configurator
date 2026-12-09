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

import type BuildApi from "../js/BuildApi";
import type {
    FlasherState,
    TargetDetail,
    BuildOptionsResponse,
} from "../components/tabs/firmware-flasher/flasherState";
import type { FirmwareVersionOption } from "./useBoardSelection";
import type { FlashMessageTypes, useFirmwareFlashing } from "./useFirmwareFlashing";

type CommitList = Awaited<ReturnType<BuildApi["loadCommits"]>>;

/** What the firmware selection reads and calls in the flasher tab. */
export interface FirmwareSelectionDeps {
    state: FlasherState;
    buildApi: BuildApi;
    /** The board and version selection (useBoardSelection state). */
    selection: { selectedBoard?: string | null; selectedFirmwareVersion?: string };
    /** The cloud build state (useCloudBuild state). */
    cloudBuildState: { cloudBuildKey: string | null };
    firmwareFlashing: Pick<ReturnType<typeof useFirmwareFlashing>, "getParsedHex" | "clearFirmwareState">;
    $t: (key: string) => string;
    FLASH_MESSAGE_TYPES: FlashMessageTypes;
    validateBuildKey: () => boolean;
    enableFlashButton: (enabled: boolean) => void;
    enableLoadRemoteFileButton: (enabled: boolean) => void;
    enableLoadFileButton: (enabled: boolean) => void;
    clearLoadedFirmwareInfo: () => void;
    flashingMessage: (message: string | null, type: string) => void;
    clearBoardConfig: () => void;
    setBoardConfig: (config: string[], filename?: string) => void;
    showReleaseNotes: (summary: TargetDetail | null | undefined) => void;
    loadFailed: () => void;
    updateTargetQualification: (targetName: string | null | undefined) => void;
    buildOptions: (data: BuildOptionsResponse | null | undefined) => void;
}

/**
 * The firmware selection of the flasher tab: selectFirmware() fetches the target detail, the
 * commits and the build options of the selected board and release, and shows them.
 */
export function useFirmwareSelection(deps: FirmwareSelectionDeps) {
    /**
     * Fetches the commits of an unstable cloud build release, when expert mode shows them.
     * The commit list is optional: when its fetch fails, the release stays buildable at its
     * default commit, with an empty list.
     * @returns undefined when the commit list is not shown; else the commits (null when the
     *   build server has none, or the fetch failed)
     */
    const fetchCommitsToShow = async (detail: TargetDetail): Promise<CommitList | undefined> => {
        if (detail.cloudBuild !== true || !deps.state.expertMode || detail.releaseType !== "Unstable") {
            return undefined;
        }
        try {
            return await deps.buildApi.loadCommits(detail.release);
        } catch (error) {
            console.error("Failed to load commits:", error);
            return null;
        }
    };

    /**
     * Shows a target detail and what came with it. It writes all the state at once, after all
     * the fetches, so that a result for a selection that changed writes nothing.
     * @param detail - the target detail; nothing when there is none
     * @param commits - from fetchCommitsToShow()
     */
    const applyTargetDetail = (detail: TargetDetail | null | undefined, commits?: CommitList) => {
        if (!detail) {
            deps.enableLoadRemoteFileButton(false);
            return;
        }

        deps.state.targetDetail = detail;

        if (detail.cloudBuild === true) {
            if (commits !== undefined) {
                if (commits) {
                    deps.state.commitOptions = commits.map((commit: { message: string; sha: string }) => ({
                        label: commit.message.split("\n")[0],
                        value: commit.sha,
                    }));
                }
                deps.state.commitSelectionVisible = true;
            } else {
                deps.state.commitSelectionVisible = false;
            }
            deps.state.expertOptionsVisible = deps.state.expertMode;
            // Reset core build mode when switching to a new cloud build target
            deps.state.coreBuildMode = false;
        }

        if (detail.configuration && !deps.state.isConfigLocal) {
            deps.setBoardConfig(detail.configuration);
        }

        deps.enableLoadRemoteFileButton(true);
        deps.enableLoadFileButton(true);
        deps.showReleaseNotes(detail);
    };

    /** Fetches the target detail of a release, and the commits that come with it. */
    const fetchTarget = async (target: string, releaseStr: string) => {
        const detail = await deps.buildApi.loadTarget(target, releaseStr);
        const commits = detail ? await fetchCommitsToShow(detail) : undefined;
        return { detail, commits };
    };

    /** Fetches the build options of a release: those of the build key when it has them. */
    const fetchBuildOptions = async (releaseStr: string) => {
        // validateBuildKey() already requires a 32-character key; the local check narrows it.
        const buildKey = deps.cloudBuildState.cloudBuildKey;
        if (buildKey && deps.validateBuildKey()) {
            const options = await deps.buildApi.loadOptionsByBuildKey(releaseStr, buildKey);
            if (options) {
                return options;
            }
        }
        return deps.buildApi.loadOptions(releaseStr);
    };

    const selectFirmware = async (release: string | FirmwareVersionOption | undefined) => {
        // Extract release string from object if needed
        const releaseStr = typeof release === "string" ? release : release?.release;

        if (!deps.state.localFirmwareLoaded) {
            deps.enableFlashButton(false);
            deps.clearLoadedFirmwareInfo();
            deps.flashingMessage(deps.$t("firmwareFlasherLoadFirmwareFile"), deps.FLASH_MESSAGE_TYPES.NEUTRAL);
            if (deps.firmwareFlashing.getParsedHex()?.bytes_total) {
                // Changing the board triggers a version change, so we need only dump it here.
                deps.firmwareFlashing.clearFirmwareState();
            }
        }

        const target = deps.selection.selectedBoard;
        // The target detail is that of the selected board and release. Clear it now, before
        // the fetches: until the new one arrives (or when a fetch fails), Load Online must not
        // build the release that was selected before.
        deps.state.targetDetail = null;
        // The board config from the build server comes with the target detail, so it goes with
        // it: a new release without a configuration, or a failed fetch, must not leave the config
        // of the previous selection to be written into the next flash. A local config file stays.
        if (!deps.state.isConfigLocal) {
            deps.clearBoardConfig();
        }
        // A commit belongs to the release it was picked for (also a custom PR or branch entry).
        // Without a pick, the build server builds the release at its default commit.
        deps.state.selectedCommit = undefined;
        deps.state.commitOptions = [];

        // With no board or release there is nothing to ask the build server for. The requests
        // used to go out anyway, as ".../undefined", and their 404s ended in the same state.
        if (!target || !releaseStr) {
            applyTargetDetail(null);
            return;
        }

        // The selection can change during each fetch below (another board, another version).
        // A result for a board or version that is no longer selected must not replace the
        // state of the selected one, so each fetch is followed by this check, and the state
        // is written only after it.
        const stillSelected = () =>
            deps.selection.selectedBoard === target && deps.selection.selectedFirmwareVersion === releaseStr;

        let fetched: Awaited<ReturnType<typeof fetchTarget>>;
        try {
            fetched = await fetchTarget(target, releaseStr);
        } catch (error) {
            console.error("Failed to load target:", error);
            // A failure for a board or version that is no longer selected is not shown.
            if (stillSelected()) {
                deps.loadFailed();
                deps.updateTargetQualification(null);
            }
            return;
        }
        if (!stillSelected()) {
            return;
        }
        applyTargetDetail(fetched.detail, fetched.commits);

        try {
            const options = await fetchBuildOptions(releaseStr);
            if (stillSelected()) {
                deps.buildOptions(options);
            }
        } catch (error) {
            console.error("Failed to load build options:", error);
        }
    };

    return { selectFirmware };
}
