<template>
    <div class="sidebar-connect">
        <UButton
            v-if="isConnected"
            block
            color="error"
            variant="soft"
            icon="i-lucide-link-2-off"
            size="sm"
            :loading="connecting"
            :title="disconnectLabel"
            @click="onDisconnectClick"
        >
            <span class="sidebar-connect__label">{{ disconnectLabel }}</span>
        </UButton>
        <UFieldGroup v-else size="sm" orientation="horizontal" class="sidebar-connect__group w-full !flex">
            <UButton
                class="sidebar-connect__main"
                block
                color="success"
                variant="soft"
                icon="i-lucide-link-2"
                :loading="connecting"
                :disabled="devicePickerDisabled"
                :title="mainLabel"
                @click="onConnectClick"
            >
                <span class="sidebar-connect__label">{{ mainLabel }}</span>
            </UButton>
            <UDropdownMenu
                v-slot="{ open }"
                :items="menuItems"
                :content="{ align: 'end', side: 'top' }"
                :ui="{ content: 'max-h-96 z-[2100]' }"
            >
                <UButton
                    color="success"
                    variant="soft"
                    :icon="open ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
                    square
                    :disabled="devicePickerDisabled"
                    :aria-label="$t('connect')"
                />
            </UDropdownMenu>
        </UFieldGroup>
        <ConnectOptionsDialog
            v-model="dialogOpen"
            :mode="dialogMode"
            :initial-version="devicePicker.virtualMspVersion"
            :initial-port-override="devicePicker.portOverride"
            @confirm="onDialogConfirm"
        />
    </div>
</template>

<script lang="ts">
import { defineComponent, computed, ref } from "vue";
import type { DropdownMenuItem } from "@nuxt/ui";
import { useConnectionStore } from "../../stores/connection";
import { useConnectionBookmarksStore, type ConnectionBookmark } from "../../stores/connectionBookmarks";
import DeviceHandler from "../../js/device_handler";
import { getPlatformOptions } from "../../js/platform";
import { useDevicesStore, type DeviceEntry, type DeviceType } from "../../stores/devices";
import {
    isNetworkAddress,
    listedAddress,
    parseAddress,
    type AddressSource,
    type DeviceAddress,
} from "../../js/device_address";
import { serial } from "../../js/serial";
import { connectDisconnect, disconnect } from "../../js/connection_session";
import { i18n } from "../../js/localization";
import { isExpertModeEnabled } from "../../js/utils/isExpertModeEnabled";
import { isNetworkOnlyBrowser } from "../../js/utils/checkCompatibility";
import ConnectOptionsDialog from "./ConnectOptionsDialog.vue";

type ConnectMode = "virtual" | "manual";

/** What ConnectOptionsDialog confirms with. */
interface ConnectOptions {
    mode: ConnectMode;
    version: string;
    portOverride: string;
}

function selectAndConnect(address: DeviceAddress) {
    useDevicesStore().select(address);
    connectDisconnect();
}

// A manual target (a serial path, or a tcp://ws:// address such as an ELRS Wi-Fi
// module) connects through the manual selection, which reads portOverride. The text only
// ever becomes a manual address, never a listed device or virtual mode.
function connectManual(text: string, source: AddressSource) {
    const address = parseAddress(text, source);
    if (!address) {
        return;
    }
    useDevicesStore().setPortOverride(address.target);
    selectAndConnect({ type: "manual" });
}

/** Dropdown items connecting to each device of an enumerated list, shown with that kind's icon. */
function portItems(type: DeviceType, devices: DeviceEntry[], icon: string) {
    return devices.map((device) => ({
        label: device.displayName,
        icon,
        onSelect: () => selectAndConnect(listedAddress(type, device.path)),
    }));
}

/** Dropdown items connecting to each saved target's address. */
function bookmarkItems(bookmarks: ConnectionBookmark[]) {
    return bookmarks.map((bookmark) => ({
        label: bookmark.name,
        icon: "i-lucide-bookmark",
        onSelect: () => connectManual(bookmark.url, "bookmark"),
    }));
}

function onDialogConfirm({ mode, version, portOverride }: ConnectOptions) {
    if (mode === "virtual") {
        useDevicesStore().setVirtualApiVersion(version);
        selectAndConnect({ type: "virtual" });
    } else {
        connectManual(portOverride, "manual");
    }
}

