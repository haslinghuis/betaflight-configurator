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
import { nextTick, watch } from "vue";

/** The Flight Plan tab's shared plan, as the read store sees it. */
const flightPlan = vi.hoisted(() => ({
    waypoints: [] as unknown[],
    /** Counts the loads of a whole plan, as the plan's own planLoads. */
    loads: 0,
    replacePlan: null as unknown,
}));
vi.mock("../../src/composables/useFlightPlan", async () => {
    const { reactive, toRef } = await import("vue");
    // Reactive, as the plan is: the store's notice follows it.
    const state = reactive({ waypoints: [] as unknown[], loads: 0 });
    Object.defineProperties(flightPlan, {
        waypoints: { get: () => state.waypoints, set: (value: unknown[]) => (state.waypoints = value) },
        loads: { get: () => state.loads, set: (value: number) => (state.loads = value) },
    });
    return {
        useFlightPlan: () => ({
            waypoints: toRef(state, "waypoints"),
            planLoads: toRef(state, "loads"),
            replacePlan: (waypoints: unknown[]) => (flightPlan.replacePlan as (w: unknown[]) => void)(waypoints),
        }),
    };
});

import type { SerialProtocol } from "../../src/js/serial";
import { MAV_AUTOPILOT, MAV_STATE, MAV_TYPE } from "../../src/js/protocols/mavlink/definitions";
import { planToMissionItems, type PlanWaypoint } from "../../src/js/protocols/mavlink/missionItems";
import { useMavlinkStore } from "../../src/stores/mavlink";
import { useMavlinkMissionStore } from "../../src/stores/mavlinkMission";
import { useMavlinkPlanReadStore } from "../../src/stores/mavlinkPlanRead";
import { useMavlinkParamsStore } from "../../src/stores/mavlinkParams";
import { FakeTransport, FakeVehicle, vehicleFrame, vehicleHeartbeat } from "./mavlinkFakes";

const wp = (overrides: Partial<PlanWaypoint> = {}): PlanWaypoint => ({
    latitude: -33.85,
    longitude: 151.21,
    altitude: 400,
    speed: 10,
    type: "flyover",
    duration: 0,
    pattern: "none",
    ...overrides,
});

