<!--
This file is part of Betaflight.

Betaflight is free software. You can redistribute this software
and/or modify this software under the terms of the GNU General
Public License as published by the Free Software Foundation,
either version 3 of the License, or (at your option) any later
version.

Betaflight is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.

See the GNU General Public License for more details.

You should have received a copy of the GNU General Public
License along with this software.

If not, see <http://www.gnu.org/licenses/>.
-->
<template>
    <UiBox type="neutral" :title="$t('mavlinkTelemetryTitle')">
        <MavlinkWarningNote v-if="mavlink.noVehicleNote" data-testid="mavlink-telemetry-no-vehicle">
            {{ $t(mavlink.noVehicleNote) }}
        </MavlinkWarningNote>
        <template v-else>
            <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                <dt>{{ $t("mavlinkAttitude") }}</dt>
                <dd data-testid="mavlink-attitude">
                    <template v-if="telemetry.attitude">
                        {{ deg(telemetry.attitude.roll) }} / {{ deg(telemetry.attitude.pitch) }} /
                        {{ deg(telemetry.attitude.yaw) }}
                    </template>
                    <template v-else>{{ $t("mavlinkNoData") }}</template>
                </dd>
                <dt>{{ $t("mavlinkBattery") }}</dt>
                <dd data-testid="mavlink-battery">
                    {{ battery }}
                </dd>
                <dt>{{ $t("mavlinkGps") }}</dt>
                <dd>
                    <template v-if="telemetry.gps">
                        {{
                            $t("mavlinkGpsFix", {
                                fix: fixName,
                                sats: telemetry.gps.satellites ?? $t("mavlinkNoData"),
                            })
                        }}
                        <span v-if="telemetry.hasFix" class="text-muted">
                            · {{ telemetry.gps.lat.toFixed(COORDINATE_DECIMALS) }}°,
                            {{ telemetry.gps.lon.toFixed(COORDINATE_DECIMALS) }}°
                        </span>
                    </template>
                    <template v-else>{{ $t("mavlinkNoData") }}</template>
                </dd>
                <dt>{{ $t("mavlinkHud") }}</dt>
                <dd>
                    <template v-if="telemetry.hud">
                        {{
                            $t("mavlinkHudValues", {
                                alt: telemetry.hud.alt.toFixed(1),
                                speed: telemetry.hud.groundspeed.toFixed(1),
                                heading: telemetry.hud.heading,
                                throttle: telemetry.hud.throttle,
                            })
                        }}
                    </template>
                    <template v-else>{{ $t("mavlinkNoData") }}</template>
                </dd>
            </dl>

            <UiBox type="neutral" :title="$t('mavlinkRatesTitle')" :help="$t('mavlinkRatesHelp')" collapsible>
                <p v-if="rates.length === 0" class="text-sm text-muted">{{ $t("mavlinkRatesNone") }}</p>
                <table v-else class="text-sm w-full">
                    <thead>
                        <tr class="text-muted">
                            <th scope="col" class="font-normal text-start pe-4">{{ $t("mavlinkRatesMessage") }}</th>
                            <th scope="col" class="font-normal text-end">{{ $t("mavlinkRatesRate") }}</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="[name, rate] in rates" :key="name">
                            <td class="font-mono pe-4">{{ name }}</td>
                            <td class="text-end">{{ $t("mavlinkRateHz", { rate: rate.toFixed(1) }) }}</td>
                        </tr>
                    </tbody>
                </table>
            </UiBox>

            <UiBox type="neutral" :title="$t('mavlinkStatusTextTitle')" collapsible>
                <p v-if="telemetry.statusTexts.length === 0" class="text-sm text-muted">
                    {{ $t("mavlinkStatusTextNone") }}
                </p>
                <!-- Always there: the first message is then told as well, as a change in the list. -->
                <ul class="text-sm font-mono" aria-live="polite">
                    <li v-for="entry in telemetry.statusTexts" :key="entry.at + entry.text">
                        <span class="text-muted">{{ severityName(entry.severity) }}</span> {{ entry.text }}
                    </li>
                </ul>
            </UiBox>
        </template>
    </UiBox>
</template>

<script setup lang="ts">
import MavlinkWarningNote from "./MavlinkWarningNote.vue";
import { computed } from "vue";
import { useTranslation } from "i18next-vue";
import UiBox from "@/components/elements/UiBox.vue";
import { GPS_FIX_TYPE, MAV_SEVERITY } from "@/js/protocols/mavlink/definitions";
import { useMavlinkEnumLabel } from "@/composables/useMavlinkEnumLabel";
import { useMavlinkStore } from "@/stores/mavlink";
import { useMavlinkTelemetryStore } from "@/stores/mavlinkTelemetry";
import { COORDINATE_DECIMALS } from "@/js/flight_plan_limits";

const { t } = useTranslation();
const mavlink = useMavlinkStore();
const telemetry = useMavlinkTelemetryStore();

const deg = (value: number) => `${value.toFixed(1)}°`;
const enumLabel = useMavlinkEnumLabel();
const severityName = (severity: number) => enumLabel("mavlinkSeverity", MAV_SEVERITY, severity);
const fixName = computed(() =>
    enumLabel("mavlinkGpsFixType", GPS_FIX_TYPE, telemetry.gps?.fixType ?? -1, "GPS_FIX_TYPE_"),
);

const battery = computed(() => {
    const b = telemetry.battery;
    if (!b) {
        return t("mavlinkNoData");
    }
    const none = t("mavlinkNoData");
    return t("mavlinkBatteryValues", {
        voltage: b.voltage === null ? none : b.voltage.toFixed(2),
        current: b.current === null ? none : b.current.toFixed(1),
        remaining: b.remaining === null ? none : b.remaining,
    });
});

const rates = computed(() => Object.entries(telemetry.rates).sort(([a], [b]) => a.localeCompare(b)));
</script>