function toggleAutoConnect(value: boolean) {
    useDevicesStore().setAutoConnect(value);
}

// Reads only module state, so it lives outside setup.
function buildPermissionItems() {
    const items: DropdownMenuItem[] = [];
    if (getPlatformOptions().serial) {
        items.push({
            label: i18n.getMessage("portsSelectPermission"),
            icon: "i-lucide-plug-zap",
            onSelect: () => DeviceHandler.requestDevicePermission("serial"),
        });
    }
    if (getPlatformOptions().bluetooth) {
        items.push({
            label: i18n.getMessage("portsSelectPermissionBluetooth"),
            icon: "i-lucide-bluetooth",
            onSelect: () => DeviceHandler.requestDevicePermission("bluetooth"),
        });
    }
    return items;
}

export default defineComponent({
    name: "ConnectButton",
    components: { ConnectOptionsDialog },
    setup() {
        const connectionStore = useConnectionStore();
        const bookmarksStore = useConnectionBookmarksStore();
        const devicesStore = useDevicesStore();

        const isConnected = computed(() => connectionStore.connectionValid);
        const connecting = computed(() => Boolean(connectionStore.connectingTo));
        const isVirtualMode = computed(() => connectionStore.virtualMode);
        const connectedTo = computed(() => connectionStore.connectedTo);

        const disconnectLabel = computed(() => {
            if (isVirtualMode.value) {
                return i18n.getMessage("disconnectVirtual");
            }
            // The address as connected, so a later edit of the manual target cannot relabel it.
            const address = connectedTo.value;
            if (address?.type === "bluetooth") {
                return i18n.getMessage("disconnectBluetooth");
            }
            const bridge = address?.type === "tcp" ? devicesStore.findDevice(address) : undefined;
            if (bridge) {
                return i18n.getMessage("disconnectBridge", [bridge.displayName]);
            }
            if (isNetworkAddress(address)) {
                return i18n.getMessage("disconnectManual");
            }
            return i18n.getMessage("disconnect");
        });
        const devicePickerDisabled = computed(() => devicesStore.pickerDisabled);

        const selected = computed(() => devicesStore.selected);
        const serialPorts = computed(() => devicesStore.lists.serial);
        const usbPorts = computed(() => devicesStore.lists.usb);
        const bluetoothPorts = computed(() => devicesStore.lists.bluetooth);
        const tcpPorts = computed(() => devicesStore.lists.tcp);

        const mainLabel = computed(() => {
            if (connecting.value) {
                return i18n.getMessage("connecting");
            }
            const address = selected.value;
            if (address?.type === "virtual") {
                return i18n.getMessage("connectVirtual");
            }
            // A manual selection is never in the device lists, so name it by its bookmark or address.
            if (address?.type === "manual") {
                const url = devicesStore.portOverride;
                return bookmarksStore.find(url)?.name || url || i18n.getMessage("connect");
            }
            return devicesStore.findDevice(address)?.displayName ?? i18n.getMessage("connect");
        });

        const dialogOpen = ref(false);
        const dialogMode = ref<ConnectMode>("virtual");
        const devicePicker = computed(() => ({
            autoConnect: devicesStore.autoConnect,
            virtualMspVersion: devicesStore.virtualApiVersion,
            portOverride: devicesStore.portOverride,
        }));

        function openConnectDialog(mode: ConnectMode) {
            dialogMode.value = mode;
            dialogOpen.value = true;
        }

        function buildVirtualItems() {
            return [
                {
                    label: i18n.getMessage("portsSelectVirtual"),
                    icon: "i-lucide-flask-conical",
                    onSelect: () => openConnectDialog("virtual"),
                },
            ];
        }

        // Saved targets connect in one click; the dialog below them is where they are managed.
        function buildManualItems() {
            return [
                ...bookmarkItems(bookmarksStore.bookmarks.filter((bookmark) => serial.canOpen(bookmark.url))),
                {
                    label: i18n.getMessage("portsSelectManual"),
                    icon: "i-lucide-keyboard",
                    onSelect: () => openConnectDialog("manual"),
                },
            ];
        }

        function buildDeviceItems() {
            const expertMode = isExpertModeEnabled();

            return [
                ...portItems("serial", getPlatformOptions().serial ? serialPorts.value : [], "i-lucide-usb"),
                ...portItems("usb", getPlatformOptions().usb ? usbPorts.value : [], "i-lucide-cpu"),
                ...portItems(
                    "bluetooth",
                    getPlatformOptions().bluetooth ? bluetoothPorts.value : [],
                    "i-lucide-bluetooth",
                ),
                ...portItems("tcp", getPlatformOptions().tcp ? tcpPorts.value : [], "i-lucide-wifi"),
                ...(expertMode && devicesStore.showVirtualMode ? buildVirtualItems() : []),
                ...(devicesStore.manualModeAvailable() ? buildManualItems() : []),
            ];
        }

        const menuItems = computed(() => {
            const devices = buildDeviceItems();
            const items: DropdownMenuItem[] = devices.length ? [...devices, { type: "separator" }] : [];
            items.push(
                ...buildPermissionItems(),
                { type: "separator" },
                {
                    type: "checkbox",
                    label: i18n.getMessage("autoConnect"),
                    checked: devicePicker.value.autoConnect,
                    onUpdateChecked: toggleAutoConnect,
                    onSelect: (e: Event) => e.preventDefault(),
                },
            );
            return items;
        });

        async function onConnectClick() {
            if (devicePickerDisabled.value) {
                return;
            }

            // Guard against a persisted selection the UI no longer offers.
            const stale =
                (selected.value?.type === "virtual" && !isExpertModeEnabled()) ||
                (selected.value?.type === "manual" && !devicesStore.manualModeAvailable());
            if (stale) {
                devicesStore.select(null);
            }

            if (!devicesStore.selected) {
                DeviceHandler.selectActivePort();
                if (devicesStore.selected) {
                    connectDisconnect();
                    return;
                }
                // A serial permission prompt can only fail where there is no Web Serial, so
                // send the user to the network target dialog instead.
                if (isNetworkOnlyBrowser()) {
                    openConnectDialog("manual");
                    return;
                }
                await DeviceHandler.requestDevicePermission("serial");
                if (devicesStore.selected) {
                    connectDisconnect();
                }
                return;
            }

            connectDisconnect();
        }

        return {
            isConnected,
            connecting,
            devicePickerDisabled,
            disconnectLabel,
            mainLabel,
            menuItems,
            dialogOpen,
            dialogMode,
            devicePicker,
            onConnectClick,
            onDisconnectClick: disconnect,
            onDialogConfirm,
        };
    },
});
</script>

