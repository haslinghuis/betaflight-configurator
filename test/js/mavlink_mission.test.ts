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

import type { SerialProtocol } from "../../src/js/serial";
import { MavlinkParser } from "../../src/js/protocols/mavlink/codec";
import {
    MAV_AUTOPILOT,
    MAV_CMD,
    MAV_FRAME,
    MAV_MISSION_RESULT,
    MISSION_STATE,
    SPEED_TYPE,
} from "../../src/js/protocols/mavlink/definitions";
import { MavlinkMissionClient } from "../../src/js/protocols/mavlink/mission";
import {
    isFlyBy,
    compareMissions,
    frameAltitudeReference,
    missionItemsToPlan,
    orbitPeriodDs,
    planToMissionItems,
    type MissionConversionOptions,
    type MissionItem,
    type MissionLoss,
    type PlanWaypoint,
} from "../../src/js/protocols/mavlink/missionItems";
import { useMavlinkStore } from "../../src/stores/mavlink";
import { missionTotal, useMavlinkMissionStore } from "../../src/stores/mavlinkMission";
import { useMavlinkParamsStore } from "../../src/stores/mavlinkParams";
import { FakeTransport, FakeVehicle, vehicleFrame, vehicleHeartbeat } from "./mavlinkFakes";

/** A Flight Plan tab waypoint: feet AMSL, knots, minutes. */
function wp(overrides: Partial<PlanWaypoint>): PlanWaypoint {
    return {
        latitude: -33.85,
        longitude: 151.21,
        altitude: 400,
        speed: 10,
        type: "flyover",
        duration: 0,
        pattern: "orbit",
        ...overrides,
    };
}

const ORBIT = { holdRadiusCm: 200, maxVelocityCmS: 500 };

/** Items as they arrive after crossing the wire, where the params and z are float32. */
function asWire(items: readonly MissionItem[]): MissionItem[] {
    return items.map((it) => ({
        ...it,
        param1: Math.fround(it.param1),
        param2: Math.fround(it.param2),
        param3: Math.fround(it.param3),
        param4: Math.fround(it.param4),
        z: Math.fround(it.z),
    }));
}

/** The items of a plan without its speed items, for tests about the items themselves. */
function navItems(plan: readonly PlanWaypoint[]): MissionItem[] {
    return planToMissionItems(plan).items.filter((it) => it.command !== MAV_CMD.DO_CHANGE_SPEED);
}

/** A MISSION_ACK from the vehicle, to the ground station of these tests unless another system is given. */
function missionAck(type: number, targetSystem = 255, seq = 0): Uint8Array {
    return vehicleFrame(
        "MISSION_ACK",
        { target_system: targetSystem, target_component: 190, type, mission_type: 0, opaque_id: 0 },
        { seq },
    );
}

