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

/**
 * The lifecycle phase and the operational flags of the session (linkOpen, intentionalDisconnect,
 * the origin of the attempt). FLASHING is not stored: the isFlashing callback of the constructor
 * supplies it. The UI reads connectionValid of the connection store, not this. Leaf module: at
 * run time it imports only `vue`, so the serial layer can import it without a cycle.
 * getConnectionState() is in src/stores/connectionInstances.ts.
 *
 * There is no transition table and no reconnect token. The reboot cycle connects to the device
 * that the reboot window records (RebootTarget), not to the selection. A device that comes back
 * with a new id is found by its USB ids. selectActivePort() reads isReconnecting and does not
 * change the selection to the expert-mode virtual or manual device during a reboot.
 */
import { ref } from "vue";
import type { DeviceDescriptor } from "./discovery";
import type { ResolvedAddress } from "./device_address";

/** Lifecycle phases (read-model values). */
export const State = Object.freeze({
    IDLE: "IDLE",
    CONNECTING: "CONNECTING",
    HANDSHAKING: "HANDSHAKING",
    CONNECTED: "CONNECTED",
    CLI: "CLI", // ready, reduced-capability (CLI-only) session
    REBOOTING: "REBOOTING",
    RECONNECTING: "RECONNECTING",
    FLASHING: "FLASHING",
    FAILED: "FAILED",
} as const);

export type Phase = (typeof State)[keyof typeof State];

/**
 * The device that a reboot waits for, recorded when the reboot starts. The selection can change,
 * and the device can leave the list, before the reboot rules run.
 */
export interface RebootTarget {
    address: ResolvedAddress | null;
    /** Finds a device that comes back on a new path. Null for a manual, network or virtual link. */
    device: DeviceDescriptor | null;
}

/** The open reboot reconnect window; see ConnectionState.requestReboot. */
interface RebootWindow {
    /** performance.now() time: a change of the system clock does not move the window. */
    startedAt: number;
    durationMs: number;
    target: RebootTarget | null;
}

/**
 * Phases during which a connect/reconnect attempt is in flight. selectActivePort()
 * suppresses the expert-mode virtual/manual fallback throughout this whole window —
 * CONNECTING/HANDSHAKING are included because a reboot reconnect passes through them
 * on each retry, and dropping the guard there would let a transient device-list
 * refresh hijack the selection mid-handshake.
 */
const RECONNECTING_STATES: ReadonlySet<Phase> = Object.freeze(
    new Set<Phase>([State.CONNECTING, State.HANDSHAKING, State.REBOOTING, State.RECONNECTING]),
);

/**
 * Phases a reboot genuinely owns: the link drop during these is expected and their
 * own conclude settles them, so notifyClosed() must leave them alone. A close during
 * any other in-flight phase (CONNECTING/HANDSHAKING) is an unexpected drop and settles
 * to IDLE.
 */
const REBOOT_OWNED_STATES: ReadonlySet<Phase> = Object.freeze(new Set<Phase>([State.REBOOTING, State.RECONNECTING]));

/** The reboot owns this phase. */
function rebootOwns(phase: Phase): boolean {
    return REBOOT_OWNED_STATES.has(phase);
}

export class ConnectionState {
    /** @param isFlashing - true while a firmware flash owns the link; the state then shows FLASHING */
    constructor(private readonly isFlashing: () => boolean = () => false) {}

    private readonly _state = ref<Phase>(State.IDLE);
    // The next close is user-initiated (so the disconnect handler doesn't run
    // the unexpected-disconnect teardown on top of the intentional one).
    private readonly _intentionalDisconnect = ref(false);
    // A transport link is currently open.
    private readonly _linkOpen = ref(false);
    // The reboot reconnect window: { startedAt, durationMs, target } while a reboot is in
    // progress, null otherwise. Single source of truth for how long the reconnect
    // may take — the retry loop and the reboot dialog read the same snapshot, taken
    // once per reboot.
    private readonly _rebootWindow = ref<RebootWindow | null>(null);
    // The attempt in flight was started by the app, not the user.
    private readonly _automaticAttempt = ref(false);

    /** The decisions in this class read the stored phase, not this getter. */
    get state(): Phase {
        return this.isFlashing() ? State.FLASHING : this._state.value;
    }

    /** A connect/reconnect attempt is in flight — keep the current port selected, no fallback. */
    get isReconnecting(): boolean {
        return RECONNECTING_STATES.has(this._state.value);
    }

