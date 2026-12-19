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

import { describe, expect, it } from "vitest";
import { FlightLogParser, OLDEST_ACCEPTED_FIRMWARE } from "../../src/blackbox-viewer/flightlog_parser";
import { API_VERSION_ACCEPTED } from "../../src/js/data_storage";

// A minimal log: two fields, an I-frame at iteration 0 and a P-frame after it. The P-frame's
// iteration is predicted from the sampling interval, which is what these tests vary.
const HEADER = [
    "H Product:Blackbox flight data recorder by Nicholas Sherlock",
    "H Data version:2",
    "H Firmware revision:Betaflight 4.5.0 (abcdef) STM32F405",
    "H Field I name:loopIteration,time",
    "H Field I signed:0,0",
    "H Field I predictor:0,0",
    "H Field I encoding:1,1",
    "H Field P predictor:6,2",
    "H Field P encoding:9,0",
];

function logBytes(...extraHeader: string[]): Uint8Array {
    const text = `${[...HEADER, ...extraHeader].join("\n")}\n`;
    const bytes = [...text].map((c) => c.codePointAt(0)!);
    // I-frame: loopIteration 0, time 1000 (unsigned VB); P-frame: time delta 0 (signed VB).
    bytes.push(0x49, 0, 0xe8, 0x07, 0x50, 0);
    return new Uint8Array(bytes);
}

function parse(...extraHeader: string[]) {
    const bytes = logBytes(...extraHeader);
    const parser = new FlightLogParser(bytes);
    const frames: { type: string; iteration: number }[] = [];
    parser.onFrameReady = (valid, frame, frameType, _offset, _size) => {
        if (frameType !== "E" && valid) {
            frames.push({ type: frameType, iteration: frame[0] });
        }
    };
    parser.parseHeader(0, bytes.length);
    parser.parseLogData(false, undefined, bytes.length);
    return { parser, frames };
}

describe("FlightLogParser sampling interval", () => {
    it("predicts the next logged iteration from a valid P interval", () => {
        const { parser, frames } = parse("H P interval:1/2");

        expect(frames).toEqual([
            { type: "I", iteration: 0 },
            { type: "P", iteration: 2 },
        ]);
        expect(parser.stats.intentionallyAbsentIterations).toBe(1);
    });

    // Each of these used to make shouldHaveFrame() false for every iteration, so the first
    // P-frame looped forever in countIntentionallySkippedFrames() and froze the viewer.
    it.each([["H P interval:0"], ["H P interval:1/0"], ["H P interval:0/2"], ["H P interval:x"], ["H I interval:x"]])(
        "treats a garbled %s as logging every frame",
        (line) => {
            const { parser, frames } = parse(line);

            expect(frames).toEqual([
                { type: "I", iteration: 0 },
                { type: "P", iteration: 1 },
            ]);
            expect(parser.sysConfig.frameIntervalPNum).toBeGreaterThanOrEqual(1);
            expect(parser.sysConfig.frameIntervalPDenom).toBeGreaterThanOrEqual(1);
            expect(parser.sysConfig.frameIntervalI).toBeGreaterThanOrEqual(1);
        },
    );

    it("still clamps an I interval below 1", () => {
        expect(parse("H I interval:0").parser.sysConfig.frameIntervalI).toBe(1);
    });
});

describe("FlightLogParser firmware floor", () => {
    /** Parse just the header of a log whose revision line is `revision`, or that has none. */
    function parseHeaderWith(revision: string | null, ...extraHeader: string[]) {
        const lines = HEADER.filter((line) => !line.startsWith("H Firmware revision:"));
        if (revision !== null) {
            lines.push(`H Firmware revision:${revision}`);
        }
        const text = `${[...lines, ...extraHeader].join("\n")}\n`;
        const bytes = new Uint8Array([...text].map((c) => c.codePointAt(0)!));
        const parser = new FlightLogParser(bytes);
        parser.parseHeader(0, bytes.length);
        return parser;
    }

    it("takes the oldest firmware from the oldest API version the app accepts", () => {
        expect(OLDEST_ACCEPTED_FIRMWARE).toBe("4.3.0");
        expect(parseHeaderWith("Betaflight 4.3.0 (abcdef) STM32F405").sysConfig.apiVersion).toBe(API_VERSION_ACCEPTED);
    });

    it.each([
        ["Betaflight 4.3.0 (abcdef) STM32F405", "1.44.0"],
        ["Betaflight 4.4.2 (abcdef) STM32F405", "1.45.0"],
        ["Betaflight 4.5.1 (abcdef) STM32F405", "1.46.0"],
        ["Betaflight 2025.12.0 (abcdef) STM32F405", "1.47.0"],
        ["Betaflight 2026.6.0 (abcdef) STM32F405", "1.48.0"],
        ["Betaflight 2026.12.0 (abcdef) STM32F405", "1.49.0"],
    ])("resolves %s to API %s", (revision, apiVersion) => {
        expect(parseHeaderWith(revision).sysConfig.apiVersion).toBe(apiVersion);
    });

    it.each([
        ["Betaflight 4.2.11 (abcdef) STM32F405"],
        ["Betaflight 3.5.7 (abcdef) STM32F405"],
        ["Cleanflight 2.5.0 (abcdef) STM32F405"],
        ["INAV 7.1.0 (abcdef) MATEKF405"],
        ["Butterflight 3.6.0 (abcdef) STM32F405"],
    ])("refuses a log from %s, naming the firmware it needs", (revision) => {
        expect(() => parseHeaderWith(revision)).toThrow(
            `Unsupported log, needs Betaflight 4.3.0 or newer (log is from ${revision})`,
        );
    });

    it("refuses a log without a firmware revision", () => {
        expect(() => parseHeaderWith(null)).toThrow("Unsupported log, needs Betaflight 4.3.0 or newer");
    });

    it("identifies Betaflight by its revision, not the Cleanflight firmware type it still writes", () => {
        const parser = parseHeaderWith("Betaflight 4.5.0 (abcdef) STM32F405", "H Firmware type:Cleanflight");

        expect(parser.sysConfig.firmwareVersion).toBe("4.5.0");
    });

    it("reads the filter cutoffs, notches and acceleration limits the way 4.3 and later log them", () => {
        const { sysConfig } = parseHeaderWith(
            "Betaflight 4.3.0 (abcdef) STM32F405",
            "H gyro_lowpass_hz:250",
            "H gyro_notch_hz:0,300",
            "H rateAccelLimit:500",
        );

        expect(sysConfig.gyro_lowpass_hz).toBe(250);
        expect(sysConfig.gyro_notch_hz).toEqual([0, 300]);
        expect(sysConfig.rateAccelLimit).toBe(0.5);
    });
});