describe("planToMissionItems", () => {
    it("converts the Flight Plan tab's units to the firmware's", () => {
        const { items } = planToMissionItems([wp({ altitude: 400, speed: 10, duration: 0.5 })], { orbit: ORBIT });
        // 10 kn = 514 cm/s, 400 ft = 12192 cm, 0.5 min = 300 ds.
        expect(items).toEqual([
            expect.objectContaining({
                command: MAV_CMD.DO_CHANGE_SPEED,
                frame: MAV_FRAME.MISSION,
                param1: SPEED_TYPE.GROUNDSPEED,
                param2: 5.14,
            }),
            expect.objectContaining({
                command: MAV_CMD.NAV_WAYPOINT,
                // AMSL. MAV_FRAME_GLOBAL supersedes MAV_FRAME_GLOBAL_INT.
                frame: MAV_FRAME.GLOBAL,
                x: -338500000,
                y: 1512100000,
                z: 121.92,
                param1: 30,
                param3: 0,
            }),
        ]);
    });

    it("names a coordinate frame only for items with a position or an altitude", () => {
        const items = navItems([
            wp({}),
            wp({ type: "hold", duration: 1 }),
            wp({ type: "takeoff" }),
            wp({ type: "land" }),
            wp({ type: "alt_change" }),
            wp({ type: "delay", duration: 1 }),
            wp({ type: "rtl" }),
        ]);
        expect(items.map((it) => it.frame)).toEqual([
            ...Array(5).fill(MAV_FRAME.GLOBAL),
            MAV_FRAME.MISSION,
            MAV_FRAME.MISSION,
        ]);
    });

    it("marks fly-by with a pass radius and flyover without", () => {
        const items = navItems([wp({ type: "flyover" }), wp({ type: "flyby" })]);
        expect(items.map((it) => it.param3)).toEqual([0, 1]);
    });

    it("sends a speed item only where the speed changes, and none before modifiers", () => {
        const plan = [wp({ speed: 10 }), wp({ speed: 10 }), wp({ type: "delay", duration: 1 }), wp({ speed: 20 })];
        const commands = planToMissionItems(plan).items.map((it) => it.command);
        expect(commands).toEqual([
            MAV_CMD.DO_CHANGE_SPEED,
            MAV_CMD.NAV_WAYPOINT,
            MAV_CMD.NAV_WAYPOINT,
            MAV_CMD.NAV_DELAY,
            MAV_CMD.DO_CHANGE_SPEED,
            MAV_CMD.NAV_WAYPOINT,
        ]);
    });

    it("returns to the default speed with -2, never a speed of 0", () => {
        const { items } = planToMissionItems([wp({ speed: 10 }), wp({ speed: 0 })]);
        const speeds = items.filter((it) => it.command === MAV_CMD.DO_CHANGE_SPEED).map((it) => it.param2);
        expect(speeds).toEqual([5.14, -2]);
    });

    it("turns an orbit hold's duration into turns at the firmware's orbit rate", () => {
        // 2 m radius at the 5 m/s default is capped at 0.25 rad/s: 2π / 0.25 = 25.13 s = 251 ds.
        expect(orbitPeriodDs(0, ORBIT)).toBe(251);
        const { items } = planToMissionItems([wp({ type: "hold", pattern: "orbit", duration: 1, speed: 0 })], {
            orbit: ORBIT,
        });
        expect(items[0]).toMatchObject({ command: MAV_CMD.NAV_LOITER_TURNS, param3: 2 });
        expect(items[0].param1).toBeCloseTo(600 / 251, 6);
    });

    it("computes orbit turns at the waypoint's speed, which its speed item sets", () => {
        // On a 20 m radius 2 kn (103 cm/s) orbits at 0.0515 rad/s, the 5 m/s default at the 0.25 rad/s cap.
        const wide = { holdRadiusCm: 2000, maxVelocityCmS: 500 };
        const hold = (speed: number) => [wp({ type: "hold", pattern: "orbit", duration: 1, speed })];
        const slow = planToMissionItems(hold(2), { orbit: wide }).items;
        const atDefault = planToMissionItems(hold(0), { orbit: wide }).items;
        expect(slow.map((it) => it.command)).toEqual([MAV_CMD.DO_CHANGE_SPEED, MAV_CMD.NAV_LOITER_TURNS]);
        expect(atDefault.map((it) => it.command)).toEqual([MAV_CMD.NAV_LOITER_TURNS]);
        expect(slow[1].param1).toBeCloseTo(600 / orbitPeriodDs(103, wide), 6);
        expect(atDefault[0].param1).toBeCloseTo(600 / orbitPeriodDs(0, wide), 6);
        expect(atDefault[0].param1).not.toBeCloseTo(slow[1].param1, 3);
    });

    it("sends a hold with no pattern as a timed hold, with no loss", () => {
        const { items, losses } = planToMissionItems([wp({ type: "hold", pattern: "none", duration: 2, speed: 0 })]);

        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({ command: MAV_CMD.NAV_LOITER_TIME, param1: 120 });
        expect(losses).toEqual([]);
    });

    it("reports a figure 8, which MAVLink can't carry, and sends a timed hold", () => {
        const result = planToMissionItems([
            wp({ speed: 0 }),
            wp({ type: "hold", pattern: "figure8", duration: 2, speed: 0 }),
        ]);
        expect(result.losses).toEqual([{ waypoint: 1, kind: "figure8" }]);
        expect(result.items[1]).toMatchObject({ command: MAV_CMD.NAV_LOITER_TIME, param1: 120 });
    });

    it("converts the modifiers, which have no position, and reports the yaw rate MAVLink can't carry", () => {
        const { items, losses, waypoints } = planToMissionItems([
            wp({ type: "alt_change", altitude: 100 }),
            wp({ type: "delay", duration: 0.25 }),
            wp({ type: "yaw_rate", speed: 45 }),
        ]);
        expect(items).toEqual([
            expect.objectContaining({ command: MAV_CMD.NAV_CONTINUE_AND_CHANGE_ALT, x: 0, y: 0, z: 30.48 }),
            expect.objectContaining({
                command: MAV_CMD.NAV_DELAY,
                param1: 15,
                param2: -1,
                param3: -1,
                param4: -1,
                x: 0,
                z: 0,
            }),
        ]);
        // NAV_SET_YAW_SPEED's param2 is a vehicle speed, not a yaw rate: nothing is sent for it.
        expect(losses).toEqual([{ waypoint: 2, kind: "yaw_rate" }]);
        expect(waypoints).toEqual([0, 1]);
    });

    it("leaves a positional item's yaw to the vehicle (NaN), never north", () => {
        const plan = [
            wp({ type: "takeoff" }),
            wp({}),
            wp({ type: "hold", pattern: "orbit", duration: 1 }),
            wp({ type: "hold", pattern: "figure8", duration: 1 }),
            wp({ type: "land" }),
        ];
        const { items } = planToMissionItems(plan);
        const positional = items.filter((it) => it.command !== MAV_CMD.DO_CHANGE_SPEED);
        expect(positional).toHaveLength(5);
        expect(positional.every((it) => Number.isNaN(it.param4))).toBe(true);
        expect(items.find((it) => it.command === MAV_CMD.DO_CHANGE_SPEED)?.param4).toBe(0);
    });

    it("converts a return to launch, which has no position or speed", () => {
        const { items } = planToMissionItems([wp({ speed: 10 }), wp({ type: "rtl", speed: 20 })]);
        expect(items.map((it) => it.command)).toEqual([
            MAV_CMD.DO_CHANGE_SPEED,
            MAV_CMD.NAV_WAYPOINT,
            MAV_CMD.NAV_RETURN_TO_LAUNCH,
        ]);
        expect(items[2]).toEqual(expect.objectContaining({ x: 0, y: 0, z: 0, param4: 0 }));
    });

    it("converts land and takeoff with their position", () => {
        const items = navItems([wp({ type: "takeoff" }), wp({ type: "land" })]);
        expect(items.map((it) => [it.command, it.x])).toEqual([
            [MAV_CMD.NAV_TAKEOFF, -338500000],
            [MAV_CMD.NAV_LAND, -338500000],
        ]);
    });

    describe("what MAVLink cannot carry", () => {
        const WAYPOINT = MAV_CMD.NAV_WAYPOINT;
        const stray = { vertRate: 150, yawBehaviour: "HOLD" };
        const orbitThenHold = [
            wp({ type: "hold", pattern: "orbit", duration: 1 }),
            wp({ type: "hold", pattern: "none" }),
        ];
        const loss = (waypoint: number, kind: MissionLoss["kind"]): MissionLoss => ({ waypoint, kind });

        // The plan, the vehicle it is for, what is listed as lost, and the commands that are sent all the same.
        it.each<[string, PlanWaypoint[], MissionConversionOptions, MissionLoss[], number[]]>([
            [
                "a climb rate and a yaw behaviour",
                [
                    wp({ speed: 0, vertRate: 150 }),
                    wp({ speed: 0, yawBehaviour: "FACE_NEXT" }),
                    wp({ speed: 0, vertRate: 80, yawBehaviour: "hold" }),
                ],
                {},
                [loss(0, "vertRate"), loss(1, "yawBehaviour"), loss(2, "vertRate"), loss(2, "yawBehaviour")],
                [WAYPOINT, WAYPOINT, WAYPOINT],
            ],
            [
                "no climb rate or yaw behaviour for a waypoint that flies no leg, where neither applies",
                [wp({ speed: 0 }), wp({ type: "alt_change", ...stray }), wp({ type: "delay", duration: 1, ...stray })],
                {},
                [],
                [WAYPOINT, MAV_CMD.NAV_CONTINUE_AND_CHANGE_ALT, MAV_CMD.NAV_DELAY],
            ],
            [
                "nothing for the firmware's defaults",
                [wp({}), wp({ vertRate: 0, yawBehaviour: "DEFAULT" }), wp({ vertRate: 0.2, yawBehaviour: "default" })],
                {},
                [],
                [WAYPOINT, WAYPOINT, WAYPOINT],
            ],
            [
                "a yaw rate waypoint once, as not sent",
                [wp({ type: "yaw_rate", ...stray })],
                {},
                [loss(0, "yaw_rate")],
                [],
            ],
            [
                "the time a land or takeoff waypoint stays, which the mission protocol does not store",
                [
                    wp({ type: "takeoff", speed: 0, duration: 0.5 }),
                    wp({ type: "land", speed: 0, duration: 0.5 }),
                    wp({ type: "land", speed: 0, duration: 0 }),
                ],
                {},
                [loss(0, "stationDuration"), loss(1, "stationDuration")],
                [MAV_CMD.NAV_TAKEOFF, MAV_CMD.NAV_LAND, MAV_CMD.NAV_LAND],
            ],
            [
                "an orbit whose turns were worked out without the vehicle's settings",
                orbitThenHold,
                { orbit: ORBIT, orbitKnown: false },
                [loss(0, "orbitSettings")],
                [MAV_CMD.NAV_LOITER_TURNS, MAV_CMD.NAV_LOITER_TIME],
            ],
            [
                "no orbit whose turns were worked out with the vehicle's settings",
                orbitThenHold,
                { orbit: ORBIT, orbitKnown: true },
                [],
                [MAV_CMD.NAV_LOITER_TURNS, MAV_CMD.NAV_LOITER_TIME],
            ],
            [
                "a fixed wing's orbit as a timed hold, whose turns are not guessed at all",
                orbitThenHold,
                { orbitKnown: false, fixedWing: true },
                [loss(0, "wingOrbit")],
                [MAV_CMD.NAV_LOITER_TIME, MAV_CMD.NAV_LOITER_TIME],
            ],
        ])("lists %s", (_what, plan, options, losses, commands) => {
            const sent = planToMissionItems(plan, options);
            expect(sent.losses).toEqual(losses);
            expect(sent.items.map((it) => it.command).filter((c) => c !== MAV_CMD.DO_CHANGE_SPEED)).toEqual(commands);
        });

        it("sends an orbit to a fixed wing as a timed hold, and lists that", () => {
            const plan = [
                wp({ type: "hold", pattern: "orbit", duration: 2 }),
                wp({ type: "hold", pattern: "orbit", duration: 1 }),
                wp({ type: "hold", pattern: "none", duration: 1 }),
            ];
            const wing = planToMissionItems(plan, { fixedWing: true });
            const holds = wing.items.filter((it) => it.command !== MAV_CMD.DO_CHANGE_SPEED);
            expect(holds.map((it) => it.command)).toEqual([
                MAV_CMD.NAV_LOITER_TIME,
                MAV_CMD.NAV_LOITER_TIME,
                MAV_CMD.NAV_LOITER_TIME,
            ]);
            expect(holds.map((it) => it.param1)).toEqual([120, 60, 60]);
            expect(wing.losses).toEqual([
                { waypoint: 0, kind: "wingOrbit" },
                { waypoint: 1, kind: "wingOrbit" },
            ]);

            const multirotor = planToMissionItems(plan);
            expect(multirotor.losses).toEqual([]);
            expect(multirotor.items.filter((it) => it.command === MAV_CMD.NAV_LOITER_TURNS)).toHaveLength(2);
        });
    });
});