describe("useMavlinkPlanReadStore", () => {
    let transport: FakeTransport;
    let vehicle: FakeVehicle;
    let mavlink: ReturnType<typeof useMavlinkStore>;
    let mission: ReturnType<typeof useMavlinkMissionStore>;
    let planRead: ReturnType<typeof useMavlinkPlanReadStore>;
    let replacePlan: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
        setActivePinia(createPinia());
        flightPlan.waypoints = [];
        replacePlan = vi.fn((waypoints: unknown[]) => {
            flightPlan.waypoints = waypoints;
            flightPlan.loads++;
        });
        flightPlan.replacePlan = replacePlan;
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
        planRead = useMavlinkPlanReadStore();
        await mavlink.connect("tcp://127.0.0.1:5762");
        transport.receive(vehicleHeartbeat());
        vehicle.mission = planToMissionItems([wp(), wp({ type: "land", altitude: 0 })]).items;
    });

    afterEach(async () => {
        vi.useRealTimers();
        await mavlink.disconnect();
    });

    /** The link opened again: the vehicle is a new one, and takes the mission client's options. */
    const reconnect = async (heartbeat = vehicleHeartbeat()) => {
        await mavlink.disconnect();
        await mavlink.connect("tcp://127.0.0.1:5762");
        transport.receive(heartbeat);
    };
    /** Another vehicle takes over the link, once the first one has been silent long enough. Needs fake timers. */
    const anotherVehicleTakesOver = async () => {
        await vi.advanceTimersByTimeAsync(3000);
        transport.receive(vehicleHeartbeat({ sysid: 2 }));
    };

    it("reads the mission into an empty editor, says so, and does not ask about the plan its own read loaded", async () => {
        // The tab considers the first load when a read completes, which is before the Read action goes on.
        const stop = watch(
            () => mission.readAt,
            () => planRead.considerFirstLoad(false),
        );
        await planRead.readIntoEditor();
        await nextTick();
        expect(replacePlan).toHaveBeenCalledOnce();
        expect(replacePlan.mock.calls[0][0].map((w: PlanWaypoint) => w.type)).toEqual(["flyover", "land"]);
        expect(planRead.question).toBeNull();
        expect(planRead.loaded?.waypoints).toHaveLength(2);
        stop();

        planRead.dismiss();
        expect(planRead.loaded).toBeNull();
    });

    it("changes nothing when the Read action got no answer, and leaves the first load open", async () => {
        mission.setClientOptions({ timeoutMs: 20, attempts: 1 });
        await reconnect();
        vehicle.ignore.MISSION_REQUEST_LIST = 1;
        await planRead.readIntoEditor();
        expect(mission.readFailed).toBe(true);
        expect(replacePlan).not.toHaveBeenCalled();
        expect(planRead.question).toBeNull();
        expect(planRead.loaded).toBeNull();

        await mission.download();
        planRead.considerFirstLoad(false);
        expect(replacePlan).toHaveBeenCalledOnce();
    });

    describe("the notice of a load", () => {
        beforeEach(async () => {
            await planRead.readIntoEditor();
            expect(planRead.loaded?.waypoints).toHaveLength(2);
        });

        it.each<[string, () => unknown, boolean]>([
            ["stays while the plan is edited", () => (flightPlan.waypoints = [wp()]), true],
            ["is over when another plan was loaded", () => flightPlan.loads++, false],
            ["is over when the plan was cleared", () => (flightPlan.waypoints = []), false],
            [
                "is over for the plan made after it was cleared",
                () => {
                    flightPlan.waypoints = [];
                    flightPlan.waypoints = [wp()];
                },
                false,
            ],
            ["is over when the link closes", () => mavlink.disconnect(), false],
        ])("%s", async (_title, change, stays) => {
            await change();
            expect(planRead.loaded?.waypoints.length ?? null).toBe(stays ? 2 : null);
        });
    });

    it("converts for a fixed wing when the vehicle says it is one", async () => {
        const orbit = wp({ type: "hold", pattern: "orbit", duration: 2 });
        const params = useMavlinkParamsStore();
        params.loadedFrom = "mavlink";
        params.params = [
            { id: "WP_HOLD_RADIUS", value: 200, type: 4, cliName: null, options: null, min: null, max: null },
            { id: "AP_MAX_VEL", value: 500, type: 4, cliName: null, options: null, min: null, max: null },
        ];
        expect(mission.planAsItems([orbit]).losses).toEqual([]);
        vehicle.mission = planToMissionItems([wp(), orbit]).items;

        // Another vehicle on the link, as a new aircraft: a fixed wing.
        await reconnect(
            vehicleFrame("HEARTBEAT", {
                type: MAV_TYPE.FIXED_WING,
                autopilot: MAV_AUTOPILOT.BETAFLIGHT,
                base_mode: 0x51,
                custom_mode: 7,
                system_status: MAV_STATE.STANDBY,
            }),
        );
        expect(mission.planAsItems([orbit]).losses).toEqual([{ waypoint: 0, kind: "wingOrbit" }]);

        await planRead.readIntoEditor();
        expect(planRead.loaded?.waypoints.map((w) => w.type)).toEqual(["flyover"]);
        expect(planRead.loaded?.unreadable.map((entry) => entry.kind)).toEqual(["wingOrbit"]);
    });

    it("never replaces waypoints without the user's answer", async () => {
        flightPlan.waypoints = [wp()];
        await planRead.readIntoEditor();
        expect(replacePlan).not.toHaveBeenCalled();
        expect(planRead.question?.waypoints).toHaveLength(2);

        planRead.cancel();
        expect(planRead.question).toBeNull();
        expect(replacePlan).not.toHaveBeenCalled();

        await planRead.readIntoEditor();
        planRead.confirm();
        expect(replacePlan).toHaveBeenCalledOnce();
        expect(planRead.question).toBeNull();
        expect(planRead.loaded?.waypoints).toHaveLength(2);
    });

    it("loads nothing, and says nothing, when an empty mission is read into an empty editor", async () => {
        vehicle.mission = [];
        await planRead.readIntoEditor();
        expect(mission.items).toEqual([]);
        expect(replacePlan).not.toHaveBeenCalled();
        expect(planRead.loaded).toBeNull();
        expect(planRead.question).toBeNull();
    });

    it("withdraws the question when another vehicle takes over the link", async () => {
        vi.useFakeTimers();
        flightPlan.waypoints = [wp()];
        await planRead.readIntoEditor();
        expect(planRead.question).not.toBeNull();

        await anotherVehicleTakesOver();
        expect(planRead.question).toBeNull();
        planRead.confirm();
        expect(replacePlan).not.toHaveBeenCalled();
    });

    describe("the first load", () => {
        it("loads a vehicle's mission into an empty editor once", async () => {
            planRead.considerFirstLoad(false);
            expect(replacePlan).not.toHaveBeenCalled();

            await mission.download();
            planRead.considerFirstLoad(false);
            expect(replacePlan).toHaveBeenCalledOnce();
            expect(planRead.loaded?.waypoints).toHaveLength(2);

            // The user clears the editor; a later read updates Fly only.
            flightPlan.waypoints = [];
            await mission.download();
            planRead.considerFirstLoad(false);
            expect(replacePlan).toHaveBeenCalledOnce();
        });

        it.each<[string, () => Promise<void>]>([
            [
                "leaves the editor alone when it has waypoints, also after they are gone",
                async () => {
                    flightPlan.waypoints = [wp()];
                    await mission.download();
                    planRead.considerFirstLoad(false);
                    flightPlan.waypoints = [];
                },
            ],
            [
                "leaves the editor to MSP when that is connected",
                async () => {
                    await mission.download();
                    planRead.considerFirstLoad(true);
                },
            ],
            [
                "loads nothing, and says nothing, for a vehicle without a mission",
                async () => {
                    vehicle.mission = [];
                    await mission.download();
                },
            ],
            [
                "does not follow a read the user asked for and declined",
                async () => {
                    flightPlan.waypoints = [wp()];
                    await planRead.readIntoEditor();
                    planRead.cancel();
                    flightPlan.waypoints = [];
                },
            ],
        ])("%s", async (_title, arrange) => {
            await arrange();
            planRead.considerFirstLoad(false);
            expect(replacePlan).not.toHaveBeenCalled();
            expect(planRead.loaded).toBeNull();
            expect(planRead.question).toBeNull();
        });

        it("considers another vehicle's mission anew", async () => {
            vi.useFakeTimers();
            await mission.download();
            planRead.considerFirstLoad(false);
            flightPlan.waypoints = [];

            await anotherVehicleTakesOver();
            planRead.considerFirstLoad(false);
            expect(replacePlan).toHaveBeenCalledOnce();
            // Its mission, once read.
            mission.items = planToMissionItems([wp()]).items;
            planRead.considerFirstLoad(false);
            expect(replacePlan).toHaveBeenCalledTimes(2);
            expect(planRead.loaded?.waypoints).toHaveLength(1);
        });
    });
});
