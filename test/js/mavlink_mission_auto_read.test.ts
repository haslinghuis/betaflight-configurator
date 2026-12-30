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
import { defineComponent, ref } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import type { SerialProtocol } from "../../src/js/serial";
import { MAV_PROTOCOL_CAPABILITY, MISSION_STATE } from "../../src/js/protocols/mavlink/definitions";
import { planToMissionItems, type PlanWaypoint } from "../../src/js/protocols/mavlink/missionItems";
import { useMavlinkMissionAutoRead } from "../../src/composables/useMavlinkMissionAutoRead";
import { useMavlinkStore } from "../../src/stores/mavlink";
import { useMavlinkMissionStore } from "../../src/stores/mavlinkMission";
import { FakeTransport, FakeVehicle, vehicleFrame, vehicleHeartbeat } from "./mavlinkFakes";

const wp = (overrides: Partial<PlanWaypoint> = {}): PlanWaypoint => ({
    latitude: 1,
    longitude: 2,
    altitude: 400,
    speed: 10,
    type: "flyover",
    duration: 0,
    pattern: "none",
    ...overrides,
});

/** The automatic read with the mission store and a vehicle that answers, and a save over MSP as the tab runs it. */
describe("the automatic mission read with the mission store", () => {
    let transport: FakeTransport;
    let vehicle: FakeVehicle;
    let mavlink: ReturnType<typeof useMavlinkStore>;
    let mission: ReturnType<typeof useMavlinkMissionStore>;
    let host: VueWrapper;
    const mspBusy = ref(false);
    const settingsSettled = ref(true);

    const settle = async () => {
        for (let i = 0; i < 20; i++) {
            await flushPromises();
        }
    };
    /** The vehicle's MISSION_CURRENT, sent at 1 Hz. */
    const reportMission = (missionId = vehicle.missionId()) =>
        transport.receive(
            vehicleFrame("MISSION_CURRENT", {
                seq: 0,
                total: vehicle.mission.length || 0xffff,
                mission_state: MISSION_STATE.NOT_STARTED,
                mission_mode: 0,
                mission_id: missionId,
            }),
        );
    /** Another mission than the one of the first read. */
    const otherMission = () => planToMissionItems([wp({ altitude: 500 })]).items;
    const reads = () => vehicle.received.filter((frame) => frame.name === "MISSION_REQUEST_LIST").length;

    beforeEach(async () => {
        setActivePinia(createPinia());
        mspBusy.value = false;
        settingsSettled.value = true;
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
        host = mount(
            defineComponent({
                setup() {
                    useMavlinkMissionAutoRead({ settingsSettled, mspBusy });
                    return () => null;
                },
            }),
        );
        await mavlink.connect("tcp://127.0.0.1:5762");
        vehicle.mission = planToMissionItems([wp()]).items;
        transport.receive(vehicleHeartbeat());
        reportMission();
        await settle();
    });

    afterEach(async () => {
        vi.useRealTimers();
        host.unmount();
        await mavlink.disconnect();
    });

    /** The link opened again, with nothing heard from the vehicle yet. */
    const reconnect = async () => {
        await mavlink.disconnect();
        await mavlink.connect("tcp://127.0.0.1:5762");
        vehicle.received.length = 0;
    };
    /** A new vehicle whose first read gets no answer, and gives up soon. */
    const firstReadUnanswered = async () => {
        mission.setClientOptions({ timeoutMs: 20, attempts: 1 });
        await reconnect();
        vehicle.ignore.MISSION_REQUEST_LIST = 1;
        transport.receive(vehicleHeartbeat());
        reportMission();
    };

    // The orbit settings decide how a mission's turns are read, so the mission waits for them.
    it("waits for the vehicle's settings read to be over", async () => {
        settingsSettled.value = false;
        await reconnect();
        transport.receive(vehicleHeartbeat());
        reportMission();
        await settle();
        expect(reads()).toBe(0);

        settingsSettled.value = true;
        await settle();
        expect(reads()).toBe(1);
    });

    it("reads the mission of another vehicle that takes over the link", async () => {
        vi.useFakeTimers();
        const before = reads();
        await vi.advanceTimersByTimeAsync(3000);
        transport.receive(vehicleHeartbeat({ sysid: 2 }));
        await settle();
        expect(reads()).toBeGreaterThan(before);
        const asked = vehicle.received.filter((frame) => frame.name === "MISSION_REQUEST_LIST").at(-1);
        expect(asked?.fields).toMatchObject({ target_system: 2 });
    });

    it("reads nothing from a vehicle that reports no mission support", async () => {
        await reconnect();
        transport.receive(vehicleHeartbeat());
        transport.receive(
            vehicleFrame("AUTOPILOT_VERSION", {
                capabilities: BigInt(MAV_PROTOCOL_CAPABILITY.MAVLINK2),
                uid: 0n,
                flight_sw_version: 0,
                middleware_sw_version: 0,
                os_sw_version: 0,
                board_version: 0,
                vendor_id: 0,
                product_id: 0,
                flight_custom_version: [],
                middleware_custom_version: [],
                os_custom_version: [],
            }),
        );
        reportMission();
        await settle();
        expect(reads()).toBe(0);
    });

    it("reads once more, and not twice, when the vehicle reports another mission", async () => {
        vehicle.mission = otherMission();
        reportMission();
        await settle();
        expect(reads()).toBe(2);
        expect(mission.stale).toBe(false);
    });

    // The report is newer than what the read brings: the read does not hide it.
    it("reads again when the vehicle reports another mission while a read runs", async () => {
        vehicle.mission = otherMission();
        let reported = false;
        transport.send.mockImplementation(async (data: Uint8Array) => {
            vehicle.accept(data);
            if (!reported && reads() === 2) {
                reported = true;
                reportMission(vehicle.missionId() + 1);
            }
            return { bytesSent: data.length };
        });
        reportMission();
        await settle();
        expect(reported).toBe(true);
        expect(reads()).toBe(3);
    });

    it("reads again when the mission is the one of the first read once more, after an upload", async () => {
        const first = vehicle.mission;
        await mission.uploadPlan([wp({ altitude: 900 })]);
        reportMission();
        await settle();
        const before = reads();

        // Written back by another way, as a clear over MSP ends at "no mission" again.
        vehicle.mission = first;
        reportMission();
        await settle();
        expect(reads()).toBe(before + 1);
        expect(mission.stale).toBe(false);
    });

    it("does not repeat a read that got no answer until the vehicle reports another mission", async () => {
        await firstReadUnanswered();
        await vi.waitFor(() => expect(mission.readFailed).toBe(true));
        await settle();
        expect(reads()).toBe(1);

        reportMission();
        await settle();
        expect(reads()).toBe(1);

        vehicle.mission = otherMission();
        reportMission();
        await settle();
        expect(reads()).toBe(2);
        expect(mission.readFailed).toBe(false);
    });

    it("reads the mission that replaced the one a failed read was for", async () => {
        // The read of the first mission gets no answer, as when a save over MSP cancels it; the vehicle
        // reports the saved mission before the read gives up.
        await firstReadUnanswered();
        await settle();
        expect(reads()).toBe(1);
        vehicle.mission = otherMission();
        reportMission();

        await vi.waitFor(() => expect(reads()).toBe(2));
        await settle();
        expect(mission.readFailed).toBe(false);
        expect(mission.loadedMissionId).toBe(vehicle.missionId());
    });

    it("drops the mark of a save over MSP when the vehicle reports the mission that was read", async () => {
        mission.markPossiblyOutdated();
        expect(mission.possiblyOutdated).toBe(true);
        reportMission();
        expect(mission.possiblyOutdated).toBe(false);
        expect(reads()).toBe(1);
    });

    it("keeps the mark of a save over MSP while the vehicle reports no mission id", async () => {
        vehicle.missionRoundTrip = false;
        vehicle.mission = otherMission();
        await mission.download();
        expect(mission.loadedMissionId).toBe(0);
        mission.markPossiblyOutdated();
        reportMission();
        expect(mission.possiblyOutdated).toBe(true);
    });

    it("clears the mark of a save over MSP with the read that follows it", async () => {
        // The tab marks the mission before its save is over, which the read waits for.
        mspBusy.value = true;
        vehicle.mission = otherMission();
        reportMission();
        await settle();
        expect(reads()).toBe(1);
        mission.markPossiblyOutdated();
        mspBusy.value = false;
        await settle();

        expect(reads()).toBe(2);
        expect(mission.possiblyOutdated).toBe(false);
    });

    it("says that it reads while a read runs, and not during an upload", async () => {
        const read = mission.download();
        expect(mission.reading).toBe(true);
        await read;
        expect(mission.reading).toBe(false);

        const upload = mission.uploadPlan([wp({ altitude: 900 })]);
        expect(mission.busy).toBe(true);
        expect(mission.reading).toBe(false);
        await upload;
    });

    it("stays busy until the last of two transfers is over", async () => {
        const read = mission.download();
        const upload = mission.uploadPlan([wp({ altitude: 900 })]);
        await read;
        expect(mission.busy).toBe(true);
        await upload;
        expect(mission.busy).toBe(false);
    });
});