    /**
     * A connect attempt begins. A reboot reconnect keeps its own phase.
     * @param automatic - the app started this attempt, not the user
     */
    attemptStarted(automatic = false): void {
        this._automaticAttempt.value = automatic;
        if (!rebootOwns(this._state.value)) {
            this.setPhase(State.CONNECTING);
        }
    }

    /**
     * Should a failed attempt reach the user? Yes if they asked for it, or if the link had
     * opened — a handshake rejected after the open is terminal. An app-initiated attempt
     * that never opened is retried by the next device event, so it stays quiet.
     */
    get failureIsUserFacing(): boolean {
        return !this._automaticAttempt.value || this._linkOpen.value;
    }

    /** Set the lifecycle phase. */
    setPhase(phase: Phase): void {
        this._state.value = phase;
    }

    // ---- Reboot / reconnect window ----------------------------------------

    /**
     * Begin a reboot: (re)open the reconnect window for `windowMs`. The phase change is
     * a no-op if a reboot/reconnect is already in flight, but the window is always
     * refreshed — a second save inside the window restarts the clock, matching the
     * retry loop's own restart.
     * @param windowMs - how long the reconnect may take
     * @param target - which device is coming back. Held opaquely: this module knows the window,
     *   not devices.
     */
    requestReboot(windowMs = 10000, target: RebootTarget | null = null): void {
        this._rebootWindow.value = { startedAt: performance.now(), durationMs: windowMs, target };
        if (this.isReconnecting) {
            return;
        }
        this.setPhase(State.REBOOTING);
    }

    /** A reboot reconnect window is open (from requestReboot until concludeReboot). */
    get isRebootWindowOpen(): boolean {
        return this._rebootWindow.value !== null;
    }

    /** Duration of the open reboot window (0 if none) — snapshotted at requestReboot. */
    get rebootWindowMs(): number {
        return this._rebootWindow.value?.durationMs ?? 0;
    }

    /** The device the open window is waiting for (null if none, or if it was not identified). */
    get rebootTarget(): RebootTarget | null {
        return this._rebootWindow.value?.target ?? null;
    }

    /** Start time of the open reboot window, in performance.now() time (0 if none). */
    get rebootWindowStartedAt(): number {
        return this._rebootWindow.value?.startedAt ?? 0;
    }

    /** The open reboot window has run past its duration. False when no window is open. */
    get rebootWindowExpired(): boolean {
        const window = this._rebootWindow.value;
        return window !== null && performance.now() - window.startedAt > window.durationMs;
    }

    /** Enter the reconnect-wait phase (from a reboot, or a CLI save-and-reconnect). */
    reconnectStarted(): void {
        this.setPhase(State.RECONNECTING);
    }

    /** Settle a reboot/reconnect window: reconnected -> CONNECTED, else -> IDLE. */
    concludeReboot(reconnected: boolean): void {
        this._rebootWindow.value = null;
        this.setPhase(reconnected ? State.CONNECTED : State.IDLE);
    }

    /**
     * Settle on a link close, from the single teardown convergence point (onClosed).
     * A reboot's link drop is expected and still owns the lifecycle, so REBOOTING/
     * RECONNECTING are left untouched (their conclude settles them). Any other in-flight
     * phase — including an unexpected drop mid-CONNECTING/HANDSHAKING — settles to IDLE.
     */
    notifyClosed(): void {
        if (this._state.value === State.IDLE || rebootOwns(this._state.value)) {
            return;
        }
        this.setPhase(State.IDLE);
    }

    // ---- Operational flags -------------------------------------------------

    markIntentionalDisconnect(): void {
        this._intentionalDisconnect.value = true;
    }

    clearIntentionalDisconnect(): void {
        this._intentionalDisconnect.value = false;
    }

    /** Non-destructive peek: is the next close expected to be intentional? */
    get intentionalDisconnect(): boolean {
        return this._intentionalDisconnect.value;
    }

    /** Read-and-reset: was the close that just happened intentional? */
    consumeIntentionalDisconnect(): boolean {
        const wasIntentional = this._intentionalDisconnect.value;
        this._intentionalDisconnect.value = false;
        return wasIntentional;
    }

    get linkOpen(): boolean {
        return this._linkOpen.value;
    }

    setLinkOpen(open: boolean): void {
        this._linkOpen.value = Boolean(open);
    }

    /** Hard shutdown for page unload (pagehide): collapse to IDLE, ungated. */
    shutdown(): void {
        this._linkOpen.value = false;
        this._rebootWindow.value = null;
        this.setPhase(State.IDLE);
    }
}