/** A waypoint as the firmware stores it (pg/flight_plan.h): degrees * 1e7, cm, cm/s, deciseconds. */
interface StoredWaypoint {
    type: "FLYOVER" | "FLYBY" | "HOLD" | "LAND" | "TAKEOFF" | "ALT_CHANGE" | "DELAY" | "RTL";
    latitude?: number;
    longitude?: number;
    altitude?: number;
    speed?: number;
    duration?: number;
    pattern?: "NONE" | "ORBIT" | "FIGURE8";
}

/**
 * Mission items as the firmware encodes a stored plan for a download: a transcription of sendMissionItem and
 * sendSpeedItem in telemetry/mavlink_mission.c (betaflight/betaflight#16142), with the float32 fields
 * rounded as on the wire. `arrivalRadiusM` is ap_waypoint_arrival_radius, the pass radius of a fly-by.
 */
function firmwareItems(stored: readonly StoredWaypoint[], arrivalRadiusM = 2): MissionItem[] {
    const nan = Number.NaN;
    const items: MissionItem[] = [];
    let speedInEffect = 0;
    for (const wp of stored) {
        const speed = wp.speed ?? 0;
        const positional = wp.type !== "ALT_CHANGE" && wp.type !== "DELAY";
        if (positional && speed !== speedInEffect) {
            speedInEffect = speed;
            items.push({
                command: MAV_CMD.DO_CHANGE_SPEED,
                frame: MAV_FRAME.MISSION,
                param1: SPEED_TYPE.GROUNDSPEED,
                param2: speed ? speed * 0.01 : -2,
                param3: -1,
                param4: 0,
                x: 0,
                y: 0,
                z: 0,
            });
        }
        const duration = wp.duration ?? 0;
        const at = { x: wp.latitude ?? 0, y: wp.longitude ?? 0, z: (wp.altitude ?? 0) * 0.01 };
        const item = (command: number, fields: Partial<MissionItem> = {}): MissionItem => ({
            command,
            frame: MAV_FRAME.GLOBAL,
            param1: 0,
            param2: 0,
            param3: 0,
            param4: nan,
            ...at,
            ...fields,
        });
        switch (wp.type) {
            case "HOLD":
                items.push(
                    wp.pattern === "ORBIT"
                        ? item(MAV_CMD.NAV_LOITER_TURNS, {
                              param1: duration / orbitPeriodDs(speed, ORBIT),
                              param3: ORBIT.holdRadiusCm * 0.01,
                          })
                        : item(MAV_CMD.NAV_LOITER_TIME, { param1: duration * 0.1 }),
                );
                break;
            case "LAND":
                items.push(item(MAV_CMD.NAV_LAND));
                break;
            case "TAKEOFF":
                items.push(item(MAV_CMD.NAV_TAKEOFF));
                break;
            case "ALT_CHANGE":
                items.push(item(MAV_CMD.NAV_CONTINUE_AND_CHANGE_ALT, { param4: 0, x: 0, y: 0 }));
                break;
            case "DELAY":
                items.push(
                    item(MAV_CMD.NAV_DELAY, {
                        frame: MAV_FRAME.MISSION,
                        param1: duration * 0.1,
                        param2: -1,
                        param3: -1,
                        param4: -1,
                        x: 0,
                        y: 0,
                        z: 0,
                    }),
                );
                break;
            case "RTL":
                items.push(
                    item(MAV_CMD.NAV_RETURN_TO_LAUNCH, { frame: MAV_FRAME.MISSION, param4: 0, x: 0, y: 0, z: 0 }),
                );
                break;
            case "FLYBY":
                items.push(item(MAV_CMD.NAV_WAYPOINT, { param1: duration * 0.1, param3: arrivalRadiusM }));
                break;
            default:
                items.push(item(MAV_CMD.NAV_WAYPOINT, { param1: duration * 0.1 }));
        }
    }
    return asWire(items);
}

