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
import type { LeaseLink } from "../../src/js/connection_manager";

const { platform, protocol, loader, transport, esptool } = vi.hoisted(() => {
    const loader = {
        main: vi.fn(),
        writeFlash: vi.fn(),
        after: vi.fn(),
    };
    const transport = { disconnect: vi.fn() };
    return {
        // What the facade's serial slot reports: only WebSerial gives a native port.
        platform: { nativePort: true },
        protocol: {
            connected: false,
            disconnect: vi.fn(),
            getNativePort: vi.fn(),
        },
        loader,
        transport,
        esptool: {
            ESPLoader: vi.fn(function () {
                return loader;
            }),
            Transport: vi.fn(function () {
                return transport;
            }),
        },
    };
});

vi.mock("../../src/js/localization", () => ({
    i18n: {
        getMessage: (key: string, args?: unknown[]) => (args ? `${key}:${args.join(",")}` : key),
    },
}));
// The facade's own handover is tested in serial.test.ts; here it stands in for one transport.
vi.mock("../../src/js/serial", async () => {
    const serial = {
        takeNativePort: vi.fn(async (address: { id: string }) => {
            const port = protocol.getNativePort(address.id);
            if (port && protocol.connected) {
                await protocol.disconnect();
            }
            return port;
        }),
        capabilitiesOf: vi.fn(() => ({ nativePort: platform.nativePort })),
    };
    // The facade registers itself as the link of the leases; this mock does it in its place.
    const { registerLeaseLink } = await import("../../src/js/connection_manager");
    registerLeaseLink(serial as unknown as LeaseLink);
    return { serial };
});
vi.mock("esptool-js", () => esptool);

const { default: ESP32 } = await import("../../src/js/protocols/esp32");
const { getConnectionManager } = await import("../../src/stores/connectionInstances");

/** A new flash lease: the native port is taken through it. */
function flashLease() {
    return getConnectionManager().acquireOperation("firmware_flasher");
}

const TYPES = { NEUTRAL: "neutral", VALID: "valid", INVALID: "invalid", ACTION: "action", FLASHING: "flashing" };
const IMAGE = new Uint8Array([0xe9, 1, 2, 3]);
const nativePort = { readable: null };

function flash(image = IMAGE, lease = flashLease()) {
    const flashingMessage = vi.fn();
    const flashProgress = vi.fn();
    const result = ESP32.connect({ type: "serial", id: "serial_0" }, 460800, image, {
        flashingMessage,
        flashProgress,
        flashMessageTypes: TYPES,
        lease,
    });
    return { result, flashingMessage, flashProgress };
}

beforeEach(() => {
    setActivePinia(createPinia());
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    protocol.getNativePort.mockReturnValue(nativePort);
    loader.main.mockResolvedValue("ESP32-S3");
    loader.writeFlash.mockImplementation(async ({ reportProgress }) => {
        reportProgress(0, 50, 200);
        reportProgress(0, 200, 200);
    });
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    platform.nativePort = true;
    protocol.connected = false;
});

describe("ESP32 flashing preconditions", () => {
    // Tauri, Android and a browser without Web Serial: their serial transport gives no W3C SerialPort.
    it("refuses when the serial transport gives no native port", async () => {
        platform.nativePort = false;
        const { result, flashingMessage } = flash();

        expect(await result).toBe(false);
        expect(flashingMessage).toHaveBeenCalledWith("firmwareFlasherEsp32NotSupported", "invalid");
        expect(esptool.Transport).not.toHaveBeenCalled();
    });

    it("refuses an empty image", async () => {
        const { result, flashingMessage } = flash(new Uint8Array(0));

        expect(await result).toBe(false);
        expect(flashingMessage).toHaveBeenCalledWith("firmwareFlasherFirmwareNotLoaded", "invalid");
    });

    it("refuses when nothing is selected", async () => {
        const result = await ESP32.connect(null, 460800, IMAGE, { flashingMessage: vi.fn() });

        expect(result).toBe(false);
        expect(protocol.getNativePort).not.toHaveBeenCalled();
    });

    it("does not take the native port without a held flash lease", async () => {
        const lease = flashLease();
        lease?.release();
        const { result, flashingMessage } = flash(IMAGE, lease);

        expect(await result).toBe(false);
        expect(protocol.getNativePort).not.toHaveBeenCalled();
        expect(flashingMessage).toHaveBeenCalledWith("firmwareFlasherEsp32NoPort", "invalid");
    });

    it("refuses a path with no native port", async () => {
        protocol.getNativePort.mockReturnValue(undefined);
        const { result, flashingMessage } = flash();

        expect(await result).toBe(false);
        expect(protocol.getNativePort).toHaveBeenCalledWith("serial_0");
        expect(flashingMessage).toHaveBeenCalledWith("firmwareFlasherEsp32NoPort", "invalid");
    });
});

describe("ESP32 flashing", () => {
    it("releases a connected port before esptool-js takes it", async () => {
        protocol.connected = true;

        await flash().result;

        expect(protocol.disconnect).toHaveBeenCalled();
        expect(protocol.disconnect.mock.invocationCallOrder[0]).toBeLessThan(
            esptool.Transport.mock.invocationCallOrder[0],
        );
    });

    it("flashes the image at 0x0, reports progress, resets and releases the port", async () => {
        const { result, flashingMessage, flashProgress } = flash();

        expect(await result).toBe(true);

        expect(esptool.Transport).toHaveBeenCalledWith(nativePort, false);
        expect(esptool.ESPLoader).toHaveBeenCalledWith(expect.objectContaining({ transport, baudrate: 460800 }));
        expect(loader.writeFlash).toHaveBeenCalledWith(
            expect.objectContaining({ fileArray: [{ data: IMAGE, address: 0 }], eraseAll: false }),
        );
        expect(flashProgress.mock.calls.map(([value]) => value)).toEqual([0, 25, 100, 100]);
        expect(flashingMessage).toHaveBeenCalledWith("firmwareFlasherEsp32Detected:ESP32-S3", "neutral");
        expect(flashingMessage).toHaveBeenLastCalledWith("firmwareFlasherEsp32Complete", "valid");
        expect(loader.after).toHaveBeenCalledWith("hard_reset");
        expect(transport.disconnect).toHaveBeenCalled();
        expect(ESP32.transport).toBeNull();
        expect(ESP32.loader).toBeNull();
    });

    it("reports a failure with its message and still releases the port", async () => {
        loader.main.mockRejectedValue(new Error("no sync"));
        const { result, flashingMessage, flashProgress } = flash();

        expect(await result).toBe(false);

        expect(flashingMessage).toHaveBeenLastCalledWith("firmwareFlasherEsp32Failed:no sync", "invalid");
        expect(flashProgress).toHaveBeenLastCalledWith(100);
        expect(transport.disconnect).toHaveBeenCalled();
    });
});
