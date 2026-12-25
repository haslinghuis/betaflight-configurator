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
 * Who owns the link to the flight controller. The interactive session holds the session lease
 * through its reboots. An exclusive operation (a flash, a board probe, an OSD font upload) holds
 * the one operation lease. An operation inside the session takes a child lease of the session.
 * There is no takeover: a lease is refused while a lease that blocks it is held.
 *
 * All link calls go through a lease. A lease that ended can still close the link while no other
 * lease is held (the serial flash ends its lease first), but never the link of a later owner.
 *
 * Leaf module: at run time it imports only vue. The serial facade registers itself as the link.
 */
import { computed, shallowRef, type ComputedRef, type ShallowRef } from "vue";
import type { ConnectableAddress, ResolvedAddress } from "./device_address";
import type { WebSerialPort } from "./protocols/WebSerial";
import type { SerialConnectOptions } from "./serial";

export type LeaseKind = "session" | "operation";

type LinkCallback = (result: boolean) => void;

/** The link that a lease opens and closes: the serial facade. */
export interface LeaseLink {
    connect(address: ConnectableAddress, options?: SerialConnectOptions, callback?: LinkCallback): Promise<boolean>;
    disconnect(callback?: LinkCallback): Promise<boolean>;
    cancelPendingOpen(): void;
    forceClose(): void;
    takeNativePort(address: ConnectableAddress): Promise<WebSerialPort | undefined>;
    /** Sends a "connect" event with false, as a failed open does. */
    refuseConnect(reason: string): void;
}

export interface Lease {
    readonly owner: string;
    readonly kind: LeaseKind;
    /** True for the lease of a firmware flash. The connection state shows FLASHING while it is held. */
    readonly flash: boolean;
    readonly released: boolean;
    /**
     * The address of the open link. Not reactive. Discovery reads it on an operation lease to keep
     * the selection on the device. The DFU flash, which opens no serial link, sets it itself.
     */
    linkAddress: ResolvedAddress | null;
    /** Ends the lease and its child lease. Calling it again does nothing. */
    release(): void;
    /**
     * A refused connect also sends a "connect" event with false, as a failed open does, so an
     * owner that waits for that event does not wait forever.
     */
    connect(address: ConnectableAddress, options?: SerialConnectOptions, callback?: LinkCallback): Promise<boolean>;
    /** Allowed while the lease is held, or while no lease is held. */
    disconnect(callback?: LinkCallback): Promise<boolean>;
    /** The same rule as disconnect(). */
    cancelPendingOpen(): void;
    /**
     * Raw mode for a tool that drives the port itself (esptool-js). Only a held operation lease
     * can take it. The tool must close the port before the lease ends.
     */
    takeNativePort(address: ConnectableAddress): Promise<WebSerialPort | undefined>;
}

export interface OperationOptions {
    /** The session lease of the session that the operation runs inside (a child lease). */
    parent?: Lease;
    /** The lease is the lease of a firmware flash. */
    flash?: boolean;
}

export type LeaseResult<T> = { acquired: true; value: T } | { acquired: false };

const LOG_HEAD = "[CONNECTION_MANAGER]";

let leaseLink: LeaseLink | null = null;

/** The serial facade calls it when it loads. A test can register its own link. */
export function registerLeaseLink(link: LeaseLink | null): void {
    leaseLink = link;
}

function link(): LeaseLink {
    if (!leaseLink) {
        throw new Error("connection_manager: no link is registered (registerLeaseLink)");
    }
    return leaseLink;
}

interface LeaseHost {
    /** True while the lease is the live session lease or the live operation lease. */
    isLive(lease: OwnedLease): boolean;
    /** True while any lease is held. */
    isHeld(): boolean;
}

class OwnedLease implements Lease {
    private _released = false;
    readonly children = new Set<OwnedLease>();
    linkAddress: ResolvedAddress | null = null;

    constructor(
        readonly owner: string,
        readonly kind: LeaseKind,
        private readonly host: LeaseHost,
        private readonly onRelease: (lease: OwnedLease) => void,
        readonly flash = false,
    ) {}

    get released(): boolean {
        return this._released;
    }

    release(): void {
        if (this._released) {
            return;
        }
        this._released = true;
        // child.release() removes the visited entry, which is safe during a Set iteration.
        for (const child of this.children) {
            child.release();
        }
        this.onRelease(this);
    }

    async connect(
        address: ConnectableAddress,
        options?: SerialConnectOptions,
        callback?: LinkCallback,
    ): Promise<boolean> {
        if (!this.host.isLive(this)) {
            link().refuseConnect(`connect refused: the lease of "${this.owner}" is not held`);
            callback?.(false);
            return false;
        }
        const result = await link().connect(address, options, callback);
        if (result) {
            this.linkAddress = address;
        }
        return result;
    }

    async disconnect(callback?: LinkCallback): Promise<boolean> {
        this.linkAddress = null;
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

    get session(): Lease | null {
        return this._session.value;
    }

    get operation(): Lease | null {
        return this._operation.value;
    }

    /** An owner that waits (a flash across the reboot to the bootloader) checks it before it continues. */
    holdsOperation(lease: Lease | null | undefined): boolean {
        return !!lease && this._operation.value === lease;
    }

    /** @returns the lease, or null while any lease is held */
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
     * Without a parent, the session lease also blocks it.
     * @returns null when another operation lease is held, or the parent is not the live session lease
     */
    acquireOperation(owner: string, { parent, flash = false }: OperationOptions = {}): Lease | null {
        if (this._operation.value) {
            return null;
        }
        const session = this._session.value;
        if (parent ? parent !== session : session !== null) {
            return null;
        }
        const lease = new OwnedLease(
            owner,
            "operation",
            this.host,
            (ended) => {
                session?.children.delete(ended);
                if (this._operation.value === ended) {
                    this._operation.value = null;
                }
            },
            flash,
        );
        session?.children.add(lease);
        this._operation.value = lease;
        return lease;
    }

    /** Runs fn under an operation lease and always ends the lease. fn does not run when refused. */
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

    /** Closes the link whoever holds it. Only for a page unload. */
    forceClose(): void {
        link().forceClose();
    }

    /**
     * Ends the child lease when the link of the session ends. The session lease stays for the
     * reconnect of a reboot window.
     */
    endSessionOperation(): void {
        for (const child of this._session.value?.children ?? []) {
            child.release();
        }
    }
}