describe("missionItemsToPlan", () => {
    const FEET_TO_CM = 30.48;
    const KNOTS_TO_CMS = 51.4444;

    it("reads a mission as the firmware encodes it, in the editor's units", () => {
        const { waypoints, unreadable } = missionItemsToPlan(
            firmwareItems([
                { type: "TAKEOFF", latitude: 521000000, longitude: 51000000, altitude: 3048, speed: 500 },
                { type: "FLYOVER", latitude: 521010000, longitude: 51010000, altitude: 6096, speed: 500, duration: 25 },
                { type: "FLYBY", latitude: 521020000, longitude: 51020000, altitude: 6096, speed: 823 },
                { type: "ALT_CHANGE", altitude: 9144 },
                { type: "DELAY", duration: 150 },
                {
                    type: "HOLD",
                    latitude: 521030000,
                    longitude: 51030000,
                    altitude: 9144,
                    duration: 600,
                    pattern: "NONE",
                },
                {
                    type: "HOLD",
                    latitude: 521040000,
                    longitude: 51040000,
                    altitude: 9144,
                    speed: 300,
                    duration: 1200,
                    pattern: "ORBIT",
                },
                { type: "RTL", speed: 300 },
                { type: "LAND", latitude: 521000000, longitude: 51000000, altitude: 0, speed: 300 },
            ]),
            { orbit: ORBIT },
        );
        expect(unreadable).toEqual([]);
        expect(waypoints.map((w) => `${w.type}/${w.pattern}`)).toEqual([
            "takeoff/none",
            "flyover/none",
            "flyby/none",
            "alt_change/none",
            "delay/none",
            "hold/none",
            "hold/orbit",
            "rtl/none",
            "land/none",
        ]);
        expect(waypoints[0]).toMatchObject({ latitude: 52.1, longitude: 5.1 });
        expect(waypoints.map((w) => Math.round(w.altitude * FEET_TO_CM))).toEqual([
            3048, 6096, 6096, 9144, 0, 9144, 9144, 0, 0,
        ]);
        // Whole firmware units, not rounded to the editor's 0.1 kn and 0.1 min steps: 823 cm/s is 15.998 kn.
        expect(waypoints.map((w) => Math.round(w.speed * KNOTS_TO_CMS))).toEqual([
            500, 500, 823, 0, 0, 0, 300, 300, 300,
        ]);
        expect(waypoints[2].speed).toBeCloseTo(823 / KNOTS_TO_CMS, 9);
        expect(waypoints.map((w) => Math.round(w.duration * 600))).toEqual([0, 25, 0, 0, 150, 600, 1200, 0, 0]);
        expect(waypoints[1].duration).toBeCloseTo(25 / 600, 9);
    });

    it("gives back the plan it was made from: type, position, altitude, and the speed, duration and pattern each type uses", () => {
        const plan = [
            wp({ type: "takeoff", speed: 12, pattern: "none" }),
            wp({ type: "flyover", latitude: -33.851, speed: 12, duration: 0.5, pattern: "none" }),
            wp({ type: "flyby", latitude: -33.852, altitude: 250, speed: 20, pattern: "none" }),
            wp({ type: "alt_change", altitude: 300, speed: 0, pattern: "none" }),
            wp({ type: "delay", duration: 2, speed: 0, pattern: "none" }),
            wp({ type: "hold", latitude: -33.853, speed: 0, duration: 3, pattern: "none" }),
            wp({ type: "hold", latitude: -33.854, speed: 8, duration: 4, pattern: "orbit" }),
            wp({ type: "land", latitude: -33.855, altitude: 0, speed: 8, pattern: "none" }),
        ];
        const sent = planToMissionItems(plan, { orbit: ORBIT });
        expect(sent.losses).toEqual([]);
        const { waypoints, unreadable } = missionItemsToPlan(asWire(sent.items), { orbit: ORBIT });
        expect(unreadable).toEqual([]);
        expect(waypoints).toHaveLength(plan.length);
        waypoints.forEach((read, index) => {
            const wanted = plan[index];
            expect(read.type).toBe(wanted.type);
            expect(read.pattern).toBe(wanted.pattern);
            const positional = !["alt_change", "delay"].includes(wanted.type);
            if (positional) {
                expect(read.latitude).toBeCloseTo(wanted.latitude, 7);
                expect(read.longitude).toBeCloseTo(wanted.longitude, 7);
                // Within the firmware's rounding to cm/s.
                expect(Math.abs(read.speed - wanted.speed)).toBeLessThan(0.5 / KNOTS_TO_CMS + 1e-9);
            }
            if (wanted.type !== "delay") {
                expect(Math.abs(read.altitude - wanted.altitude)).toBeLessThan(0.5 / FEET_TO_CM + 1e-9);
            }
            // Within a decisecond; an orbit's turns cross the wire as float32.
            expect(Math.abs(read.duration - wanted.duration)).toBeLessThan(1.5 / 600);
        });
        // Sent again, it is the same mission.
        const again = planToMissionItems(waypoints, { orbit: ORBIT });
        expect(compareMissions(sent.items, asWire(again.items), { orbit: ORBIT })).toEqual([]);
    });

    it("applies a speed item to the waypoints after it, with -1 keeping the speed and -2 the default", () => {
        const speed = (param2: number): MissionItem => ({
            command: MAV_CMD.DO_CHANGE_SPEED,
            frame: MAV_FRAME.MISSION,
            param1: SPEED_TYPE.GROUNDSPEED,
            param2,
            param3: -1,
            param4: 0,
            x: 0,
            y: 0,
            z: 0,
        });
        const [waypoint] = navItems([wp({})]);
        const { waypoints, unreadable } = missionItemsToPlan([
            waypoint,
            speed(5),
            waypoint,
            waypoint,
            speed(-1),
            waypoint,
            speed(-2),
            waypoint,
        ]);
        expect(unreadable).toEqual([]);
        expect(waypoints.map((w) => Math.round(w.speed * KNOTS_TO_CMS))).toEqual([0, 500, 500, 500, 0]);
    });

    it("never takes a home-relative altitude as AMSL", () => {
        const [amsl] = navItems([wp({})]);
        for (const frame of [
            MAV_FRAME.GLOBAL_RELATIVE_ALT,
            MAV_FRAME.GLOBAL_RELATIVE_ALT_INT,
            MAV_FRAME.GLOBAL_TERRAIN_ALT,
            MAV_FRAME.MISSION,
        ]) {
            const { waypoints, unreadable } = missionItemsToPlan([{ ...amsl, frame }]);
            expect(waypoints).toEqual([]);
            expect(unreadable).toEqual([{ item: 0, command: MAV_CMD.NAV_WAYPOINT, frame, kind: "frame" }]);
        }
        expect(missionItemsToPlan([{ ...amsl, frame: MAV_FRAME.GLOBAL_INT }]).waypoints).toHaveLength(1);
        const [altChange] = navItems([wp({ type: "alt_change" })]);
        expect(missionItemsToPlan([{ ...altChange, frame: MAV_FRAME.GLOBAL_RELATIVE_ALT }]).unreadable[0].kind).toBe(
            "frame",
        );
    });

    it("lists what it cannot read, guesses nothing, and still reads the rest", () => {
        const [waypoint] = navItems([wp({})]);
        const [delay] = navItems([wp({ type: "delay", duration: 1 })]);
        const speedItem = planToMissionItems([wp({ speed: 10 })]).items[0];
        const { waypoints, unreadable } = missionItemsToPlan([
            waypoint,
            { ...waypoint, command: MAV_CMD.NAV_SET_YAW_SPEED },
            { ...waypoint, command: MAV_CMD.NAV_LOITER_UNLIM },
            { ...waypoint, x: 910000000 },
            { ...waypoint, y: -1810000000 },
            { ...waypoint, z: Number.NaN },
            { ...waypoint, z: 2_000_000 },
            { ...waypoint, param1: -5 },
            { ...waypoint, param1: 7000 },
            { ...delay, param1: -1 },
            { ...speedItem, param1: 3 },
            { ...speedItem, param2: 0 },
            { ...speedItem, param2: Number.NaN },
            waypoint,
        ]);
        expect(unreadable.map((u) => `${u.item}:${u.kind}`)).toEqual([
            "1:command",
            "2:command",
            "3:position",
            "4:position",
            "5:altitude",
            "6:altitude",
            "7:value",
            "8:value",
            "9:value",
            "10:value",
            "11:value",
            "12:value",
        ]);
        expect(waypoints).toHaveLength(2);
        // An unreadable speed item changes no speed.
        expect(waypoints[1].speed).toBe(0);
    });

    it.each([
        ["of a fixed wing, whose period is not the multirotor's", { fixedWing: true }, "wingOrbit"],
        [
            "when the vehicle's settings were not read, and does not guess its duration",
            { orbitKnown: false },
            "orbitSettings",
        ],
    ] as const)("leaves out an orbit %s", (_why, options, kind) => {
        const items = firmwareItems([
            { type: "FLYOVER", latitude: 1, longitude: 2, altitude: 3048, speed: 500 },
            { type: "HOLD", latitude: 1, longitude: 2, altitude: 3048, speed: 500, duration: 600, pattern: "ORBIT" },
        ]);
        const orbitItem = items.findIndex((it) => it.command === MAV_CMD.NAV_LOITER_TURNS);
        expect(orbitItem).toBeGreaterThan(0);

        const read = missionItemsToPlan(items, options);
        expect(read.waypoints.map((w) => w.type)).toEqual(["flyover"]);
        expect(read.unreadable).toEqual([
            { item: orbitItem, command: MAV_CMD.NAV_LOITER_TURNS, frame: MAV_FRAME.GLOBAL, kind },
        ]);
        for (const readable of [{}, { orbit: ORBIT, orbitKnown: true }]) {
            const whole = missionItemsToPlan(items, readable);
            expect(whole.waypoints.map((w) => w.type)).toEqual(["flyover", "hold"]);
            expect(whole.unreadable).toEqual([]);
        }
    });

    it("takes any pass radius but 0 as a fly-by, as the firmware does", () => {
        expect(isFlyBy({ param3: 5 })).toBe(true);
        expect(isFlyBy({ param3: -5 })).toBe(true);
        expect(isFlyBy({ param3: 0 })).toBe(false);
        expect(isFlyBy({ param3: Number.NaN })).toBe(false);
    });

    it("caps a waypoint's speed at the maximum velocity for the orbit period, as the firmware does", () => {
        // 10 m radius, 1 m/s maximum: 0.1 rad/s, also for a waypoint at 5 m/s. 2π / 0.1 = 62.8 s.
        const slow = { holdRadiusCm: 1000, maxVelocityCmS: 100 };
        expect(orbitPeriodDs(500, slow)).toBe(628);
        expect(orbitPeriodDs(0, slow)).toBe(628);
        expect(orbitPeriodDs(100, slow)).toBe(628);
    });

    it("converts an orbit's turns at the radius the item gives", () => {
        // At 2 kn (103 cm/s) a 20 m orbit takes far longer than a 2 m one, which turns at the rate cap.
        const wide = { holdRadiusCm: 2000, maxVelocityCmS: 500 };
        const [speedItem, orbit] = planToMissionItems([wp({ type: "hold", pattern: "orbit", duration: 2, speed: 2 })], {
            orbit: wide,
        }).items;
        const read = (param3: number) =>
            missionItemsToPlan([speedItem, { ...orbit, param3 }], { orbit: ORBIT }).waypoints[0].duration;
        // The item's own radius of 20 m, not the 2 m of the settings.
        expect(read(20)).toBeCloseTo(2, 2);
        // No radius in the item: the settings' radius.
        expect(read(0)).toBeCloseTo((orbit.param1 * orbitPeriodDs(103, ORBIT)) / 600, 2);
        expect(read(0)).toBeLessThan(1);
    });

    it("reads a waypoint down to the editor's lowest altitude, which a float32 puts a little below it, and none below", () => {
        // -1500 ft is -457.2 m, and -457.20001220703125 m on the wire.
        const lowest = Math.fround(-457.2);
        expect(lowest).toBeLessThan(-457.2);
        const [waypoint] = navItems([wp({})]);
        const { waypoints, unreadable } = missionItemsToPlan([
            { ...waypoint, z: lowest },
            { ...waypoint, z: -400 },
            { ...waypoint, z: -500 },
        ]);
        expect(waypoints).toHaveLength(2);
        expect(waypoints[0].altitude).toBeCloseTo(-1500, 6);
        expect(waypoints[1].altitude).toBeCloseTo(-400 / 0.3048, 6);
        expect(unreadable.map((entry) => [entry.item, entry.kind])).toEqual([[2, "altitude"]]);
    });
});

