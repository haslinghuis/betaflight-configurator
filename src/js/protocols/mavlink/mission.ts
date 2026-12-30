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

import type { AnyMavlinkFrame } from "./codec";
import { MAV_MISSION_RESULT, MAV_MISSION_TYPE } from "./definitions";
import type { MissionItem } from "./missionItems";
import { addressedTo, type MavlinkSender, type MavlinkTarget } from "./addressing";

export interface MissionClientOptions {
    /** How long to wait for the vehicle before asking again. */
    timeoutMs?: number;
    attempts?: number;
    /**
     * How long an upload waits for the vehicle's next request once it has asked for an item. The vehicle
     * asks again by itself: Betaflight every 1.5 s, five times, and then ends the upload with an
     * acknowledgement. The default outlasts that, so a frame lost in either direction costs time and not
     * the upload.
     */
    uploadIdleMs?: number;
    /** This ground station's ids. With them, a reply that names another recipient is not taken. */
    self?: MavlinkTarget;
}

export interface MissionDownload {
    /** Null when the vehicle stopped answering part way. */
    items: MissionItem[] | null;
    /** The vehicle's id for this plan (MISSION_COUNT.opaque_id); 0 when it has none. */
    missionId: number;
}

export interface MissionUpload {
    /** MAV_MISSION_RESULT, or null when the vehicle stopped answering. */
    result: number | null;
    /** The id the vehicle gave the new plan (MISSION_ACK.opaque_id); 0 when it has none. */
    missionId: number;
}

type Waiter = (frame: AnyMavlinkFrame) => void;
const MISSION = MAV_MISSION_TYPE.MISSION;

/** The MAVLink mission protocol for the mission (not fence or rally) store, as MISSION_ITEM_INT. */
export class MavlinkMissionClient {
    private readonly timeoutMs: number;
    private readonly attempts: number;
    private readonly uploadIdleMs: number;
    private readonly self: MavlinkTarget | null;
    private readonly waiters = new Set<Waiter>();
    private busy: Promise<unknown> = Promise.resolve();
    /** Ends the transfer in progress as unanswered; run by dispose(). */
    private readonly cancellers = new Set<() => void>();
    private disposed = false;

    constructor(
        private readonly sender: MavlinkSender,
        private readonly target: MavlinkTarget,
        options: MissionClientOptions = {},
    ) {
        this.timeoutMs = options.timeoutMs ?? 1500;
        this.attempts = options.attempts ?? 3;
        this.uploadIdleMs = options.uploadIdleMs ?? 10000;
        this.self = options.self ?? null;
    }

    /**
     * Feed every frame from the link. Frames from other systems are ignored, and so are the vehicle's
     * replies to another ground station on the same link: they would be taken for the answers to ours.
     */
    handleFrame(frame: AnyMavlinkFrame): void {
        if (
            frame.sysid !== this.target.sysid ||
            frame.compid !== this.target.compid ||
            !addressedTo(frame, this.self)
        ) {
            return;
        }
        for (const waiter of this.waiters) {
            waiter(frame);
        }
    }

    /** Ends the transfer in progress and any queued ones as unanswered, and sends nothing more. */
    dispose(): void {
        this.disposed = true;
        for (const cancel of this.cancellers) {
            cancel();
        }
        this.waiters.clear();
    }