<style lang="less">
.sidebar-connect {
    padding: 0.5rem 0;

    .sidebar-connect__group {
        display: flex !important;
        width: 100% !important;
    }

    .sidebar-connect__main {
        flex: 1 1 0 !important;
        min-width: 0;
    }

    .sidebar-connect__label {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    @media (max-width: 1055px) {
        display: flex;
        justify-content: center;

        .sidebar-connect__label {
            display: none;
        }
        .sidebar-connect__group {
            width: auto !important;
        }
    }

    /* Default Nuxt UI `success` soft tint is too pale in light mode — lift the contrast. */
    html:not(.dark) & button.color-success {
        background-color: var(--success-400);
        border: 1px solid var(--success-600);
        color: var(--surface-900);
    }
    html:not(.dark) & button.color-success:hover {
        background-color: var(--success-500);
    }

    /* Disconnect button (error) styling for light mode - ensure it's red */
    html:not(.dark) & button.color-error {
        background-color: var(--error-500);
        border: 1px solid var(--error-600);
        color: var(--surface-50);
    }
    html:not(.dark) & button.color-error:hover {
        background-color: var(--error-600);
    }

    /* Disconnect button (error) styling for dark mode - ensure proper contrast */
    html.dark & button.color-error {
        background-color: var(--error-500);
        border: 1px solid var(--error-600);
        color: var(--surface-50);
    }
    html.dark & button.color-error:hover {
        background-color: var(--error-600);
    }

    .tab_container.reveal & {
        display: block;
    }
    .tab_container.reveal & .sidebar-connect__label {
        display: inline;
    }
    .tab_container.reveal & .sidebar-connect__group {
        width: 100% !important;
    }
}
</style>
