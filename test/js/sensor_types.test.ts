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
import MSP from "../../src/js/msp";
import { serial } from "../../src/js/serial";
import { API_VERSION_1_46, API_VERSION_1_47, API_VERSION_1_48, API_VERSION_1_49 } from "../../src/js/data_storage";
import { fetchSensorNames, gpsProtocols, sensorTypes } from "../../src/js/sensor_types";
import { useFlightControllerStore } from "../../src/stores/fc";

function replyToCli(lines: string[]) {
    return vi.spyOn(MSP, "send_cli_command").mockImplementation((_command, callback) => {
        callback?.(lines);
    });
}

describe("sensor_types", () => {
    let fcStore: ReturnType<typeof useFlightControllerStore>;

    beforeEach(() => {
        setActivePinia(createPinia());
        fcStore = useFlightControllerStore();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    describe("fetchSensorNames", () => {
        it("parses each line into its sensor, mapping rangefinder to sonar", async () => {
            const cli = replyToCli(["gyro: AUTO, NONE, BMI270", "rangefinder: NONE,TFMINI", "mag: AUTO,NONE,QMC5883"]);

            await fetchSensorNames();

            expect(cli).toHaveBeenCalledWith("sensor_hardware", expect.any(Function), { timeoutMs: 2000 });
            expect(fcStore.sensorNames.gyro).toEqual(["AUTO", "NONE", "BMI270"]);
            expect(fcStore.sensorNames.sonar).toEqual(["NONE", "TFMINI"]);
            expect(fcStore.sensorNames.mag).toEqual(["AUTO", "NONE", "QMC5883"]);
            expect(fcStore.sensorNames.acc).toEqual([]);
        });

        it("ignores lines without a separator and sensor types it does not know", async () => {
            replyToCli(["# sensor_hardware", "lidar: NONE,X", "baro: DEFAULT,NONE"]);

            await fetchSensorNames();

            expect(fcStore.sensorNames).not.toHaveProperty("lidar");
            expect(fcStore.sensorNames.baro).toEqual(["DEFAULT", "NONE"]);
        });

        it("gives up when the FC does not answer, and lets the next CLI command go", async () => {
            vi.useFakeTimers();
            const sent = vi.spyOn(serial, "send").mockResolvedValue({ bytesSent: 1 });
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
            try {
                const fetching = fetchSensorNames();
                MSP.send_cli_command("get mag_hardware");
                expect(sent).toHaveBeenCalledTimes(1);

                await vi.advanceTimersByTimeAsync(2000 + MSP.cli_drain_grace_ms);

                expect(sent).toHaveBeenCalledTimes(2);
                await fetching;
                expect(warn).toHaveBeenCalledWith(expect.stringContaining("Timed out"));
                expect(fcStore.sensorNames.gyro).toEqual([]);
            } finally {
                MSP.disconnect_cleanup();
                vi.useRealTimers();
            }
        });

        it("asks the FC again after a failed fetch", async () => {
            fcStore.config.apiVersion = API_VERSION_1_48;
            vi.spyOn(console, "warn").mockImplementation(() => {});
            const cli = vi.spyOn(MSP, "send_cli_command").mockImplementationOnce((_command, callback) => {
                callback?.([], new Error("Timed out"));
            });
            expect((await sensorTypes()).mag.elements).toEqual([]);

            cli.mockImplementationOnce((_command, callback) => {
                callback?.(["mag: AUTO,NONE"]);
            });
            expect((await sensorTypes()).mag.elements).toEqual(["AUTO", "NONE"]);
        });
    });

    describe("sensorTypes", () => {
        it("uses the names the FC reports from API 1.48, fetching them once", async () => {
            fcStore.config.apiVersion = API_VERSION_1_48;
            const cli = replyToCli(["mag: AUTO,NONE,DRONECAN"]);

            const types = await sensorTypes();
            await sensorTypes();

            expect(cli).toHaveBeenCalledTimes(1);
            expect(types.mag).toEqual({ name: "Magnetometer", elements: ["AUTO", "NONE", "DRONECAN"] });
            expect(types.pitot).toBeUndefined();
        });

        it("adds pitot from API 1.49", async () => {
            fcStore.config.apiVersion = API_VERSION_1_49;
            replyToCli(["pitot: NONE,MS4525"]);

            const types = await sensorTypes();

            expect(types.pitot).toEqual({ name: "Pitot", elements: ["NONE", "MS4525"] });
        });

        it("falls back to the built-in lists before API 1.48", async () => {
            fcStore.config.apiVersion = API_VERSION_1_46;
            const cli = replyToCli([]);

            const types = await sensorTypes();

            expect(cli).not.toHaveBeenCalled();
            expect(types.gyro.elements).toContain("MPU3050");
            expect(types.pitot).toBeUndefined();
        });

        it("drops deprecated gyros and adds new ones for API 1.47", async () => {
            fcStore.config.apiVersion = API_VERSION_1_47;

            const types = await sensorTypes();

            expect(types.gyro.elements).not.toContain("MPU3050");
            expect(types.gyro.elements.slice(-6)).toEqual([
                "IIM42653",
                "ICM45605",
                "ICM45686",
                "ICM40609D",
                "IIM42652",
                "VIRTUAL",
            ]);
            expect(types.acc.elements).not.toContain("ADXL345");
        });
    });

    describe("gpsProtocols", () => {
        it("offers VIRTUAL from API 1.47", () => {
            fcStore.config.apiVersion = API_VERSION_1_46;
            expect(gpsProtocols()).toEqual(["NMEA", "UBLOX", "MSP"]);

            fcStore.config.apiVersion = API_VERSION_1_47;
            expect(gpsProtocols()).toEqual(["NMEA", "UBLOX", "MSP", "VIRTUAL"]);
        });
    });
});
