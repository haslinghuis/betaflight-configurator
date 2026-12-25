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
import { markRaw } from "vue";
import "../js/pinia_instance"; // An active Pinia for callers outside components.
import { ConnectionManager } from "../js/connection_manager";
import { ConnectionState } from "../js/connection_state";

// A fresh Pinia makes new instances. markRaw keeps the store from wrapping them.
const useConnectionInstancesStore = defineStore("connectionInstances", () => {
    const manager = markRaw(new ConnectionManager());
    const state = markRaw(new ConnectionState(() => Boolean(manager.operation?.flash)));
    return { manager, state };
});

export function getConnectionManager(): ConnectionManager {
    return useConnectionInstancesStore().manager;
}

export function getConnectionState(): ConnectionState {
    return useConnectionInstancesStore().state;
}