    /** Reads the stored mission item by item. */
    download(): Promise<MissionDownload> {
        return this.exclusive({ items: null, missionId: 0 }, async () => {
            const count = await this.request(
                () => this.send("MISSION_REQUEST_LIST", { mission_type: MISSION }),
                (f) =>
                    f.name === "MISSION_COUNT" && f.fields.mission_type === MISSION
                        ? { count: f.fields.count, missionId: f.fields.opaque_id }
                        : undefined,
            );
            if (!count) {
                return { items: null, missionId: 0 };
            }
            // Disposed as the count arrived: an empty mission would otherwise skip the item loop's check.
            if (this.disposed) {
                return { items: null, missionId: count.missionId };
            }
            const items: MissionItem[] = [];
            for (let seq = 0; seq < count.count; seq++) {
                const received = await this.request(
                    () => this.send("MISSION_REQUEST_INT", { seq, mission_type: MISSION }),
                    (f) =>
                        f.name === "MISSION_ITEM_INT" && f.fields.seq === seq && f.fields.mission_type === MISSION
                            ? {
                                  command: f.fields.command,
                                  frame: f.fields.frame,
                                  param1: f.fields.param1,
                                  param2: f.fields.param2,
                                  param3: f.fields.param3,
                                  param4: f.fields.param4,
                                  x: f.fields.x,
                                  y: f.fields.y,
                                  z: f.fields.z,
                              }
                            : undefined,
                );
                if (!received || this.disposed) {
                    return { items: null, missionId: count.missionId };
                }
                items.push(received);
            }
            void this.send("MISSION_ACK", { type: MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED, mission_type: MISSION });
            return { items, missionId: count.missionId };
        });
    }

    /**
     * Replaces the stored mission. The vehicle pulls each item with MISSION_REQUEST_INT and answers with
     * one MISSION_ACK. Betaflight swaps the mission in only once every item has arrived.
     */
    upload(items: readonly MissionItem[]): Promise<MissionUpload> {
        return this.exclusive(
            { result: null, missionId: 0 },
            () =>
                new Promise<MissionUpload>((resolve) => {
                    let attempt = 0;
                    let requested = false;
                    /** How often the last item went out; 0 until it is asked for. */
                    let lastItemSends = 0;
                    /** The item sent last and when, to tell a request that crossed it from a new one. */
                    let sent = { seq: -1, at: 0 };
                    const sendCount = () => {
                        attempt++;
                        void this.send("MISSION_COUNT", { count: items.length, mission_type: MISSION, opaque_id: 0 });
                        exchange.after(onTimeout);
                    };
                    const sendItem = (seq: number) => {
                        sent = { seq, at: performance.now() };
                        void this.send("MISSION_ITEM_INT", {
                            ...items[seq],
                            seq,
                            current: 0,
                            autocontinue: 1,
                            mission_type: MISSION,
                        });
                        // After the last item the acknowledgement is due, and is asked for again below.
                        // After any other, the vehicle asks for the next one, and again when a frame was
                        // lost: that is waited for.
                        exchange.after(onTimeout, seq === items.length - 1 ? this.timeoutMs : this.uploadIdleMs);
                    };
                    const onTimeout = () => {
                        // Before the first request the count may have been lost. After the last item,
                        // silence can mean that the acknowledgement was lost: the vehicle has stored the
                        // mission and waits for nothing, and Betaflight repeats the acknowledgement when
                        // the last item comes again. Then the vehicle is given the time in which it asks
                        // again by itself (the last item may be what was lost), and after that it has gone.
                        if (!requested && attempt < this.attempts) {
                            sendCount();
                        } else if (lastItemSends > 0 && lastItemSends < this.attempts) {
                            lastItemSends++;
                            sendItem(items.length - 1);
                        } else if (lastItemSends === this.attempts) {
                            lastItemSends++;
                            exchange.after(onTimeout, this.uploadIdleMs);
                        } else {
                            exchange.finish({ result: null, missionId: 0 });
                        }
                    };
                    const exchange = this.exchange<MissionUpload>(resolve, { result: null, missionId: 0 }, (frame) => {
                        if (frame.name === "MISSION_REQUEST_INT" && frame.fields.mission_type === MISSION) {
                            const seq = frame.fields.seq;
                            // A request for the item that has just gone out crossed it: the count went
                            // twice and so did the vehicle's first request, or the item was sent again
                            // for a lost acknowledgement. Betaflight ends the upload when an item it
                            // already has comes once more. A vehicle that lost the item asks again only
                            // after its own timeout, which is longer than this.
                            const crossed = seq === sent.seq && performance.now() - sent.at < this.timeoutMs / 2;
                            if (items[seq] && !crossed) {
                                requested = true;
                                lastItemSends = seq === items.length - 1 ? 1 : 0;
                                sendItem(seq);
                            }
                        } else if (frame.name === "MISSION_ACK" && frame.fields.mission_type === MISSION) {
                            // "Accepted" before the last item went out is not about this upload: it is the
                            // late answer to a clear or an upload before it.
                            const early = frame.fields.type === MAV_MISSION_RESULT.MAV_MISSION_ACCEPTED;
                            if (items.length === 0 || lastItemSends > 0 || !early) {
                                exchange.finish({ result: frame.fields.type, missionId: frame.fields.opaque_id });
                            }
                        }
                    });
                    sendCount();
                }),
        );
    }

