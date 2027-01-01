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

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { MspResponse } from "../../src/js/msp";
import MSPCodes from "../../src/js/msp/MSPCodes";

vi.mock("../../src/js/gui_log", () => ({ gui_log: vi.fn() }));
vi.mock("../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));
vi.mock("../../src/js/msp", () => ({ default: { send_cli_command: vi.fn(), promise: vi.fn() } }));
vi.mock("../../src/js/msp/armedState", () => ({ readArmed: vi.fn(async () => false) }));
// The store of the vehicle's mission, which a write to the flight controller marks as possibly outdated.
const markPossiblyOutdated = vi.hoisted(() => vi.fn());
vi.mock("../../src/stores/mavlinkMission", () => ({ useMavlinkMissionStore: () => ({ markPossiblyOutdated }) }));
// Keep the import graph light: useMspCliSession imports the connection session.
vi.mock("../../src/js/connection_session", () => ({
    prepareRebootReconnect: vi.fn(() => ({ schedule: vi.fn(), cancel: vi.fn() })),
}));
// The real send() and findCliError() run on the mocked MSP, so a reply with ###ERROR is checked.
vi.mock("../../src/composables/useMspCliSession", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/composables/useMspCliSession")>()),
    exitAndReconnect: vi.fn(async () => ({ ok: true, error: null })),
}));

const eepromReply = (unsupported: number) => ({ unsupported }) as MspResponse;
const SAVED = eepromReply(0);
const REFUSED = eepromReply(1);

// The waypoint list is module-scope shared state, so every test gets a fresh module.
async function loadFlightPlan() {
    vi.resetModules();
    const module = await import("../../src/composables/useFlightPlan");
    const { default: MSP } = await import("../../src/js/msp");
    const { exitAndReconnect } = await import("../../src/composables/useMspCliSession");
    const { readArmed } = await import("../../src/js/msp/armedState");
    vi.mocked(MSP.promise).mockReset().mockResolvedValue(SAVED);
    vi.mocked(readArmed).mockReset().mockResolvedValue(false);
    vi.mocked(exitAndReconnect).mockReset().mockResolvedValue({ ok: true, error: null });
    markPossiblyOutdated.mockClear();
    const { gui_log } = await import("../../src/js/gui_log");
    return {
        ...module,
        MSP: vi.mocked(MSP),
        readArmed: vi.mocked(readArmed),
        exitAndReconnect: vi.mocked(exitAndReconnect),
        guiLog: vi.mocked(gui_log),
    };
}

type LoadedMsp = Awaited<ReturnType<typeof loadFlightPlan>>["MSP"];

/** The FC answers `waypoint list` with `listed` and "ok" to the rest. Returns the commands it got, in order. */
function answerCli(MSP: LoadedMsp, listed: string[] = []) {
    const sent: string[] = [];
    MSP.send_cli_command.mockImplementation((command, callback) => {
        sent.push(command);
        callback?.(command === "waypoint list" ? listed : ["ok"], null);
    });
    return sent;
}
const insertsOf = (sent: string[]) => sent.filter((command) => command.startsWith("waypoint insert "));

/** A plan of waypoints that are told apart by their latitude. */
async function planOfLatitudes(...latitudes: number[]) {
    const { useFlightPlan } = await loadFlightPlan();
    const plan = useFlightPlan();
    latitudes.forEach((latitude) => plan.addWaypoint({ latitude, longitude: 0 }));
    return {
        plan,
        order: () => plan.sortedWaypoints.value.map((wp) => wp.latitude),
        uid: (latitude: number) => plan.waypoints.value.find((wp) => wp.latitude === latitude)!.uid,
    };
}

