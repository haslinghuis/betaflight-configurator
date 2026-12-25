import { describe, expect, it } from "vitest";

import { parseConnectDeeplink } from "../../src/js/utils/connectDeeplink";
import { parseAddress } from "../../src/js/device_address";

// The path a deeplink takes: parseConnectDeeplink reads the value, parseAddress applies the rules.
function deeplinkTarget(search: string): string | null {
    return parseAddress(parseConnectDeeplink(search) ?? "", "deeplink")?.target ?? null;
}

describe("a ?connect= deeplink", () => {
    it("accepts a wss:// target", () => {
        expect(deeplinkTarget("?connect=wss://quad.local:5761")).toBe("wss://quad.local:5761");
    });

    it("accepts ws:// and tcp:// targets", () => {
        expect(deeplinkTarget("?connect=ws://127.0.0.1:6761")).toBe("ws://127.0.0.1:6761");
        expect(deeplinkTarget("?connect=tcp://192.168.4.1:5761")).toBe("tcp://192.168.4.1:5761");
    });

    it("trims surrounding whitespace", () => {
        expect(deeplinkTarget(`?connect=${encodeURIComponent("  wss://host:5761  ")}`)).toBe("wss://host:5761");
    });

    it("preserves a path on the target", () => {
        expect(deeplinkTarget("?connect=wss://host:5761/mavlink")).toBe("wss://host:5761/mavlink");
    });

    it("ignores other query parameters", () => {
        expect(deeplinkTarget("?foo=bar&connect=wss://host:5761&baz=1")).toBe("wss://host:5761");
    });

    it("returns null when there is no connect parameter", () => {
        expect(deeplinkTarget("")).toBeNull();
        expect(deeplinkTarget("?other=1")).toBeNull();
    });

    it("rejects a serial device path — it names hardware on one machine only", () => {
        expect(deeplinkTarget(`?connect=${encodeURIComponent("/dev/ttyUSB0")}`)).toBeNull();
        expect(deeplinkTarget("?connect=COM3")).toBeNull();
    });

    it("rejects a bare host with no scheme", () => {
        expect(deeplinkTarget("?connect=192.168.4.1:5761")).toBeNull();
    });

    it("rejects disallowed schemes", () => {
        expect(deeplinkTarget(`?connect=${encodeURIComponent("http://host:5761")}`)).toBeNull();
        expect(deeplinkTarget(`?connect=${encodeURIComponent("javascript:alert(1)")}`)).toBeNull();
        expect(deeplinkTarget(`?connect=${encodeURIComponent("file:///etc/passwd")}`)).toBeNull();
    });

    it("rejects a scheme with no host", () => {
        expect(deeplinkTarget(`?connect=${encodeURIComponent("wss://")}`)).toBeNull();
    });

    it("rejects a target carrying a fragment — the parser drops it before connectFromDeeplink forwards the target", () => {
        expect(deeplinkTarget(`?connect=${encodeURIComponent("wss://host:5761#frag")}`)).toBeNull();
        expect(deeplinkTarget(`?connect=${encodeURIComponent("wss://host:5761/mavlink#frag")}`)).toBeNull();
    });

    it("rejects an over-long value", () => {
        const target = `wss://${"a".repeat(600)}.local:5761`;
        expect(deeplinkTarget(`?connect=${encodeURIComponent(target)}`)).toBeNull();
    });
});

describe("parseConnectDeeplink", () => {
    it("reads the trimmed value, or null when there is none", () => {
        expect(parseConnectDeeplink(`?connect=${encodeURIComponent("  COM3  ")}`)).toBe("COM3");
        expect(parseConnectDeeplink("?connect=")).toBeNull();
        expect(parseConnectDeeplink("?other=1")).toBeNull();
    });
});