    /** Clears the stored mission. Resolves with the MAV_MISSION_RESULT, or null with no answer. */
    async clear(): Promise<number | null> {
        return this.exclusive(null, () =>
            this.request(
                () => this.send("MISSION_CLEAR_ALL", { mission_type: MISSION }),
                (f) => (f.name === "MISSION_ACK" && f.fields.mission_type === MISSION ? f.fields.type : undefined),
            ),
        );
    }

    /** Transfers can't interleave: their messages carry no transfer id. */
    private exclusive<T>(cancelled: T, task: () => Promise<T>): Promise<T> {
        // A transfer queued behind one that a dispose() ended doesn't start.
        const guarded = () => (this.disposed ? Promise.resolve(cancelled) : task());
        const run = this.busy.then(guarded, guarded);
        this.busy = run.catch(() => undefined);
        return run;
    }

    private send<
        N extends
            | "MISSION_REQUEST_LIST"
            | "MISSION_REQUEST_INT"
            | "MISSION_COUNT"
            | "MISSION_ITEM_INT"
            | "MISSION_ACK"
            | "MISSION_CLEAR_ALL",
    >(name: N, input: Record<string, number>): Promise<boolean> {
        if (this.disposed) {
            return Promise.resolve(false);
        }
        return this.sender.send(name, {
            ...input,
            target_system: this.target.sysid,
            target_component: this.target.compid,
        } as never);
    }

    /** Sends a request until `match` returns an answer, up to `attempts` times; resolves null without one. */
    private request<T>(
        sendRequest: () => Promise<boolean>,
        match: (frame: AnyMavlinkFrame) => T | undefined,
    ): Promise<T | null> {
        // A request made after dispose(), such as the next step of a transfer it ended, is unanswered.
        if (this.disposed) {
            return Promise.resolve(null);
        }
        return new Promise((resolve) => {
            let attempt = 0;
            const exchange = this.exchange<T | null>(resolve, null, (frame) => {
                const result = match(frame);
                if (result !== undefined) {
                    exchange.finish(result);
                }
            });
            const attemptOnce = () => {
                attempt++;
                void sendRequest();
                exchange.after(() => (attempt < this.attempts ? attemptOnce() : exchange.finish(null)));
            };
            attemptOnce();
        });
    }

    /**
     * One exchange with the vehicle: its frame handler, its timeout, and its end. finish() ends it, as
     * dispose() does with `cancelled`.
     */
    private exchange<R>(resolve: (result: R) => void, cancelled: R, onFrame: Waiter) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (result: R) => {
            clearTimeout(timer);
            this.waiters.delete(onFrame);
            this.cancellers.delete(cancel);
            resolve(result);
        };
        const cancel = () => finish(cancelled);
        this.waiters.add(onFrame);
        this.cancellers.add(cancel);
        return {
            finish,
            /** Runs `then` after the timeout, in place of any timeout set before. */
            after: (then: () => void, delayMs = this.timeoutMs) => {
                clearTimeout(timer);
                timer = setTimeout(then, delayMs);
            },
        };
    }
}