describe("frameAltitudeReference", () => {
    it("names the altitude reference of a frame", () => {
        expect(frameAltitudeReference(MAV_FRAME.GLOBAL)).toBe("amsl");
        expect(frameAltitudeReference(MAV_FRAME.GLOBAL_INT)).toBe("amsl");
        expect(frameAltitudeReference(MAV_FRAME.GLOBAL_RELATIVE_ALT)).toBe("home");
        expect(frameAltitudeReference(MAV_FRAME.GLOBAL_RELATIVE_ALT_INT)).toBe("home");
        expect(frameAltitudeReference(MAV_FRAME.GLOBAL_TERRAIN_ALT)).toBe("other");
    });
});

describe("compareMissions", () => {
    it("converts each side's orbit at the radius its own item gives", () => {
        // Sent with an assumed 2 m radius; the vehicle flies 10 m and answers with the same turns, so
        // the hold lasts longer than the one asked for.
        const sent = planToMissionItems([wp({ type: "hold", pattern: "orbit", duration: 5, speed: 2 })], {
            orbit: ORBIT,
        }).items;
        const kept = sent.map((it) => (it.command === MAV_CMD.NAV_LOITER_TURNS ? { ...it, param3: 10 } : it));
        expect(compareMissions(sent, asWire(sent), { orbit: ORBIT })).toEqual([]);
        expect(compareMissions(sent, asWire(kept), { orbit: ORBIT })).toEqual([{ waypoint: 0, kind: "duration" }]);
    });

    const sent = planToMissionItems([wp({ type: "flyover", speed: 10 }), wp({ type: "flyby", speed: 10 })]).items;
    const withoutSpeeds = sent.filter((it) => it.command !== MAV_CMD.DO_CHANGE_SPEED);

    it("finds nothing when the vehicle kept the mission", () => {
        expect(compareMissions(sent, sent)).toEqual([]);
    });

    it("reports dropped speed items on the waypoints they applied to", () => {
        expect(compareMissions(sent, withoutSpeeds)).toEqual([
            { waypoint: 0, kind: "speed" },
            { waypoint: 1, kind: "speed" },
        ]);
    });

    it("reports a flyover that came back as fly-by, and the reverse", () => {
        const flipped: MissionItem[] = sent.map((it) =>
            it.command === MAV_CMD.NAV_WAYPOINT ? { ...it, param3: it.param3 > 0 ? 0 : 1 } : it,
        );
        expect(compareMissions(sent, flipped)).toEqual([
            { waypoint: 0, kind: "flyover" },
            { waypoint: 1, kind: "flyover" },
        ]);
    });

    it("judges an orbit's duration at each side's own speed", () => {
        const wide = { holdRadiusCm: 2000, maxVelocityCmS: 500 };
        const hold = (speed: number) => [wp({ type: "hold", pattern: "orbit", duration: 1, speed })];
        const intended = planToMissionItems(hold(2), { orbit: wide }).items;
        // Kept with no speed item and the turns of the default speed: it holds as long as planned, so
        // only the speed is reported.
        const atDefault = planToMissionItems(hold(0), { orbit: wide }).items;
        expect(compareMissions(intended, asWire(atDefault), { orbit: wide })).toEqual([{ waypoint: 0, kind: "speed" }]);
        // Turns computed at the plan's speed but flown at the default would end the hold early.
        const atPlanSpeed = intended.filter((it) => it.command !== MAV_CMD.DO_CHANGE_SPEED);
        expect(compareMissions(intended, atPlanSpeed, { orbit: wide })).toContainEqual({
            waypoint: 0,
            kind: "duration",
        });
    });

    it("reports changed positions and altitudes, but not the wire's rounding", () => {
        const plan = navItems([wp({}), wp({ latitude: -33.86 })]);
        expect(compareMissions(plan, asWire(plan))).toEqual([]);
        const moved = plan.map((it, i) => (i === 1 ? { ...it, x: it.x + 10, z: it.z + 1 } : it));
        expect(compareMissions(plan, moved)).toEqual([
            { waypoint: 1, kind: "position" },
            { waypoint: 1, kind: "altitude" },
        ]);
    });

    it("numbers differences as in the plan when a yaw rate is left out", () => {
        const sent = planToMissionItems([
            wp({ type: "yaw_rate", speed: 30 }),
            wp({ speed: 0 }),
            wp({ latitude: -33.86, speed: 0 }),
        ]);
        const moved = sent.items.map((it, i) => (i === 1 ? { ...it, x: it.x + 10 } : it));
        expect(compareMissions(sent.items, moved, { waypoints: sent.waypoints })).toEqual([
            { waypoint: 2, kind: "position" },
        ]);
    });

    it("numbers an item the vehicle has that wasn't sent by its place in the mission, speed items included", () => {
        const sent = planToMissionItems([wp({ speed: 10 }), wp({ latitude: -33.86, speed: 20 })]).items;
        // Two speed items and two waypoints were sent: the extra one is the mission's fifth item.
        expect(sent).toHaveLength(4);
        const kept = [...sent, ...navItems([wp({ type: "land" })])];
        expect(compareMissions(sent, kept)).toEqual([{ waypoint: 4, kind: "extra" }]);
    });

    it("reports items the vehicle has that weren't sent", () => {
        const plan = navItems([wp({})]);
        const extra = [...plan, ...navItems([wp({ type: "land" })])];
        expect(compareMissions(plan, extra)).toEqual([{ waypoint: 1, kind: "extra" }]);
    });

    it("reports changed durations and missing items", () => {
        const changed = [{ ...sent[0] }, { ...sent[1], param1: 9 }];
        expect(compareMissions(sent, changed)).toEqual([
            { waypoint: 0, kind: "duration" },
            { waypoint: 1, kind: "missing" },
        ]);
    });
});

