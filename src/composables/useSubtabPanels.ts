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

import { shallowRef } from "vue";
import type { injectTabsRootContext } from "reka-ui";

type TabsContext = ReturnType<typeof injectTabsRootContext>;

/**
 * Connects one SubtabNav with its SubtabPanels: pass the result to the `panels` prop of each.
 *
 * The ids are the ones that Reka makes. Reka sets the first on the control, and points the
 * control's aria-controls at the second while that panel is registered.
 */
export function useSubtabPanels() {
    const tabs = shallowRef<TabsContext | null>(null);

    return {
        connect(context: TabsContext) {
            tabs.value = context;
        },
        controlId: (value: string) => (tabs.value ? `${tabs.value.baseId}-trigger-${value}` : undefined),
        panelId: (value: string) => (tabs.value ? `${tabs.value.baseId}-content-${value}` : undefined),
        /** Registers a mounted panel. Returns the function that takes it out again. */
        register(value: string) {
            const context = tabs.value;
            context?.registerContent(value);
            return () => context?.unregisterContent(value);
        },
    };
}

export type SubtabPanels = ReturnType<typeof useSubtabPanels>;
