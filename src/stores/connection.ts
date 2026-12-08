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

import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { getConnectionManager } from "../js/connection_manager";
import type { ResolvedAddress } from "../js/device_address";

/**
 * A connection target: the address being connected to / currently connected, or `null` when
 * there is none. Taken when the attempt starts (device_address.resolveAddress), so a manual
 * target or virtual version edited later does not change it. Compare with `sameAddress`.
 */
export type ConnectionTarget = ResolvedAddress | null;

function clearMspQueue(): Promise<void> {
    // Dynamic import keeps the store free of a static msp import (msp.ts reaches
    // this store through its own imports — a static import would cycle).
    // Returned so callers can await the drain before starting the next handshake.
    return import("../js/msp").then(({ default: MSP }) => MSP.callbacks_cleanup());
}

export const useConnectionStore = defineStore("connection", () => {
    // The store owns the connection-target state (was GUI.connecting_to /
    // GUI.connected_to). connectLock reads the connection manager: true while an operation lease
    // is held; clearMspQueue reaches msp via dynamic import to stay cycle-free.
    const connectingTo = ref<ConnectionTarget>(null);
    const connectedTo = ref<ConnectionTarget>(null);

    // True while the firmware flasher is writing; it blocks connecting and tab switches.
    const flashingInProgress = ref(false);

    // The MSP_SET_REBOOT mode the STM32 serial flasher sends. Non-zero while a reboot into the
    // bootloader is pending (1 = ROM bootloader, 4 = flash bootloader); 0 reboots to firmware.
    const bootloaderRebootMode = ref(0);

    // The setter is transitional (#5889 task 9): the flasher and the OSD tab still write the lock.
    // Steps 2 and 3 move them to their own leases, and then connectLock is read-only.
    const connectLock = computed<boolean>({
        get: () => getConnectionManager().busy.value,
        set: (val) => getConnectionManager().setLegacyLock(Boolean(val)),
    });

    // True once the MSP handshake has finished, the CLI-only fallback has opened, or the
    // virtual flight controller is connected.
    const connectionValid = ref(false);

    // Connected to the virtual flight controller instead of a device.
    const virtualMode = ref(false);
    // The MSP API version the virtual flight controller reports, picked in the device picker.
    const virtualApiVersion = ref("0.0.1");

    // The CLI tab has put the flight controller in CLI mode, and the CLI has answered.
    const cliActive = ref(false);
    const cliValid = ref(false);

    // MSP CRC errors this session. msp.ts counts through MSP.packet_error, which delegates
    // here so the status bar re-renders on every bad packet.
    const packetErrors = ref(0);

    // Live data refresh control
    const liveDataPaused = ref(false);

    function pauseLiveData(): void {
        liveDataPaused.value = true;
    }

    function resumeLiveData(): void {
        liveDataPaused.value = false;
    }

    return {
        connectingTo,
        connectedTo,
        connectLock,
        flashingInProgress,
        bootloaderRebootMode,
        connectionValid,
        virtualMode,
        virtualApiVersion,
        cliActive,
        cliValid,
        clearMspQueue,
        packetErrors,
        liveDataPaused,
        pauseLiveData,
        resumeLiveData,
    };
});
