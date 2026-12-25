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

vi.mock("../../src/js/gui_log", () => ({ gui_log: vi.fn() }));
vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));
vi.mock("../../src/js/msp", () => ({ default: { send_cli_command: vi.fn() } }));
// Keep the import graph light: useMspCliSession imports the connection session.
vi.mock("../../src/js/connection_session", () => ({
    prepareRebootReconnect: vi.fn(() => ({ schedule: vi.fn(), cancel: vi.fn() })),
}));
// The real send() and findCliError() run on the mocked MSP, so a reply with ###ERROR is checked.
vi.mock("../../src/composables/useMspCliSession", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/composables/useMspCliSession")>()),
    saveAndReconnect: vi.fn(async () => ({ ok: true, error: null })),
    exitAndReconnect: vi.fn(async () => {}),
}));

// The waypoint list is module-scope shared state, so every test gets a fresh module.
async function loadFlightPlan() {
    vi.resetModules();
    const module = await import("../../src/composables/useFlightPlan");
    const { default: MSP } = await import("../../src/js/msp");
    const { saveAndReconnect, exitAndReconnect } = await import("../../src/composables/useMspCliSession");
    const { gui_log } = await import("../../src/js/gui_log");
    return {
        ...module,
        MSP: vi.mocked(MSP),
        saveAndReconnect: vi.mocked(saveAndReconnect),
        exitAndReconnect: vi.mocked(exitAndReconnect),
        guiLog: vi.mocked(gui_log),
    };
}

