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
 * connection_manager.ts: who owns the link to the flight controller (#5889 task 9).
 *
 * An owner holds a lease. There are two kinds:
 * - The session lease. The interactive MSP session holds it from its connect until it ends. A
 *   reboot and its reconnect run under the lease that the session already holds. It does not
 *   make the manager busy.
 * - An operation lease. An exclusive operation holds it: a flash, a board probe, an OSD font
 *   upload. It makes the manager busy. Only one operation lease exists at a time. An operation
 *   inside the session (the OSD upload) takes a child lease of the session lease. A child lease
 *   ends when the session lease ends, and when the session UI ends (endSessionOperation(), at a
 *   disconnect or a link drop). The session lease itself stays held through a reboot window.
 *
 * There is no takeover: a lease is refused while a lease that blocks it is held.
 * - A session lease is refused while any lease is held.
 * - An operation lease is refused while another operation lease is held. Without a parent, it
 *   is also refused while the session lease is held.
 *
 * The link calls go through a lease: lease.connect(), lease.disconnect(), lease.cancelPendingOpen()
 * and lease.takeNativePort(). No other module calls them on the serial facade.
 * - A lease opens the link, or takes the native port, only while it is held.
 * - A lease closes the link while it is held, and also after it ended while no other lease is
 *   held: the session ends its lease before its teardown closes the link. A lease that ended
 *   cannot close the link of a later owner.
 * - A refused connect returns false and sends a "connect" event with false, as a failed open
 *   does, so an owner that waits for that event does not wait forever.
 * - forceClose() on the manager closes the link at a page unload, whoever holds it.
 *
 * This is a leaf module: at run time it imports only vue, so any module can use it without an
 * import cycle and without an active Pinia. The serial facade registers itself as the link
 * (registerLeaseLink()); this module does not import it.
 */
import { computed, shallowRef, type ComputedRef, type ShallowRef } from "vue";
import type { ConnectableAddress } from "./device_address";
import type { WebSerialPort } from "./protocols/WebSerial";
import type { SerialConnectOptions } from "./serial";

export type LeaseKind = "session" | "operation";

type LinkCallback = (result: boolean | void) => void;

/** The link that a lease opens and closes: the serial facade. */
export interface LeaseLink {
    connect(
        address: ConnectableAddress,
        options?: SerialConnectOptions,
        callback?: LinkCallback,
    ): Promise<boolean | void>;
    disconnect(callback?: LinkCallback): Promise<boolean | void>;
    cancelPendingOpen(): void;
    forceClose(): void;
    takeNativePort(address: ConnectableAddress): Promise<WebSerialPort | undefined>;
    /** Sends a "connect" event with false, as a failed open does. */
    refuseConnect(reason: string): void;
}

export interface Lease {
    /** Who holds the lease. For logs and tests. */
    readonly owner: string;
    readonly kind: LeaseKind;
    /** True after release(). A released lease cannot be used again. */
    readonly released: boolean;
    /** Ends the lease, and the child lease that it has. Calling it again does nothing. */
    release(): void;
    /**
     * Opens the link, as serial.connect() does. The lease must be held.
     * @returns the result of the open; false when the lease is not held
     */
    connect(
        address: ConnectableAddress,
        options?: SerialConnectOptions,
        callback?: LinkCallback,
    ): Promise<boolean | void>;
    /**
     * Closes the link, as serial.disconnect() does. The lease must be held, or no lease is held.
     * @returns the result of the close; false when it is refused
     */
    disconnect(callback?: LinkCallback): Promise<boolean | void>;
    /** Gives up a pending open, as serial.cancelPendingOpen() does. The same rule as disconnect(). */
    cancelPendingOpen(): void;
    /**
     * Raw mode: closes the link and hands the native port to a tool that drives it itself
     * (esptool-js). Only a held operation lease can take it. The tool must close the port before
     * the lease ends.
     * @returns the native port, or undefined when the address has none or the lease cannot take it
     */
    takeNativePort(address: ConnectableAddress): Promise<WebSerialPort | undefined>;
}

export interface OperationOptions {
    /** The session lease of the session that the operation runs inside (a child lease). */
    parent?: Lease;
}

/** The result of withLease(): the value of the function, or no lease. */
export type LeaseResult<T> = { acquired: true; value: T } | { acquired: false };

const LOG_HEAD = "[CONNECTION_MANAGER]";

let leaseLink: LeaseLink | null = null;

/**
 * Sets the link that leases open and close. The serial facade calls it when it loads. A test that
 * replaces the facade registers its own link.
 */
export function registerLeaseLink(link: LeaseLink | null): void {
    leaseLink = link;
}

function link(): LeaseLink {
    if (!leaseLink) {
        throw new Error("connection_manager: no link is registered (registerLeaseLink)");
    }
    return leaseLink;
}

/** What a lease asks its manager. */
interface LeaseHost {
    /** True while the lease is the live session lease or the live operation lease. */
    isLive(lease: OwnedLease): boolean;
    /** True while any lease is held. */
    isHeld(): boolean;
}

class OwnedLease implements Lease {
    private _released = false;
    readonly children = new Set<OwnedLease>();

    constructor(
        readonly owner: string,
        readonly kind: LeaseKind,
        private readonly host: LeaseHost,
        private readonly onRelease: (lease: OwnedLease) => void,
    ) {}

    get released(): boolean {
        return this._released;
    }

    release(): void {
        if (this._released) {
            return;
        }
        this._released = true;
        // child.release() removes the child from this set. Removing the visited entry during a
        // Set iteration is safe, and nothing adds a child during a release.
        for (const child of this.children) {
            child.release();
        }
        this.onRelease(this);
    }

    async connect(
        address: ConnectableAddress,
        options?: SerialConnectOptions,
        callback?: LinkCallback,
    ): Promise<boolean | void> {
        if (!this.host.isLive(this)) {
            link().refuseConnect(`connect refused: the lease of "${this.owner}" is not held`);
            callback?.(false);
            return false;
        }
        return link().connect(address, options, callback);
    }

    async disconnect(callback?: LinkCallback): Promise<boolean | void> {
        if (!this.mayClose()) {
            console.warn(
                `${LOG_HEAD} disconnect refused: the lease of "${this.owner}" ended and another lease is held`,
            );
            callback?.(false);
            return false;
        }
        return link().disconnect(callback);
    }

    cancelPendingOpen(): void {
        if (!this.mayClose()) {
            console.warn(`${LOG_HEAD} cancel refused: the lease of "${this.owner}" ended and another lease is held`);
            return;
        }
        link().cancelPendingOpen();
    }

    async takeNativePort(address: ConnectableAddress): Promise<WebSerialPort | undefined> {
        if (this.kind !== "operation" || !this.host.isLive(this)) {
            console.warn(`${LOG_HEAD} native port refused: "${this.owner}" holds no operation lease`);
            return undefined;
        }
        return link().takeNativePort(address);
    }

    /** A held lease closes the link. A lease that ended closes it only while no lease is held. */
    private mayClose(): boolean {
        return this.host.isLive(this) || !this.host.isHeld();
    }
}

export class ConnectionManager {
    private readonly host: LeaseHost = {
        isLive: (lease) => this._session.value === lease || this._operation.value === lease,
        isHeld: () => this.held.value,
    };
    private readonly _session: ShallowRef<OwnedLease | null> = shallowRef(null);
    private readonly _operation: ShallowRef<OwnedLease | null> = shallowRef(null);

    /** True while an operation lease (a child lease too) is held. Reactive. */
    readonly busy: ComputedRef<boolean> = computed(() => this._operation.value !== null);

    /** True while any lease is held. An automatic connect or probe must not start then. Reactive. */
    readonly held: ComputedRef<boolean> = computed(
        () => this._session.value !== null || this._operation.value !== null,
    );

    /** The session lease, or null when no session is held. */
    get session(): Lease | null {
        return this._session.value;
    }

    /** The operation lease, or null when no operation is running. */
    get operation(): Lease | null {
        return this._operation.value;
    }

    /**
     * Whether a lease is the live operation lease. An owner that keeps its lease across a wait (a
     * flash across the reboot to the bootloader) checks it before it continues. Reactive.
     * @param lease - the lease of the owner, or nothing
     */
    holdsOperation(lease: Lease | null | undefined): boolean {
        return !!lease && this._operation.value === lease;
    }

    /**
     * Takes the session lease.
     * @param owner - who takes it
     * @returns the lease, or null while any lease is held
     */
    acquireSession(owner: string): Lease | null {
        if (this.held.value) {
            return null;
        }
        const lease = new OwnedLease(owner, "session", this.host, (ended) => {
            if (this._session.value === ended) {
                this._session.value = null;
            }
        });
        this._session.value = lease;
        return lease;
    }

    /**
     * Takes an operation lease.
     * @param owner - who takes it
     * @param options - parent: the live session lease, for an operation inside the session
     * @returns the lease, or null when a lease that blocks it is held, or the parent is not the
     *   live session lease
     */
    acquireOperation(owner: string, { parent }: OperationOptions = {}): Lease | null {
        if (this._operation.value) {
            return null;
        }
        const session = this._session.value;
        if (parent ? parent !== session : session !== null) {
            return null;
        }
        const lease = new OwnedLease(owner, "operation", this.host, (ended) => {
            session?.children.delete(ended);
            if (this._operation.value === ended) {
                this._operation.value = null;
            }
        });
        session?.children.add(lease);
        this._operation.value = lease;
        return lease;
    }

    /**
     * Runs a function under an operation lease, and ends the lease when the function ends, also
     * when it throws.
     * @param owner - who takes the lease
     * @param fn - the operation
     * @param options - as for acquireOperation()
     * @returns the value of fn, or acquired false when the lease was refused (fn did not run)
     */
    async withLease<T>(
        owner: string,
        fn: (lease: Lease) => T | Promise<T>,
        options: OperationOptions = {},
    ): Promise<LeaseResult<T>> {
        const lease = this.acquireOperation(owner, options);
        if (!lease) {
            return { acquired: false };
        }
        try {
            return { acquired: true, value: await fn(lease) };
        } finally {
            lease.release();
        }
    }

    /**
     * Closes the link at once, whoever holds it. Only for a page unload: the app ends, so no owner
     * continues. Every other close goes through a lease.
     */
    forceClose(): void {
        link().forceClose();
    }

    /** Ends the session lease and its child lease. The connection state calls it when the session ends. */
    endSession(): void {
        this._session.value?.release();
    }

    /**
     * Ends the child lease of the session lease, and keeps the session lease. The session calls it
     * when its link and its UI end (a disconnect, or a link drop): an operation inside the session
     * (the OSD font upload) cannot continue without the link. The session lease stays held through
     * a reboot window, so the reconnect runs under it.
     */
    endSessionOperation(): void {
        // child.release() removes the child from this set. Removing the visited entry during a Set
        // iteration is safe.
        for (const child of this._session.value?.children ?? []) {
            child.release();
        }
    }
}

let instance: ConnectionManager | null = null;

/** The connection manager of the app, made on the first call. */
export function getConnectionManager(): ConnectionManager {
    instance ??= new ConnectionManager();
    return instance;
}

/**
 * Test helper: end the held leases and drop the manager, so that each test starts with no lease.
 * A module that keeps a lease from an earlier test then sees it as released.
 */
export function __resetConnectionManagerForTests(): void {
    instance?.endSession();
    instance?.operation?.release();
    instance = null;
}