describe("useFlightPlan", () => {
    beforeEach(() => {
        localStorage.clear();
        vi.spyOn(console, "log").mockImplementation(() => {});
    });

    it("replaces the plan with waypoints as given, saves it locally and signals the load, as an edit does not", async () => {
        const { useFlightPlan } = await loadFlightPlan();
        const plan = useFlightPlan();
        const loads = plan.planLoads.value;
        plan.addWaypoint({ type: "flyover" });
        plan.addWaypoint({ type: "flyover" });
        plan.updateWaypoint(plan.waypoints.value[0].uid, { altitude: 200 });
        plan.selectWaypoint(plan.waypoints.value[1].uid);
        plan.editWaypoint(plan.waypoints.value[1].uid);
        expect(plan.planLoads.value).toBe(loads);

        const read = {
            latitude: 52.1,
            longitude: 5.1,
            altitude: 99.99999,
            speed: 9.99137,
            duration: 0.0416,
            pattern: "none",
        };
        plan.replacePlan([
            { ...read, type: "takeoff" },
            { ...read, type: "flyby" },
            { ...read, type: "land" },
        ]);

        // Not rounded, and numbered in the order given.
        expect(plan.waypoints.value.map((wp) => [wp.type, wp.order, wp.altitude, wp.speed, wp.duration])).toEqual([
            ["takeoff", 0, 99.99999, 9.99137, 0.0416],
            ["flyby", 1, 99.99999, 9.99137, 0.0416],
            ["land", 2, 99.99999, 9.99137, 0.0416],
        ]);
        expect(new Set(plan.waypoints.value.map((wp) => wp.uid)).size).toBe(3);
        expect(plan.selectedWaypointUid.value).toBeNull();
        expect(plan.editingWaypointUid.value).toBeNull();
        const stored = JSON.parse(localStorage.getItem("flightPlans") ?? "{}");
        expect(stored.flightPlans.currentPlan.waypoints).toHaveLength(3);
        // The map shows a plan that was loaded.
        expect(plan.planLoads.value).toBe(loads + 1);
    });

    it("closes the editor when the waypoint it edits goes, so that it does not turn into an add", async () => {
        const { useFlightPlan } = await loadFlightPlan();
        const plan = useFlightPlan();
        const open = () => {
            plan.replacePlan([]);
            plan.addWaypoint({ type: "flyover", latitude: 1, longitude: 2 });
            plan.editWaypoint(plan.waypoints.value[0].uid);
            expect(plan.showEditorDialog.value).toBe(true);
        };

        // A mission read over MAVLink, or a load from the FC, replaces the plan while the editor is open.
        open();
        plan.replacePlan([]);
        expect(plan.showEditorDialog.value).toBe(false);

        open();
        plan.removeWaypoint(plan.waypoints.value[0].uid);
        expect(plan.showEditorDialog.value).toBe(false);

        open();
        plan.clearPlan();
        expect(plan.showEditorDialog.value).toBe(false);

        // Another waypoint going leaves the editor as it is.
        open();
        plan.addWaypoint({ type: "flyover", latitude: 3, longitude: 4 });
        plan.removeWaypoint(plan.waypoints.value[1].uid);
        expect(plan.showEditorDialog.value).toBe(true);
        plan.showEditorDialog.value = false;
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

    it("rejects out-of-range coordinates and an altitude below any land, with the reason until one is accepted", async () => {
        const { useFlightPlan } = await loadFlightPlan();
        const plan = useFlightPlan();

        expect(plan.validationError.value).toBeNull();
        expect(plan.addWaypoint({ latitude: 91, longitude: 0 })).toBe(false);
        expect(plan.validationError.value).toBe("flightPlanInvalidLatitude");
        expect(plan.addWaypoint({ latitude: 0, longitude: -181 })).toBe(false);
        expect(plan.addWaypoint({ latitude: 0, longitude: 0, altitude: -1501 })).toBe(false);
        expect(plan.addWaypoint({ type: "alt_change", altitude: -1501 })).toBe(false);
        expect(plan.waypoints.value).toHaveLength(0);
        expect(plan.validationError.value).not.toBeNull();

        expect(plan.addWaypoint({ latitude: 1, longitude: 0 })).toBe(true);
        expect(plan.validationError.value).toBeNull();
    });

    it("takes an altitude below sea level, which the flight controller stores, and lets it be edited", async () => {
        const { useFlightPlan } = await loadFlightPlan();
        const plan = useFlightPlan();

        expect(plan.addWaypoint({ latitude: 52, longitude: 5, altitude: -15 })).toBe(true);
        expect(plan.addWaypoint({ type: "alt_change", altitude: -10 })).toBe(true);
        expect(plan.updateWaypoint(plan.waypoints.value[0].uid, { speed: 12 })).toBe(true);
        expect(plan.waypoints.value[0]).toMatchObject({ altitude: -15, speed: 12 });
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
        const { isModifierWaypointType } = await import("../../src/js/flight_plan_limits");

        expect(isModifierWaypointType(undefined)).toBe(false);
        expect(isModifierWaypointType("delay")).toBe(true);
        expect(isModifierWaypointType("flyover")).toBe(false);
    });

    it("keeps the firmware's resolution on a load, so that a load and a save change nothing", async () => {
        const { useFlightPlan, MSP } = await loadFlightPlan();
        // A fly-over that stays 2 s, a 5 s hold, 123.45 m and 3.33 m/s: all finer than the editor shows.
        const fcLines = [
            "waypoint insert 0 52.1000000 5.1000000 12345 333 FLYOVER 20 NONE",
            "waypoint insert 1 52.1000000 5.2000000 -4000 0 HOLD 50 NONE",
        ];
        const sent = answerCli(MSP, fcLines);
        const plan = useFlightPlan();
        await plan.loadFromFC();
        expect(plan.waypoints.value[0].duration).toBeCloseTo(20 / 600, 9);
        expect(plan.waypoints.value[0].duration).toBeGreaterThan(0);
        expect(plan.waypoints.value[1].altitude).toBeCloseTo(-4000 / 30.48, 9);

        await plan.saveToFC();
        expect(insertsOf(sent)).toEqual(fcLines);
    });

    it("moves a waypoint one place up or down, and not past either end", async () => {
        const { plan, order, uid } = await planOfLatitudes(1, 2, 3);

        expect(plan.moveWaypoint(uid(1), 1)).toBe(true);
        expect(order()).toEqual([2, 1, 3]);
        expect(plan.moveWaypoint(uid(3), -1)).toBe(true);
        expect(order()).toEqual([2, 3, 1]);
        expect(plan.sortedWaypoints.value.map((wp) => wp.order)).toEqual([0, 1, 2]);
        expect(plan.moveWaypoint(uid(2), -1)).toBe(false);
        expect(plan.moveWaypoint(uid(1), 1)).toBe(false);
        expect(order()).toEqual([2, 3, 1]);
    });

    it("puts a dragged waypoint in the place of the one it is dropped on, in either direction", async () => {
        const { plan, order, uid } = await planOfLatitudes(1, 2, 3, 4);

        // Down: 1 lands where 3 was, and 3 moves up, as the Down button does one place at a time.
        plan.reorderWaypoints(uid(1), uid(3));
        expect(order()).toEqual([2, 3, 1, 4]);
        // Up: 4 lands where 2 was.
        plan.reorderWaypoints(uid(4), uid(2));
        expect(order()).toEqual([4, 2, 3, 1]);
        expect(plan.sortedWaypoints.value.map((wp) => wp.order)).toEqual([0, 1, 2, 3]);
        // Dropped on itself, or on a waypoint that is gone: nothing moves.
        plan.reorderWaypoints(uid(2), uid(2));
        plan.reorderWaypoints(uid(2), "gone");
        expect(order()).toEqual([4, 2, 3, 1]);
    });

    it("saves no value larger than the flight controller's fields hold", async () => {
        const { useFlightPlan, MSP } = await loadFlightPlan();
        const sent = answerCli(MSP);
        const plan = useFlightPlan();
        // A plan from another source is taken as given: 2000 kn and 200 min are past 16 bits of cm/s and ds.
        const read = { latitude: 52.1, longitude: 5.1, altitude: 100, pattern: "none" };
        plan.replacePlan([
            { ...read, type: "flyover", speed: 2000, duration: 0 },
            { ...read, type: "hold", speed: 10, duration: 200 },
        ]);
        await plan.saveToFC();
        const inserts = insertsOf(sent).map((command) => command.split(" "));
        // waypoint insert <index> <lat> <lon> <alt> <speed> <type> <duration> ...
        expect(inserts[0][6]).toBe("65535");
        expect(inserts[1][8]).toBe("65535");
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
        const loadsBefore = plan.planLoads.value;
        await plan.loadFromFC();
        expect(plan.planLoads.value).toBe(loadsBefore + 1);

        expect(plan.waypoints.value.map(({ uid: _uid, ...wp }) => wp)).toEqual([
            {
                latitude: 47.1234567,
                longitude: 8.7654321,
                altitude: expect.closeTo(100, 6),
                speed: expect.closeTo(20, 1),
                type: "hold",
                duration: expect.closeTo(0, 6),
                pattern: "orbit",
                order: 0,
            },
            {
                latitude: 0,
                longitude: 0,
                altitude: expect.closeTo(400, 6),
                speed: expect.closeTo(30, 1),
                type: "yaw_rate",
                duration: expect.closeTo(0, 6),
                pattern: "none",
                order: 1,
            },
            {
                latitude: 0,
                longitude: 0,
                altitude: expect.closeTo(400, 6),
                speed: expect.closeTo(10, 1),
                type: "rtl",
                duration: expect.closeTo(0, 6),
                pattern: "none",
                order: 2,
            },
        ]);
    });

    it("omits default vrate/yaw on save for 2026.6 compatibility while preserving NONE and non-default values", async () => {
        const { useFlightPlan, MSP } = await loadFlightPlan();
        const fcLines = [
            "waypoint insert 0 52.1000000 5.1000000 3048 0 FLYOVER 0 NONE 0 DEFAULT",
            "waypoint insert 1 52.1000000 5.2000000 6096 1029 FLYBY 0 NONE 250 FACE_NEXT",
            "waypoint insert 2 52.1000000 5.3000000 3048 0 HOLD 600 NONE 0 DEFAULT",
        ];
        const sent = answerCli(MSP, fcLines);

        const plan = useFlightPlan();
        await plan.loadFromFC();

        expect(plan.waypoints.value.map(({ uid: _uid, ...wp }) => wp)).toEqual([
            {
                latitude: 52.1,
                longitude: 5.1,
                altitude: expect.closeTo(100, 6),
                speed: expect.closeTo(0, 1),
                type: "flyover",
                duration: expect.closeTo(0, 6),
                pattern: "none",
                vertRate: 0,
                yawBehaviour: "DEFAULT",
                order: 0,
            },
            {
                latitude: 52.1,
                longitude: 5.2,
                altitude: expect.closeTo(200, 6),
                speed: expect.closeTo(20, 1),
                type: "flyby",
                duration: expect.closeTo(0, 6),
                pattern: "none",
                vertRate: 250,
                yawBehaviour: "FACE_NEXT",
                order: 1,
            },
            {
                latitude: 52.1,
                longitude: 5.3,
                altitude: expect.closeTo(100, 6),
                speed: expect.closeTo(0, 1),
                type: "hold",
                duration: expect.closeTo(1, 6),
                pattern: "none",
                vertRate: 0,
                yawBehaviour: "DEFAULT",
                order: 2,
            },
        ]);

        sent.length = 0;
        await plan.saveToFC();

        expect(insertsOf(sent)).toEqual([
            "waypoint insert 0 52.1000000 5.1000000 3048 0 FLYOVER 0 NONE",
            "waypoint insert 1 52.1000000 5.2000000 6096 1029 FLYBY 0 NONE 250 FACE_NEXT",
            "waypoint insert 2 52.1000000 5.3000000 3048 0 HOLD 600 NONE",
        ]);
        expect(MSP.promise).toHaveBeenCalledWith(MSPCodes.MSP_EEPROM_WRITE);
    });

    it.each([
        ["flyby", "land", undefined],
        ["land", "flyby", undefined],
        ["flyby", "flyover", 1000],
        ["land", "land", 1000],
    ])("on a change from %s to %s, leaves a vertical rate of %s", async (from, to, expected) => {
        const { useFlightPlan } = await loadFlightPlan();
        const plan = useFlightPlan();
        plan.addWaypoint({ latitude: 52.1, longitude: 5.1, type: from, vertRate: 1000, yawBehaviour: "FACE_NEXT" });

        expect(plan.updateWaypoint(plan.waypoints.value[0].uid, { type: to })).toBe(true);

        expect(plan.waypoints.value[0].vertRate).toBe(expected);
        expect(plan.waypoints.value[0].yawBehaviour).toBe("FACE_NEXT");
    });

    it("keeps the vertical rate of a Land waypoint when an update has no type", async () => {
        const { useFlightPlan } = await loadFlightPlan();
        const plan = useFlightPlan();
        plan.addWaypoint({ latitude: 52.1, longitude: 5.1, type: "land", vertRate: 1000 });

        expect(plan.updateWaypoint(plan.waypoints.value[0].uid, { latitude: 52.2, longitude: 5.2 })).toBe(true);

        expect(plan.waypoints.value[0].vertRate).toBe(1000);
    });

    it("ignores non-digit vrate tokens and uses type-aware pattern fallback on unknown CLI patterns", async () => {
        const { useFlightPlan, MSP } = await loadFlightPlan();
        const fcLines = [
            "waypoint insert 0 52.1000000 5.1000000 3048 0 FLYOVER 0 NONE 250abc FACE_NEXT",
            "waypoint insert 1 52.1000000 5.2000000 3048 0 HOLD 600 UNKNOWN_PATTERN",
        ];
        answerCli(MSP, fcLines);

        const plan = useFlightPlan();
        await plan.loadFromFC();

        expect(plan.waypoints.value[0].vertRate).toBeUndefined();
        expect(plan.waypoints.value[0].yawBehaviour).toBeUndefined();
        expect(plan.waypoints.value[1].pattern).toBe("orbit");
    });

    describe("the save on the FC", () => {
        /** The FC accepts each command, and `steps` records the order of commands and writes. */
        async function planWithCli() {
            const loaded = await loadFlightPlan();
            const steps = answerCli(loaded.MSP);
            loaded.MSP.promise.mockImplementation(async (code) => {
                steps.push(code === MSPCodes.MSP_EEPROM_WRITE ? "EEPROM" : `MSP ${code}`);
                return SAVED;
            });
            const plan = loaded.useFlightPlan();
            plan.addWaypoint({ type: "flyover" });
            return { ...loaded, steps, plan };
        }

        it.each([
            [
                "saveToFC",
                ["waypoint clear", expect.stringMatching(/^waypoint insert 0 /), "EEPROM"],
                "flightPlanSavedToFC",
            ],
            ["clearOnFC", ["waypoint clear", "EEPROM"], "flightPlanClearedFC"],
        ] as const)(
            "%s writes the EEPROM after its commands, and does not reboot the FC",
            async (action, order, text) => {
                const { plan, MSP, steps, exitAndReconnect, guiLog } = await planWithCli();

                expect(await plan[action]()).toBe(true);

                expect(steps).toEqual(order);
                expect(plan.fcOutcome.value).toEqual({ ok: true, text });
                expect(guiLog).toHaveBeenCalledWith(text);
                expect(exitAndReconnect).not.toHaveBeenCalled();
                // A command to an FC that does not answer times out, and does not hold the CLI queue.
                expect(MSP.send_cli_command).toHaveBeenCalledWith(
                    "waypoint clear",
                    expect.any(Function),
                    expect.objectContaining({ timeoutMs: expect.any(Number) }),
                );
            },
        );

        const ARMED = ["to an armed FC", async (): Promise<boolean> => true, "flightPlanFCArmed"] as const;
        const UNKNOWN = [
            "when the armed state is unknown",
            (): Promise<boolean> => Promise.reject(new Error("Timed out")),
            "flightPlanFCStateUnknown",
        ] as const;
        it.each([
            ["saveToFC", ...ARMED],
            ["clearOnFC", ...ARMED],
            ["saveToFC", ...UNKNOWN],
            ["clearOnFC", ...UNKNOWN],
        ] as const)("%s sends nothing %s", async (action, _state, armed, text) => {
            const { plan, steps, readArmed, exitAndReconnect, guiLog } = await planWithCli();
            readArmed.mockImplementation(armed);

            expect(await plan[action]()).toBe(false);
            expect(plan.fcOutcome.value).toEqual({ ok: false, text });
            expect(guiLog).toHaveBeenCalledWith(text);

            expect(steps).toEqual([]);
            expect(exitAndReconnect).not.toHaveBeenCalled();
        });

        // The FC RAM holds the new plan, but the EEPROM does not.
        it.each([
            ["refuses", async () => REFUSED],
            ["does not answer", async () => Promise.reject(new Error("Timed out"))],
        ])("restarts the FC with its stored plan when it %s the EEPROM write", async (_name, reply) => {
            const { plan, MSP, exitAndReconnect, guiLog } = await planWithCli();
            MSP.promise.mockImplementation(reply);

            expect(await plan.saveToFC()).toBe(false);
            expect(plan.fcOutcome.value).toEqual({ ok: false, text: "flightPlanFCSaveReverted" });
            expect(guiLog).toHaveBeenCalledWith("flightPlanFCSaveReverted");

            expect(exitAndReconnect).toHaveBeenCalledTimes(1);
            expect(guiLog).not.toHaveBeenCalledWith("flightPlanSavedToFC");
        });

        it("does not say that the FC restarts when the exit could not be sent", async () => {
            const { plan, MSP, exitAndReconnect, guiLog } = await planWithCli();
            MSP.promise.mockImplementation(async () => REFUSED);
            exitAndReconnect.mockResolvedValue({ ok: false, error: new Error("not sent") });

            expect(await plan.saveToFC()).toBe(false);
            expect(plan.fcOutcome.value).toEqual({ ok: false, text: "flightPlanFCSaveError" });
            expect(guiLog).not.toHaveBeenCalledWith("flightPlanFCSaveReverted");
        });

        it("answers false for a load that failed, and true for one that ran", async () => {
            const { plan, MSP } = await planWithCli();
            MSP.send_cli_command.mockImplementation((_command, callback) => callback?.(["###ERROR: no"], null));
            expect(await plan.loadFromFC()).toBe(false);
            expect(plan.fcOutcome.value).toEqual({ ok: false, text: "flightPlanFCLoadError" });

            MSP.send_cli_command.mockImplementation((_command, callback) => callback?.(["ok"], null));
            expect(await plan.loadFromFC()).toBe(true);
        });

        // A tab change cancels the wait, but the FC got the request.
        it("does not restart the FC when a tab change cancels the wait for the write", async () => {
            const { plan, MSP, exitAndReconnect } = await planWithCli();
            // The class of the fresh module, so that the instanceof check holds.
            const { MspCancelledError } = await import("../../src/js/msp/mspErrors");
            const cancelled = new MspCancelledError();
            MSP.promise.mockRejectedValue(cancelled);

            // No failure to report: the write was sent, and the tab that asked is gone.
            expect(await plan.saveToFC()).toBe(false);
            expect(plan.fcOutcome.value).toBeNull();

            expect(exitAndReconnect).not.toHaveBeenCalled();
        });

        // The FC RAM can hold a partial plan or a clear: `exit` drops it, and nothing may be saved.
        // With the port closed, `exit` cannot reach the FC.
        it.each([
            [
                "stops at a waypoint that the FC refuses, and restarts it",
                "saveToFC",
                (command: string) => ({
                    lines: [
                        command.startsWith("waypoint insert")
                            ? "###ERROR IN waypoint: INVALID INDEX"
                            : "Waypoints cleared",
                    ],
                    error: null,
                }),
                { commands: 2, text: "flightPlanFCSaveReverted", exits: 1 },
            ],
            [
                "restarts the FC when the clear fails",
                "clearOnFC",
                () => ({ lines: [], error: new Error("Timed out") }),
                { commands: 1, text: "flightPlanFCClearReverted", exits: 1 },
            ],
            [
                "does not send exit when the port closed during the upload",
                "saveToFC",
                () => ({
                    lines: [],
                    error: Object.assign(new Error("Serial connection closed"), { connectionClosed: true }),
                }),
                { commands: 1, text: "flightPlanFCSaveError", exits: 0 },
            ],
        ] as const)("%s, and does not save", async (_name, action, reply, expected) => {
            const { plan, MSP, exitAndReconnect, guiLog } = await planWithCli();
            plan.addWaypoint({ type: "flyover" });
            const sent: string[] = [];
            MSP.send_cli_command.mockImplementation((command, callback) => {
                sent.push(command);
                const { lines, error } = reply(command);
                callback?.([...lines], error);
            });

            expect(await plan[action]()).toBe(false);
            expect(plan.fcOutcome.value).toEqual({ ok: false, text: expected.text });
            expect(guiLog).toHaveBeenCalledWith(expected.text);

            expect(sent).toHaveLength(expected.commands);
            expect(MSP.promise).not.toHaveBeenCalled();
            expect(exitAndReconnect).toHaveBeenCalledTimes(expected.exits);
            expect(guiLog).not.toHaveBeenCalledWith("flightPlanSavedToFC");
        });

        // The CLI commands of a save stay queued when the tab is left; the tab that is opened again
        // must not send a second exchange in between them.
        it("runs one exchange at a time and says which one, to every user of the plan", async () => {
            const { plan, MSP, useFlightPlan } = await planWithCli();
            const answers: (() => void)[] = [];
            MSP.send_cli_command.mockImplementation((_command, callback) => {
                answers.push(() => callback?.(["ok"]));
            });
            const flush = () => new Promise((resolve) => setTimeout(resolve));

            const saving = plan.saveToFC();
            await flush();
            // What a tab mounted later sees.
            const later = useFlightPlan();
            expect(later.fcExchange.value).toBe("save");

            expect(await later.loadFromFC()).toBe(false);
            expect(await later.clearOnFC()).toBe(false);
            expect(await later.saveToFC()).toBe(false);
            expect(answers).toHaveLength(1);

            while (answers.length > 0) {
                answers.shift()?.();
                await flush();
            }
            expect(await saving).toBe(true);
            expect(later.fcExchange.value).toBeNull();
            expect(MSP.send_cli_command.mock.calls.map(([command]) => command)).toEqual([
                "waypoint clear",
                expect.stringMatching(/^waypoint insert 0 /),
            ]);
        });

        it("marks the mission read over MAVLink as possibly outdated after a write, also a failed one", async () => {
            const { plan, readArmed } = await planWithCli();

            await plan.loadFromFC();
            expect(markPossiblyOutdated).not.toHaveBeenCalled();

            await plan.saveToFC();
            expect(markPossiblyOutdated).toHaveBeenCalledTimes(1);
            await plan.clearOnFC();
            expect(markPossiblyOutdated).toHaveBeenCalledTimes(2);

            readArmed.mockResolvedValue(true);
            expect(await plan.saveToFC()).toBe(false);
            expect(markPossiblyOutdated).toHaveBeenCalledTimes(3);
        });
    });

    describe("the plan in the app's storage", () => {
        const stored = (waypoints: object[]) =>
            localStorage.setItem(
                "flightPlans",
                JSON.stringify({
                    flightPlans: { currentPlan: { name: "x", waypoints, createdAt: "x", updatedAt: "x" } },
                }),
            );

        // Earlier versions offered "Circle" beside "Orbit"; the firmware has one orbit.
        it("reads a stored circle hold as an orbit", async () => {
            const { useFlightPlan } = await loadFlightPlan();
            stored([
                { uid: "a", type: "hold", pattern: "circle", order: 0 },
                { uid: "b", type: "hold", pattern: "figure8", order: 1 },
            ]);

            const plan = useFlightPlan();
            plan.loadPlan();

            expect(plan.waypoints.value.map((wp) => wp.pattern)).toEqual(["orbit", "figure8"]);
        });

        it("keeps for the tab that the stored plan could not be read, until a plan is stored", async () => {
            const { useFlightPlan, guiLog } = await loadFlightPlan();
            const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
            onTestFinished(() => quiet.mockRestore());
            localStorage.setItem(
                "flightPlans",
                JSON.stringify({ flightPlans: { currentPlan: { waypoints: "none" } } }),
            );

            const plan = useFlightPlan();
            plan.loadPlan();

            expect(plan.waypoints.value).toEqual([]);
            expect(plan.storageError.value).toBe("flightPlanLoadError");
            expect(guiLog).toHaveBeenCalledWith("flightPlanLoadError");

            plan.addWaypoint({ type: "flyover" });
            expect(plan.storageError.value).toBeNull();
        });
    });
});
