import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import MSP, { cliRebootReturnsToFirmware, isCliRebootReply } from "../../src/js/msp";
import { serial } from "../../src/js/serial";

const STX = 0x02;
const ETX = 0x03;
const LF = 0x0a;

function toReadInfo(bytes: number[]) {
    return { data: new Uint8Array(bytes).buffer };
}

function responseBytes(body: string) {
    const bytes: number[] = [STX];
    for (let i = 0; i < body.length; i++) {
        bytes.push(body.codePointAt(i)!);
    }
    bytes.push(LF, ETX);
    return bytes;
}

describe("MSP CLI queue", () => {
    let serialSendSpy: MockInstance<typeof serial.send>;

    beforeEach(() => {
        vi.useFakeTimers();
        serialSendSpy = vi
            .spyOn(serial, "send")
            .mockImplementation(async (data) => ({ bytesSent: (data as ArrayBuffer).byteLength }));
        MSP.cli_queue.length = 0;
        MSP.cli_in_flight = null;
        MSP.cli_callback = null;
        MSP.cli_buffer.length = 0;
        MSP.cli_output.length = 0;
        MSP.cli_discarding = false;
        if (MSP.cli_timer) {
            clearTimeout(MSP.cli_timer);
            MSP.cli_timer = null;
        }
        if (MSP.cli_drain_timer) {
            clearTimeout(MSP.cli_drain_timer);
            MSP.cli_drain_timer = null;
        }
        MSP.state = MSP.decoder_states.IDLE;
    });

    afterEach(() => {
        if (MSP.cli_timer) {
            clearTimeout(MSP.cli_timer);
            MSP.cli_timer = null;
        }
        if (MSP.cli_drain_timer) {
            clearTimeout(MSP.cli_drain_timer);
            MSP.cli_drain_timer = null;
        }
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("serialises commands in push order", () => {
        const order: [string, string[]][] = [];

        MSP.send_cli_command("first", (lines) => order.push(["first", lines]));
        MSP.send_cli_command("second", (lines) => order.push(["second", lines]));

        expect(serialSendSpy).toHaveBeenCalledTimes(1);

        MSP.read(toReadInfo(responseBytes("hello-first")));
        expect(order).toEqual([["first", ["hello-first", ""]]]);
        expect(serialSendSpy).toHaveBeenCalledTimes(2);

        MSP.read(toReadInfo(responseBytes("hello-second")));
        expect(order).toEqual([
            ["first", ["hello-first", ""]],
            ["second", ["hello-second", ""]],
        ]);
    });

    it("ends a rebooting command on the Rebooting line, which has no ETX", () => {
        const results: { cmd?: string; lines?: string[]; error?: Error | null }[] = [];
        MSP.send_cli_command("save", (lines, error) => results.push({ lines, error }), { timeoutMs: 5000 });

        // The FC prints the line and resets. A BLE link stays open, so no close ends the command.
        const reply = "\r\n# saving\r\n\r\nRebooting";
        MSP.read(toReadInfo([STX, ...Array.from(reply, (c) => c.codePointAt(0)!)]));

        expect(results).toEqual([{ lines: ["", "# saving", "", "Rebooting"], error: null }]);
        expect(MSP.state).toBe(MSP.decoder_states.IDLE);
        vi.advanceTimersByTime(5000);
        expect(results).toHaveLength(1);
    });

    it("rejects a queued command when the reply ends on the Rebooting line, and does not send it", () => {
        const results: { cmd: string; lines?: string[]; error?: Error | null }[] = [];
        MSP.send_cli_command("save", (lines, error) => results.push({ cmd: "save", lines, error }));
        MSP.send_cli_command("get gyro_lpf1_static_hz", (lines, error) => results.push({ cmd: "get", lines, error }));
        expect(serialSendSpy).toHaveBeenCalledTimes(1);

        MSP.read(toReadInfo([STX, ...Array.from("\r\nRebooting", (c) => c.codePointAt(0)!)]));

        expect(serialSendSpy).toHaveBeenCalledTimes(1);
        expect(MSP.cli_queue).toHaveLength(0);
        expect(results.map((r) => r.cmd).sort()).toEqual(["get", "save"]);
        const rejected = results.find((r) => r.cmd === "get")!;
        expect(rejected.error?.message).toBe("Cancelled: the FC is rebooting");
        expect(rejected.error).not.toHaveProperty("connectionClosed");
        expect(results.find((r) => r.cmd === "save")?.error).toBeNull();
        expect(isCliRebootReply(results.find((r) => r.cmd === "save")!.lines!)).toBe(true);
        expect(isCliRebootReply(["hello", ""])).toBe(false);
    });

    it("tells a reboot into the bootloader or mass storage from a reboot into the firmware", () => {
        for (const command of ["save", "exit", "defaults", " SAVE ", "blackbox"]) {
            expect(cliRebootReturnsToFirmware(command)).toBe(true);
        }
        for (const command of ["bl", "bl rom", " BL flash", "msc", "msc 60"]) {
            expect(cliRebootReturnsToFirmware(command)).toBe(false);
        }
    });

    it("fires the callback with an error when a command times out", () => {
        const results: { cmd?: string; lines?: string[]; error?: Error | null }[] = [];
        MSP.send_cli_command("slow", (lines, error) => results.push({ cmd: "slow", lines, error }), { timeoutMs: 100 });

        vi.advanceTimersByTime(150);

        expect(results).toHaveLength(1);
        expect(results[0].cmd).toBe("slow");
        expect(results[0].error).toBeInstanceOf(Error);
        expect(results[0].error?.message).toMatch(/Timed out after 100ms/);
        expect(MSP.cli_discarding).toBe(true);
    });

    it("drains a late response in full before sending the next command", () => {
        const results: { cmd?: string; lines?: string[]; error?: Error | null }[] = [];
        MSP.send_cli_command("slow", (_lines, error) => results.push({ cmd: "slow", error }), { timeoutMs: 100 });
        MSP.send_cli_command("fast", (lines, error) => results.push({ cmd: "fast", lines, error }));

        expect(serialSendSpy).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(150);
        // "fast" must not have been sent yet — we're still draining.
        expect(serialSendSpy).toHaveBeenCalledTimes(1);
        expect(MSP.cli_discarding).toBe(true);

        // The firmware's late response for "slow" finally arrives.
        MSP.read(toReadInfo(responseBytes("late-slow")));

        // Drain ends on the ETX, "fast" is dispatched, and its reply is clean.
        expect(MSP.cli_discarding).toBe(false);
        expect(serialSendSpy).toHaveBeenCalledTimes(2);

        MSP.read(toReadInfo(responseBytes("fast-response")));
        expect(results[1]).toEqual({ cmd: "fast", lines: ["fast-response", ""], error: null });
    });

    it("gives up on draining after the grace period so the queue can progress", () => {
        const results: { cmd?: string; lines?: string[]; error?: Error | null }[] = [];
        MSP.send_cli_command("slow", (_lines, error) => results.push({ cmd: "slow", error }), { timeoutMs: 100 });
        MSP.send_cli_command("fast", (_lines, error) => results.push({ cmd: "fast", error }));

        vi.advanceTimersByTime(150); // timeout fires
        expect(MSP.cli_discarding).toBe(true);
        expect(serialSendSpy).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(MSP.cli_drain_grace_ms + 10);
        expect(MSP.cli_discarding).toBe(false);
        expect(serialSendSpy).toHaveBeenCalledTimes(2);
    });

    it("drains the queue on disconnect_cleanup and notifies callers", () => {
        const results: { cmd?: string; lines?: string[]; error?: Error | null }[] = [];

        MSP.send_cli_command("a", (_lines, error) => results.push({ cmd: "a", error }));
        MSP.send_cli_command("b", (_lines, error) => results.push({ cmd: "b", error }));
        MSP.send_cli_command("c", (_lines, error) => results.push({ cmd: "c", error }));

        MSP.disconnect_cleanup();

        expect(results).toHaveLength(3);
        for (const r of results) {
            expect(r.error).toBeInstanceOf(Error);
        }
        expect(MSP.cli_queue).toHaveLength(0);
        expect(MSP.cli_in_flight).toBeNull();
        expect(MSP.cli_callback).toBeNull();
        expect(MSP.cli_discarding).toBe(false);
    });

    it("ends a command that was not sent at once, and waits for the reply of a partial write", async () => {
        const results: { cmd: string; error?: Error | null }[] = [];
        serialSendSpy.mockImplementationOnce(async () => ({ bytesSent: 0 }));
        serialSendSpy.mockImplementationOnce(async () => ({ bytesSent: 1 }));

        MSP.send_cli_command("save", (_lines, error) => results.push({ cmd: "save", error }), { timeoutMs: 5000 });
        await vi.advanceTimersByTimeAsync(0);

        expect(results).toHaveLength(1);
        expect(results[0].error?.message).toMatch(/Not sent/);
        expect(results[0].error).toHaveProperty("notSent", true);

        await vi.advanceTimersByTimeAsync(MSP.cli_drain_grace_ms);
        MSP.send_cli_command("get", (_lines, error) => results.push({ cmd: "get", error }), { timeoutMs: 5000 });
        await vi.advanceTimersByTimeAsync(0);

        expect(results).toHaveLength(1);
        expect(MSP.cli_in_flight?.command).toBe("get");
    });
    it("holds a command queued during a drain until the drain ends, then gives it its reply", () => {
        const results: { cmd: string; lines?: string[]; error?: Error | null }[] = [];
        MSP.send_cli_command("slow", (_lines, error) => results.push({ cmd: "slow", error }), { timeoutMs: 100 });
        vi.advanceTimersByTime(150);
        expect(MSP.cli_discarding).toBe(true);

        MSP.send_cli_command("get", (lines, error) => results.push({ cmd: "get", lines, error }));
        expect(serialSendSpy).toHaveBeenCalledTimes(1);

        MSP.read(toReadInfo(responseBytes("late-slow")));
        expect(MSP.cli_discarding).toBe(false);
        expect(serialSendSpy).toHaveBeenCalledTimes(2);

        MSP.read(toReadInfo(responseBytes("get-response")));
        expect(results[1]).toEqual({ cmd: "get", lines: ["get-response", ""], error: null });
        expect(MSP.cli_in_flight).toBeNull();
    });

    it("holds a command that the callback of a failed command queues until the drain ends", () => {
        const results: { cmd: string; lines?: string[]; error?: Error | null }[] = [];
        MSP.send_cli_command(
            "slow",
            (_lines, error) => {
                results.push({ cmd: "slow", error });
                MSP.send_cli_command("retry", (lines, retryError) =>
                    results.push({ cmd: "retry", lines, error: retryError }),
                );
            },
            { timeoutMs: 100 },
        );

        vi.advanceTimersByTime(150);
        expect(MSP.cli_discarding).toBe(true);
        expect(serialSendSpy).toHaveBeenCalledTimes(1);

        MSP.read(toReadInfo(responseBytes("late-slow")));
        expect(serialSendSpy).toHaveBeenCalledTimes(2);

        MSP.read(toReadInfo(responseBytes("retry-response")));
        expect(results[1]).toEqual({ cmd: "retry", lines: ["retry-response", ""], error: null });
    });

    it("starts no drain after a command that was not sent, and sends the next command at once", async () => {
        const results: { cmd: string; error?: Error | null }[] = [];
        serialSendSpy.mockImplementationOnce(async () => ({ bytesSent: 0 }));

        MSP.send_cli_command("save", (_lines, error) => results.push({ cmd: "save", error }), { timeoutMs: 5000 });
        MSP.send_cli_command("get", (_lines, error) => results.push({ cmd: "get", error }), { timeoutMs: 5000 });
        await vi.advanceTimersByTimeAsync(0);

        expect(results).toHaveLength(1);
        expect(results[0].error).toHaveProperty("notSent", true);
        expect(MSP.cli_discarding).toBe(false);
        expect(serialSendSpy).toHaveBeenCalledTimes(2);
        expect(MSP.cli_in_flight?.command).toBe("get");
    });
});