describe("MavlinkMissionClient", () => {
    let vehicle: FakeVehicle;
    let client: MavlinkMissionClient;

    beforeEach(() => {
        vi.useFakeTimers();
        vehicle = new FakeVehicle([]);
        client = new MavlinkMissionClient(vehicle.sender, { sysid: 1, compid: 1 });
        const parser = new MavlinkParser();
        vehicle.deliver = (bytes) => parser.push(bytes).forEach((frame) => client.handleFrame(frame));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    const plan = planToMissionItems([wp({}), wp({ type: "flyby", speed: 20 }), wp({ type: "land" })]).items;

    it("uploads every item the vehicle requests, then reads them back", async () => {
        const upload = await client.upload(plan);
        expect(upload.result).toBe(MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED);
        expect(upload.missionId).toBe(vehicle.missionId());
        expect(upload.missionId).not.toBe(0);
        expect(vehicle.mission).toEqual(asWire(plan));

        const download = await client.download();
        expect(download).toEqual({ items: asWire(plan), missionId: upload.missionId });
    });

    it("asks again for an item the link dropped", async () => {
        vehicle.mission = [...plan];
        vehicle.dropMissionItems = new Set([2]);
        const pending = client.download();
        await vi.advanceTimersByTimeAsync(1500);
        expect((await pending).items).toEqual(asWire(plan));
    });

    it("resends the count when the vehicle never asks for the first item", async () => {
        vehicle.ignore.MISSION_COUNT = 1;
        const pending = client.upload(plan);
        await vi.advanceTimersByTimeAsync(1500);
        expect((await pending).result).toBe(MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED);
    });

    it("sends the last item again when the acknowledgement that ends an upload is lost", async () => {
        vehicle.loseUploadAcks = 1;
        const pending = client.upload(plan);
        await vi.advanceTimersByTimeAsync(1500);
        const upload = await pending;
        // The vehicle had stored the mission and was waiting for nothing: only the repeat gets its answer.
        expect(upload.result).toBe(MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED);
        expect(upload.missionId).toBe(vehicle.missionId());
        const lastItems = vehicle.received.filter(
            (frame) => frame.name === "MISSION_ITEM_INT" && frame.fields.seq === plan.length - 1,
        );
        expect(lastItems).toHaveLength(2);
        expect(vehicle.received.filter((frame) => frame.name === "MISSION_COUNT")).toHaveLength(1);
    });

    it.each([
        ["an item", "dropUploadedItems", 1],
        ["the vehicle's request for an item", "dropUploadRequests", 1],
        ["the vehicle's request for the last item", "dropUploadRequests", 2],
    ] as const)("finishes an upload when %s is lost on the way", async (_what, lost, seq) => {
        // The vehicle asks again by itself after 1.5 s: the upload has to still be listening then.
        vehicle.retryUploads = true;
        vehicle[lost] = new Set([seq]);
        const pending = client.upload(plan);
        await vi.advanceTimersByTimeAsync(4000);
        const upload = await pending;
        expect(upload.result).toBe(MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED);
        expect(vehicle.mission).toEqual(asWire(plan));
        expect(vehicle.received.filter((frame) => frame.name === "MISSION_COUNT")).toHaveLength(1);
    });

    it("reports the end of an upload that the vehicle gave up on", async () => {
        vehicle.retryUploads = true;
        vehicle.dropUploadedItems = new Set([1]);
        const pending = client.upload(plan);
        // Lost once more, each time the vehicle asks again.
        const lose = setInterval(() => vehicle.dropUploadedItems.add(1), 100);
        await vi.advanceTimersByTimeAsync(12000);
        clearInterval(lose);
        expect((await pending).result).toBe(MAV_MISSION_RESULT.MAV_MISSION_OPERATION_CANCELLED);
    });

    it("does not send an item twice when the count went twice and the vehicle asked twice", async () => {
        // The vehicle's first request comes after the count was sent again, and a second one right behind
        // it. A second copy of the item would end the upload as out of sequence.
        const deliver = vehicle.deliver;
        let held: Uint8Array[] | null = [];
        vehicle.deliver = (bytes) => (held ? held.push(bytes) : deliver(bytes));
        const pending = client.upload(plan);
        await vi.advanceTimersByTimeAsync(1600);
        expect(vehicle.received.filter((frame) => frame.name === "MISSION_COUNT")).toHaveLength(2);
        const late = held;
        held = null;
        late.forEach(deliver);
        await vi.advanceTimersByTimeAsync(200);
        const upload = await pending;
        expect(upload.result).toBe(MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED);
        expect(vehicle.mission).toEqual(asWire(plan));
    });

    it("does not take the late answer to a clear for the answer to the upload after it", async () => {
        vehicle.mission = [...plan];
        const deliver = vehicle.deliver;
        const upload = client.upload(plan);
        // An "accepted" from before this upload, before any of its items went out.
        deliver(missionAck(MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED));
        await vi.advanceTimersByTimeAsync(200);
        const result = await upload;
        expect(result.missionId).toBe(vehicle.missionId());
        const sentItems = vehicle.received.filter((frame) => frame.name === "MISSION_ITEM_INT");
        expect(sentItems).toHaveLength(plan.length);
    });

    it("takes no reply that the vehicle addressed to another ground station", async () => {
        const ours = new MavlinkMissionClient(
            vehicle.sender,
            { sysid: 1, compid: 1 },
            { self: { sysid: 255, compid: 190 } },
        );
        const parser = new MavlinkParser();
        const refusal = (system: number) =>
            parser
                .push(missionAck(MAV_MISSION_RESULT.MAV_MISSION_DENIED, system))
                .forEach((frame) => ours.handleFrame(frame));
        // Nothing reaches the vehicle of this test: only the injected replies answer.
        vehicle.ignore.MISSION_CLEAR_ALL = 9;
        let answer: number | null | undefined;
        void ours.clear().then((result) => (answer = result));
        await vi.advanceTimersByTimeAsync(10);
        refusal(254);
        await vi.advanceTimersByTimeAsync(10);
        expect(answer).toBeUndefined();
        refusal(255);
        await vi.advanceTimersByTimeAsync(10);
        expect(answer).toBe(MAV_MISSION_RESULT.MAV_MISSION_DENIED);
    });

    it("gives up on an upload whose last item is never acknowledged", async () => {
        vehicle.loseUploadAcks = 99;
        const pending = client.upload(plan);
        await vi.advanceTimersByTimeAsync(60000);
        expect((await pending).result).toBeNull();
    });

    it("reports the vehicle's refusal while it flies the mission", async () => {
        vehicle.flyingMission = true;
        expect((await client.upload(plan)).result).toBe(MAV_MISSION_RESULT.MAV_MISSION_DENIED);
        expect(await client.clear()).toBe(MAV_MISSION_RESULT.MAV_MISSION_DENIED);
    });

    it("clears the mission", async () => {
        vehicle.mission = [...plan];
        expect(await client.clear()).toBe(MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED);
        expect(vehicle.mission).toEqual([]);
    });

    it("sends nothing more once disposed, and doesn't start a queued transfer", async () => {
        vehicle.ignore.MISSION_REQUEST_LIST = 10;
        const download = client.download();
        const clear = client.clear();
        await vi.advanceTimersByTimeAsync(0);
        client.dispose();
        expect(await download).toEqual({ items: null, missionId: 0 });
        expect(await clear).toBeNull();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(vehicle.received.map((f) => f.name)).toEqual(["MISSION_REQUEST_LIST"]);
    });

    it("ends a download at once when it is disposed between its steps", async () => {
        vehicle.mission = [...plan];
        const parser = new MavlinkParser();
        vehicle.deliver = (bytes) =>
            parser.push(bytes).forEach((frame) => {
                client.handleFrame(frame);
                // Disposed after the count arrives, before the download asks for the first item.
                if (frame.name === "MISSION_COUNT") {
                    client.dispose();
                }
            });
        let settled = false;
        const pending = client.download().then((result) => ((settled = true), result));
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe(true);
        expect((await pending).items).toBeNull();
    });

    it("ends a download of an empty mission as unanswered when it is disposed as the count arrives", async () => {
        vehicle.mission = [];
        const parser = new MavlinkParser();
        vehicle.deliver = (bytes) =>
            parser.push(bytes).forEach((frame) => {
                client.handleFrame(frame);
                if (frame.name === "MISSION_COUNT") {
                    client.dispose();
                }
            });
        const pending = client.download();
        await vi.advanceTimersByTimeAsync(0);
        expect((await pending).items).toBeNull();
    });

    it("gives up on a vehicle that stops answering", async () => {
        vehicle.ignore.MISSION_REQUEST_LIST = 10;
        const pending = client.download();
        await vi.advanceTimersByTimeAsync(5000);
        expect(await pending).toEqual({ items: null, missionId: 0 });
    });
});

describe("useMavlinkMissionStore", () => {
    let transport: FakeTransport;
    let vehicle: FakeVehicle;
    let mavlink: ReturnType<typeof useMavlinkStore>;
    let mission: ReturnType<typeof useMavlinkMissionStore>;

    beforeEach(async () => {
        setActivePinia(createPinia());
        transport = new FakeTransport();
        vehicle = new FakeVehicle([]);
        vehicle.deliver = (bytes) => transport.receive(bytes);
        transport.send.mockImplementation(async (data: Uint8Array) => {
            vehicle.accept(data);
            return { bytesSent: data.length };
        });
        mavlink = useMavlinkStore();
        mavlink.setLinkOptions({
            heartbeatIntervalMs: 0,
            createTransport: () => transport as unknown as SerialProtocol,
        });
        mission = useMavlinkMissionStore();
        await mavlink.connect("tcp://127.0.0.1:5762");
        transport.receive(vehicleHeartbeat());
        await Promise.resolve();
    });

    afterEach(async () => {
        await mavlink.disconnect();
    });

    const plan = [
        wp({ type: "flyover", speed: 10 }),
        wp({ type: "flyby", speed: 20 }),
        wp({ type: "land", speed: 20 }),
    ];

    /** The vehicle's MISSION_CURRENT, from its autopilot unless another component is given. */
    const missionCurrent = (fields: { total: number; missionId?: number; state?: number; seq?: number }, compid = 1) =>
        transport.receive(
            vehicleFrame(
                "MISSION_CURRENT",
                {
                    seq: fields.seq ?? 0,
                    total: fields.total,
                    mission_state: fields.state ?? MISSION_STATE.NOT_STARTED,
                    mission_mode: 0,
                    mission_id: fields.missionId ?? 0,
                },
                { compid },
            ),
        );

    it("uploads a plan to fixed firmware with nothing lost", async () => {
        const report = await mission.uploadPlan(plan);
        expect(report).toEqual({
            result: MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED,
            losses: [],
            differences: [],
            verified: true,
            missionId: vehicle.missionId(),
        });
        expect(mission.items).toHaveLength(5);
        expect(mission.loadedMissionId).toBe(vehicle.missionId());
    });

    // Firmware before betaflight/betaflight#16142 stores no speed items. The app needs that firmware: it
    // reports the refusal, and does not upload the plan again without its speeds.
    it("reports the refusal of firmware that takes no speed items, and uploads nothing in their place", async () => {
        vehicle.missionRoundTrip = false;
        const report = await mission.uploadPlan(plan);
        expect(report).toEqual({
            result: MAV_MISSION_RESULT.MAV_MISSION_UNSUPPORTED,
            losses: [],
            differences: [],
            verified: false,
            missionId: 0,
        });
        expect(vehicle.mission).toEqual([]);
        expect(mission.items).toBeNull();
    });

    it("reports an upload refused while the mission is flown", async () => {
        vehicle.flyingMission = true;
        expect((await mission.uploadPlan(plan))?.result).toBe(MAV_MISSION_RESULT.MAV_MISSION_DENIED);
    });

    it("notices the mission changed on the vehicle from MISSION_CURRENT's id", async () => {
        await mission.uploadPlan(plan);
        const current = (missionId: number) => missionCurrent({ seq: 1, total: 5, missionId });
        current(mission.loadedMissionId);
        expect(mission.stale).toBe(false);
        expect(mission.currentSeq).toBe(1);
        current(mission.loadedMissionId + 1);
        expect(mission.stale).toBe(true);
    });

    it("forgets the mission read when another aircraft returns on the same ids", async () => {
        expect(await mission.download()).toBe(true);
        expect(mission.items).not.toBeNull();
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
            vi.setSystemTime(Date.now() + 3000);
            transport.receive(vehicleHeartbeat({ seq: 9 }));
        } finally {
            vi.useRealTimers();
        }
        expect(mission.items).toBeNull();
        expect(mission.loadedMissionId).toBe(0);
    });

    it("publishes nothing from a clear answered just before another aircraft takes over", async () => {
        vehicle.ignore.MISSION_CLEAR_ALL = 1;
        const pending = mission.clear();
        await Promise.resolve();
        const replacement = vehicleHeartbeat({ seq: 50 }, MAV_AUTOPILOT.ARDUPILOTMEGA);
        const ack = missionAck(MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED, 255, 51);
        // The acknowledgement settles the clear; the replacement's heartbeat then resets the mission state
        // before clear() resumes.
        const chunk = new Uint8Array(ack.length + replacement.length);
        chunk.set(ack);
        chunk.set(replacement, ack.length);
        transport.receive(chunk);
        expect(await pending).toBeNull();
        expect(mission.items).toBeNull();
    });

    it("reads MISSION_CURRENT's total as the spec gives it", () => {
        expect(missionTotal(5, MISSION_STATE.NOT_STARTED)).toBe(5);
        expect(missionTotal(0xffff, MISSION_STATE.UNKNOWN)).toBe(0);
        expect(missionTotal(0, MISSION_STATE.NO_MISSION)).toBe(0);
        // 0 without a NO_MISSION state: the count is not reported.
        expect(missionTotal(0, MISSION_STATE.UNKNOWN)).toBeNull();
    });

    it("sends nothing for a plan MAVLink can carry none of, and keeps the vehicle's mission", async () => {
        await mission.uploadPlan(plan);
        const stored = [...vehicle.mission];
        const yawOnly = [wp({ type: "yaw_rate", speed: 30 })];
        const report = await mission.uploadPlan(yawOnly);
        expect(report).toMatchObject({ result: null, empty: true, verified: false });
        expect(report?.losses).toEqual([{ waypoint: 0, kind: "yaw_rate" }]);
        expect(mission.lastUpload).toBe(report);
        expect(vehicle.mission).toEqual(stored);
    });

    it("falls back to the item count for a vehicle that reports no mission id", async () => {
        vehicle.missionRoundTrip = false;
        vehicle.mission = navItems(plan);
        await mission.download();
        const current = (total: number) => missionCurrent({ total, state: MISSION_STATE.UNKNOWN });
        current(3);
        expect(mission.stale).toBe(false);
        current(4);
        expect(mission.stale).toBe(true);
    });

    it("clears the mission", async () => {
        await mission.uploadPlan(plan);
        expect(await mission.clear()).toBe(MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED);
        expect(mission.items).toEqual([]);
    });

    it("drops the mark when the vehicle still has no mission after a plan write elsewhere", async () => {
        // A clear over USB/MSP of a plan the flight controller never had: no id changes, and none is
        // reported, so only "no mission, as read" can say the mission listed is still right.
        expect(await mission.download()).toBe(true);
        expect(mission.items).toEqual([]);
        mission.markPossiblyOutdated();
        missionCurrent({ total: 0xffff, state: MISSION_STATE.NO_MISSION });
        expect(mission.stale).toBe(false);
        expect(mission.possiblyOutdated).toBe(false);
    });

    it("does not call its own upload or clear a change before the vehicle's next report", async () => {
        missionCurrent({ total: 0xffff, state: MISSION_STATE.NO_MISSION });
        await mission.uploadPlan(plan);
        // No MISSION_CURRENT yet: the last one still gave the mission of before the upload.
        expect(mission.loadedMissionId).not.toBe(0);
        expect(mission.stale).toBe(false);
        expect(mission.vehicleMissionId).toBe(mission.loadedMissionId);

        await mission.clear();
        expect(mission.items).toEqual([]);
        expect(mission.stale).toBe(false);
    });

    it("takes the mission report of the autopilot only, not of another component of the vehicle", async () => {
        await mission.uploadPlan(plan);
        const id = mission.loadedMissionId;
        missionCurrent({ total: 5, missionId: id });
        // A companion computer on the same system id reports a mission of its own.
        missionCurrent({ total: 9, missionId: 0 }, 191);
        expect(mission.vehicleMissionId).toBe(id);
        expect(mission.vehicleTotal).toBe(5);
        expect(mission.stale).toBe(false);
        expect(mission.readForMissionId).toBe(id);
    });

    it("keeps the answer to a clear, a refusal included, until the next upload or clear", async () => {
        await mission.uploadPlan(plan);
        expect(mission.lastClear).toBeNull();
        vehicle.flyingMission = true;
        expect(await mission.clear()).toBe(MAV_MISSION_RESULT.MAV_MISSION_DENIED);
        expect(mission.lastClear).toMatchObject({ result: MAV_MISSION_RESULT.MAV_MISSION_DENIED });
        // The mission is still there, and so is the report of its upload.
        expect(mission.items).toHaveLength(5);
        expect(mission.lastUpload).not.toBeNull();

        vehicle.flyingMission = false;
        expect(await mission.clear()).toBe(MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED);
        expect(mission.lastClear).toEqual({ result: MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED, missionId: 0 });
        // The report of the upload is about a mission that is gone.
        expect(mission.lastUpload).toBeNull();
        await mission.uploadPlan(plan);
        expect(mission.lastClear).toBeNull();
    });

    it("keeps the answers to a clear and an upload over a read of the same mission", async () => {
        await mission.uploadPlan(plan);
        await mission.clear();
        expect(mission.lastClear).not.toBeNull();
        expect(await mission.download()).toBe(true);
        expect(mission.lastClear).not.toBeNull();

        await mission.uploadPlan(plan);
        expect(mission.lastUpload).not.toBeNull();
        // The automatic read does this after an upload: the report is about the mission it finds.
        expect(await mission.download()).toBe(true);
        expect(mission.lastUpload).not.toBeNull();
    });

    it("withdraws the answers to a clear and an upload when a read finds another mission", async () => {
        await mission.uploadPlan(plan);
        // Another ground station stores a mission of its own.
        vehicle.mission = planToMissionItems([wp({ altitude: 700 })]).items;
        expect(await mission.download()).toBe(true);
        expect(mission.lastUpload).toBeNull();

        await mission.clear();
        expect(mission.lastClear).not.toBeNull();
        vehicle.mission = planToMissionItems([wp({ altitude: 800 })]).items;
        expect(await mission.download()).toBe(true);
        expect(mission.lastClear).toBeNull();
    });

    it("keeps the report of a refused upload, and of one that was not verified, over the next read", async () => {
        await mission.uploadPlan(plan);
        vehicle.flyingMission = true;
        const refused = await mission.uploadPlan([wp({ altitude: 900 })]);
        expect(refused?.result).toBe(MAV_MISSION_RESULT.MAV_MISSION_DENIED);
        expect(await mission.download()).toBe(true);
        expect(mission.lastUpload).toBe(refused);

        vehicle.flyingMission = false;
        vehicle.ignore.MISSION_REQUEST_LIST = 99;
        const unverified = await mission.uploadPlan([wp({ altitude: 900 })]);
        expect(unverified).toMatchObject({ result: MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED, verified: false });
        // The automatic read follows the new mission id and finds the mission that was uploaded.
        vehicle.ignore.MISSION_REQUEST_LIST = 0;
        expect(await mission.download()).toBe(true);
        expect(mission.lastUpload).toBe(unverified);
    });

    it("withdraws the report of an upload while the next upload runs", async () => {
        await mission.uploadPlan(plan);
        const uploading = mission.uploadPlan(plan);
        expect(mission.lastUpload).toBeNull();
        await uploading;
        expect(mission.lastUpload).not.toBeNull();
    });

    it("says an orbit's turns are a guess until the vehicle's settings were read", async () => {
        const orbit = wp({ type: "hold", pattern: "orbit", duration: 2 });
        expect(mission.planAsItems([orbit]).losses).toEqual([{ waypoint: 0, kind: "orbitSettings" }]);
        const params = useMavlinkParamsStore();
        params.params = [
            { id: "WP_HOLD_RADIUS", value: 1000, type: 4, cliName: null, options: null, min: null, max: null },
            { id: "AP_MAX_VEL", value: 500, type: 4, cliName: null, options: null, min: null, max: null },
        ];
        // Read over the CLI, they are the settings of the board on the MSP connection, which need not be
        // this vehicle: still a guess.
        params.loadedFrom = "cli";
        expect(mission.planAsItems([orbit]).losses).toEqual([{ waypoint: 0, kind: "orbitSettings" }]);
        params.loadedFrom = "mavlink";
        expect(mission.planAsItems([orbit]).losses).toEqual([]);
        expect(mission.planAsItems([orbit]).items.at(-1)?.param3).toBe(10);
    });

    it("keeps the mark for a plan written while the read was under way", async () => {
        vehicle.mission = navItems(plan);
        const read = mission.download();
        mission.markPossiblyOutdated();
        expect(await read).toBe(true);
        expect(mission.possiblyOutdated).toBe(true);
    });

    it("drops the mark, the read time and a failed read with the vehicle they were about", async () => {
        vi.useFakeTimers();
        expect(mission.readAt).toBeNull();
        const before = Date.now();
        await mission.uploadPlan(plan);
        expect(mission.readAt).toBeGreaterThanOrEqual(before);
        mission.markPossiblyOutdated();
        await vi.advanceTimersByTimeAsync(3000);
        transport.receive(vehicleHeartbeat({ sysid: 2 }));
        expect(mission.possiblyOutdated).toBe(false);
        expect(mission.readAt).toBeNull();
        expect(mission.readFailed).toBe(false);
        vi.useRealTimers();
    });

    it("says the read failed when the vehicle stops answering, and keeps what was read before", async () => {
        await mission.uploadPlan(plan);
        const read = mission.items;
        vi.useFakeTimers();
        vehicle.ignore.MISSION_REQUEST_LIST = 100;
        const download = mission.download();
        // Heartbeats keep the vehicle the same one while the transfer times out.
        for (let elapsed = 0; elapsed < 60_000; elapsed += 1000) {
            await vi.advanceTimersByTimeAsync(1000);
            transport.receive(vehicleHeartbeat());
        }
        expect(await download).toBe(false);
        expect(mission.readFailed).toBe(true);
        expect(mission.items).toBe(read);
        vi.useRealTimers();

        vehicle.ignore.MISSION_REQUEST_LIST = 0;
        expect(await mission.download()).toBe(true);
        expect(mission.readFailed).toBe(false);
    });
});