describe("useFlightPlan", () => {
    beforeEach(() => {
        localStorage.clear();
        vi.spyOn(console, "log").mockImplementation(() => {});
    });

    it("fills the slots a positional waypoint leaves out with defaults", async () => {
        const { useFlightPlan } = await loadFlightPlan();
        const plan = useFlightPlan();

        expect(plan.addWaypoint({ type: "flyover" })).toBe(true);

        expect(plan.waypoints.value[0]).toMatchObject({
            latitude: 0,
            longitude: 0,
            altitude: 400,
            speed: 10,
            type: "flyover",
            order: 0,
        });
    });

    it("rejects out-of-range coordinates and negative altitude", async () => {
        const { useFlightPlan } = await loadFlightPlan();
        const plan = useFlightPlan();

        expect(plan.addWaypoint({ latitude: 91, longitude: 0 })).toBe(false);
        expect(plan.addWaypoint({ latitude: 0, longitude: -181 })).toBe(false);
        expect(plan.addWaypoint({ latitude: 0, longitude: 0, altitude: -1 })).toBe(false);
        expect(plan.waypoints.value).toHaveLength(0);
    });

    it("rejects non-finite coordinates and altitude", async () => {
        const { useFlightPlan } = await loadFlightPlan();
        const plan = useFlightPlan();

        expect(plan.addWaypoint({ latitude: Number.NaN, longitude: 0 })).toBe(false);
        expect(plan.addWaypoint({ latitude: 0, longitude: Number.NaN })).toBe(false);
        expect(plan.addWaypoint({ latitude: 0, longitude: 0, altitude: Number.NaN })).toBe(false);
        expect(plan.addWaypoint({ latitude: 0, longitude: 0, altitude: Infinity })).toBe(false);
        expect(plan.waypoints.value).toHaveLength(0);
    });

    it("requires the one slot a modifier waypoint uses", async () => {
        const { useFlightPlan } = await loadFlightPlan();
        const plan = useFlightPlan();

        expect(plan.addWaypoint({ type: "alt_change" })).toBe(false);
        expect(plan.addWaypoint({ type: "delay" })).toBe(false);
        expect(plan.addWaypoint({ type: "yaw_rate" })).toBe(false);
        // Coordinates are not checked for modifiers: they carry no horizontal position.
        expect(plan.addWaypoint({ type: "alt_change", altitude: 500, latitude: 1000 })).toBe(true);
    });

    it("adds a return to launch without a position", async () => {
        const { useFlightPlan, hasWaypointPosition } = await loadFlightPlan();
        const plan = useFlightPlan();

        expect(plan.addWaypoint({ type: "rtl", latitude: 1000 })).toBe(true);
        expect(hasWaypointPosition("rtl")).toBe(false);
        expect(hasWaypointPosition("delay")).toBe(false);
        expect(hasWaypointPosition("land")).toBe(true);
        expect(hasWaypointPosition(undefined)).toBe(true);
        expect(plan.positionalWaypoints.value).toHaveLength(0);
    });

    it("treats a missing type as positional", async () => {
        const { isModifierWaypointType } = await loadFlightPlan();

        expect(isModifierWaypointType(undefined)).toBe(false);
        expect(isModifierWaypointType("delay")).toBe(true);
        expect(isModifierWaypointType("flyover")).toBe(false);
    });

    it("round-trips waypoints through the CLI in firmware units", async () => {
        const { useFlightPlan, MSP } = await loadFlightPlan();
        const sent: string[] = [];
        MSP.send_cli_command.mockImplementation((command, callback) => {
            sent.push(command);
            callback?.(command === "waypoint list" ? replayed : ["ok"]);
        });
        let replayed: string[] = [];

        const plan = useFlightPlan();
        plan.addWaypoint({ latitude: 47.1234567, longitude: 8.7654321, altitude: 100, speed: 20, type: "hold" });
        plan.addWaypoint({ type: "yaw_rate", speed: 30 });
        plan.addWaypoint({ type: "rtl" });
        await plan.saveToFC();

        const inserts = sent.filter((command) => command.startsWith("waypoint insert "));
        expect(inserts).toEqual([
            "waypoint insert 0 47.1234567 8.7654321 3048 1029 HOLD 0 ORBIT",
            "waypoint insert 1 0.0000000 0.0000000 12192 30 YAW_RATE 0 NONE",
            "waypoint insert 2 0.0000000 0.0000000 12192 514 RTL 0 NONE",
        ]);

        replayed = inserts;
        await plan.loadFromFC();

        expect(plan.waypoints.value.map(({ uid: _uid, ...wp }) => wp)).toEqual([
            {
                latitude: 47.1234567,
                longitude: 8.7654321,
                altitude: 100,
                speed: 20,
                type: "hold",
                duration: 0,
                pattern: "orbit",
                order: 0,
            },
            {
                latitude: 0,
                longitude: 0,
                altitude: 400,
                speed: 30,
                type: "yaw_rate",
                duration: 0,
                pattern: "none",
                order: 1,
            },
            {
                latitude: 0,
                longitude: 0,
                altitude: 400,
                speed: 10,
                type: "rtl",
                duration: 0,
                pattern: "none",
                order: 2,
            },
        ]);
    });

    it("omits default vrate/yaw on save for 2026.6 compatibility while preserving NONE and non-default values", async () => {
        const { useFlightPlan, MSP, saveAndReconnect } = await loadFlightPlan();
        const fcLines = [
            "waypoint insert 0 52.1000000 5.1000000 3048 0 FLYOVER 0 NONE 0 DEFAULT",
            "waypoint insert 1 52.1000000 5.2000000 6096 1029 FLYBY 0 NONE 250 FACE_NEXT",
            "waypoint insert 2 52.1000000 5.3000000 3048 0 HOLD 600 NONE 0 DEFAULT",
        ];
        const sent: string[] = [];
        MSP.send_cli_command.mockImplementation((command, callback) => {
            sent.push(command);
            callback?.(command === "waypoint list" ? fcLines : ["ok"], null);
        });

        const plan = useFlightPlan();
        await plan.loadFromFC();

        expect(plan.waypoints.value.map(({ uid: _uid, ...wp }) => wp)).toEqual([
            {
                latitude: 52.1,
                longitude: 5.1,
                altitude: 100,
                speed: 0,
                type: "flyover",
                duration: 0,
                pattern: "none",
                vertRate: 0,
                yawBehaviour: "DEFAULT",
                order: 0,
            },
            {
                latitude: 52.1,
                longitude: 5.2,
                altitude: 200,
                speed: 20,
                type: "flyby",
                duration: 0,
                pattern: "none",
                vertRate: 250,
                yawBehaviour: "FACE_NEXT",
                order: 1,
            },
            {
                latitude: 52.1,
                longitude: 5.3,
                altitude: 100,
                speed: 0,
                type: "hold",
                duration: 1,
                pattern: "none",
                vertRate: 0,
                yawBehaviour: "DEFAULT",
                order: 2,
            },
        ]);

        sent.length = 0;
        await plan.saveToFC();

        const inserts = sent.filter((command) => command.startsWith("waypoint insert "));
        expect(inserts).toEqual([
            "waypoint insert 0 52.1000000 5.1000000 3048 0 FLYOVER 0 NONE",
            "waypoint insert 1 52.1000000 5.2000000 6096 1029 FLYBY 0 NONE 250 FACE_NEXT",
            "waypoint insert 2 52.1000000 5.3000000 3048 0 HOLD 600 NONE",
        ]);
        expect(saveAndReconnect).toHaveBeenCalledTimes(1);
    });

    it("ignores non-digit vrate tokens and uses type-aware pattern fallback on unknown CLI patterns", async () => {
        const { useFlightPlan, MSP } = await loadFlightPlan();
        const fcLines = [
            "waypoint insert 0 52.1000000 5.1000000 3048 0 FLYOVER 0 NONE 250abc FACE_NEXT",
            "waypoint insert 1 52.1000000 5.2000000 3048 0 HOLD 600 UNKNOWN_PATTERN",
        ];
        MSP.send_cli_command.mockImplementation((command, callback) => {
            callback?.(command === "waypoint list" ? fcLines : ["ok"], null);
        });

        const plan = useFlightPlan();
        await plan.loadFromFC();

        expect(plan.waypoints.value[0].vertRate).toBeUndefined();
        expect(plan.waypoints.value[0].yawBehaviour).toBeUndefined();
        expect(plan.waypoints.value[1].pattern).toBe("circle");
    });

    describe("the save on the FC reboots it, and the app reconnects", () => {
        async function planWithCli() {
            const loaded = await loadFlightPlan();
            const sent: string[] = [];
            loaded.MSP.send_cli_command.mockImplementation((command, callback) => {
                sent.push(command);
                callback?.(["ok"]);
            });
            return { ...loaded, sent, plan: loaded.useFlightPlan() };
        }

        it("saves the waypoints through saveAndReconnect", async () => {
            const { plan, sent, saveAndReconnect, guiLog } = await planWithCli();
            plan.addWaypoint({ type: "flyover" });

            await plan.saveToFC();

            expect(saveAndReconnect).toHaveBeenCalledTimes(1);
            expect(sent).not.toContain("save");
            expect(guiLog).toHaveBeenCalledWith("flightPlanSavedToFC");
        });

        it("clears the waypoints through saveAndReconnect", async () => {
            const { plan, MSP, sent, saveAndReconnect, guiLog } = await planWithCli();

            await plan.clearOnFC();

            expect(sent).toEqual(["waypoint clear"]);
            // A command to an FC that does not answer times out, and does not hold the CLI queue.
            expect(MSP.send_cli_command).toHaveBeenCalledWith(
                "waypoint clear",
                expect.any(Function),
                expect.objectContaining({ timeoutMs: expect.any(Number) }),
            );
            expect(saveAndReconnect).toHaveBeenCalledTimes(1);
            expect(guiLog).toHaveBeenCalledWith("flightPlanClearedFC");
        });

        // A failed save does not change the FC RAM again: no `exit` follows it.
        it("reports a failed save, and does not leave the CLI after it", async () => {
            const { plan, saveAndReconnect, exitAndReconnect, guiLog } = await planWithCli();
            saveAndReconnect.mockResolvedValueOnce({ ok: false, error: new Error("Timed out") });
            plan.addWaypoint({ type: "flyover" });

            await expect(plan.saveToFC()).rejects.toMatchObject({ saveFailureMessage: "flightPlanFCSaveError" });

            expect(guiLog).not.toHaveBeenCalledWith("flightPlanSavedToFC");
            expect(exitAndReconnect).not.toHaveBeenCalled();
        });

        // The FC refuses a waypoint (for example, an index that is not valid). It must not be
        // reported as saved, and no save may follow.
        it("reports a waypoint that the FC refuses, and does not save", async () => {
            const { plan, MSP, sent, saveAndReconnect, exitAndReconnect, guiLog } = await planWithCli();
            MSP.send_cli_command.mockImplementation((command, callback) => {
                sent.push(command);
                const refused = command.startsWith("waypoint insert");
                callback?.(refused ? ["###ERROR IN waypoint: INVALID INDEX"] : ["Waypoints cleared"], null);
            });
            plan.addWaypoint({ type: "flyover" });

            await expect(plan.saveToFC()).rejects.toMatchObject({ saveFailureMessage: "flightPlanFCSaveError" });

            expect(saveAndReconnect).not.toHaveBeenCalled();
            // The FC RAM holds a partial plan: `exit` drops it, and the FC reboots.
            expect(exitAndReconnect).toHaveBeenCalledTimes(1);
            expect(guiLog).not.toHaveBeenCalledWith("flightPlanSavedToFC");
        });

        // `waypoint clear` fails. The FC RAM can have changed, so the clear must not be saved.
        it("leaves the CLI with no save when the clear fails", async () => {
            const { plan, MSP, saveAndReconnect, exitAndReconnect } = await planWithCli();
            MSP.send_cli_command.mockImplementation((_command, callback) => {
                callback?.([], new Error("Timed out"));
            });

            await expect(plan.clearOnFC()).rejects.toMatchObject({ saveFailureMessage: "flightPlanFCSaveError" });

            expect(exitAndReconnect).toHaveBeenCalledTimes(1);
            expect(saveAndReconnect).not.toHaveBeenCalled();
        });

        // The port closed during the upload. `exit` cannot reach the FC: send none, and start no
        // reboot reconnect.
        it("does not leave the CLI when the port closed during the upload", async () => {
            const { plan, MSP, saveAndReconnect, exitAndReconnect } = await planWithCli();
            MSP.send_cli_command.mockImplementation((_command, callback) => {
                callback?.([], Object.assign(new Error("Serial connection closed"), { connectionClosed: true }));
            });
            plan.addWaypoint({ type: "flyover" });

            await expect(plan.saveToFC()).rejects.toMatchObject({ saveFailureMessage: "flightPlanFCSaveError" });

            expect(exitAndReconnect).not.toHaveBeenCalled();
            expect(saveAndReconnect).not.toHaveBeenCalled();
        });
    });
});
