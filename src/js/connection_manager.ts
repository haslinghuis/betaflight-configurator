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
 *   ends when the session lease ends.
 *
 * There is no takeover: a lease is refused while a lease that blocks it is held.
 * - A session lease is refused while any lease is held.
 * - An operation lease is refused while another operation lease is held. Without a parent, it
 *   is also refused while the session lease is held.
 *
 * This is a leaf module: it imports only vue, so any module can use it without an import
 * cycle and without an active Pinia.
 */
import { computed, shallowRef, type ComputedRef, type ShallowRef } from "vue";

export type LeaseKind = "session" | "operation";

export interface Lease {
    /** Who holds the lease. For logs and tests. */
    readonly owner: string;
    readonly kind: LeaseKind;
    /** True after release(). A released lease cannot be used again. */
    readonly released: boolean;
    /** Ends the lease, and the child lease that it has. Calling it again does nothing. */
    release(): void;
}

export interface OperationOptions {
    /** The session lease of the session that the operation runs inside (a child lease). */
    parent?: Lease;
}

/** The result of withLease(): the value of the function, or no lease. */
export type LeaseResult<T> = { acquired: true; value: T } | { acquired: false };

class OwnedLease implements Lease {
    private _released = false;
    readonly children = new Set<OwnedLease>();

    constructor(
        readonly owner: string,
        readonly kind: LeaseKind,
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
}

/**
 * The owner of the transitional lock. Until the OSD tab takes its own lease (#5889 task 9,
 * step 3), a write of connectionStore.connectLock takes or ends this lease. The flash holds its
 * own operation lease.
 */
const LEGACY_LOCK_OWNER = "connectLock";

export class ConnectionManager {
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
        const lease = new OwnedLease(owner, "session", (ended) => {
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
        const lease = new OwnedLease(owner, "operation", (ended) => {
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

    /** Ends the session lease and its child lease. The connection state calls it when the session ends. */
    endSession(): void {
        this._session.value?.release();
    }

    /**
     * Transitional (#5889 task 9, until step 3, the OSD tab): the setter of connectionStore.connectLock.
     * True takes an operation lease, a child lease of the session when one is held. False ends that
     * lease only, never the lease of another owner.
     * @param locked - the value written to connectLock
     */
    setLegacyLock(locked: boolean): void {
        const current = this._operation.value;
        if (!locked) {
            if (current?.owner === LEGACY_LOCK_OWNER) {
                current.release();
            }
            return;
        }
        if (current) {
            if (current.owner !== LEGACY_LOCK_OWNER) {
                console.warn(`[CONNECTION] connectLock set while "${current.owner}" holds the operation lease`);
            }
            return;
        }
        this.acquireOperation(LEGACY_LOCK_OWNER, { parent: this._session.value ?? undefined });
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
