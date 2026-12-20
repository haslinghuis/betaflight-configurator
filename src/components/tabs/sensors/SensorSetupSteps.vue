<template>
    <nav class="sensor-setup-steps" :aria-label="$t('sensorSetupStepsLabel')">
        <ol>
            <li v-for="(step, index) in steps" :key="step.id" :class="`step-${step.status}`">
                <button type="button" class="step-button" @click="emit('select', step.id)">
                    <span class="step-index" aria-hidden="true">
                        <UIcon v-if="step.status === 'done'" name="i-lucide-check" class="size-3.5" />
                        <template v-else>{{ index + 1 }}</template>
                    </span>
                    <span class="step-text">
                        <span class="step-title">{{ $t(TITLES[step.id]) }}</span>
                        <span class="step-status">
                            <UIcon :name="ICONS[step.status]" class="size-3.5 shrink-0" aria-hidden="true" />
                            {{ $t(STATUS_TEXT[step.status]) }}
                        </span>
                    </span>
                </button>
                <UIcon
                    v-if="index < steps.length - 1"
                    name="i-lucide-chevron-right"
                    class="step-separator size-4"
                    aria-hidden="true"
                />
            </li>
        </ol>
    </nav>
</template>

<script setup lang="ts">
import type { SensorSetupStep, SensorSetupStepId, SensorSetupStepStatus } from "../../../js/utils/sensorSetupSteps";

defineProps<{ steps: SensorSetupStep[] }>();

const emit = defineEmits<{ select: [id: SensorSetupStepId] }>();

const TITLES: Record<SensorSetupStepId, string> = {
    board: "sensorSetupStepBoard",
    acc: "sensorSetupStepAcc",
    mag: "sensorSetupStepMag",
};

const STATUS_TEXT: Record<SensorSetupStepStatus, string> = {
    done: "sensorSetupStatusDone",
    default: "sensorSetupStatusDefault",
    set: "sensorSetupStatusSet",
    pending: "sensorSetupStatusPending",
    blocked: "sensorSetupStatusBlocked",
    needed: "sensorSetupStatusNeeded",
    stale: "sensorSetupStatusStale",
    waiting: "sensorSetupStatusWaiting",
};

const ICONS: Record<SensorSetupStepStatus, string> = {
    done: "i-lucide-circle-check",
    default: "i-lucide-circle-dashed",
    set: "i-lucide-circle-dashed",
    pending: "i-lucide-save",
    blocked: "i-lucide-lock",
    needed: "i-lucide-alert-triangle",
    stale: "i-lucide-refresh-cw",
    waiting: "i-lucide-hourglass",
};
</script>

<style>
.sensor-setup-steps ol {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.25rem;
    margin: 0 0 0.75rem;
    padding: 0;
    list-style: none;
}

.sensor-setup-steps li {
    display: flex;
    align-items: center;
    gap: 0.25rem;
}

.sensor-setup-steps .step-button {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.25rem 0.75rem 0.25rem 0.25rem;
    border: 1px solid var(--surface-300);
    border-radius: 9999px;
    background: transparent;
    cursor: pointer;
    text-align: start;
}

.sensor-setup-steps .step-button:hover {
    background: var(--surface-100);
}

.sensor-setup-steps .step-button:focus-visible {
    outline: 2px solid var(--primary-500);
    outline-offset: 2px;
}

.sensor-setup-steps .step-index {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1.5rem;
    height: 1.5rem;
    border-radius: 9999px;
    font-size: 0.75rem;
    font-weight: 600;
    background: var(--surface-200);
}

.sensor-setup-steps .step-text {
    display: flex;
    flex-direction: column;
    line-height: 1.2;
}

.sensor-setup-steps .step-title {
    font-size: 0.8125rem;
    font-weight: 600;
}

.sensor-setup-steps .step-status {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.75rem;
}

.sensor-setup-steps .step-separator {
    color: var(--surface-400);
}

.sensor-setup-steps .step-done .step-index {
    background: var(--success-500);
    color: white;
}
.sensor-setup-steps .step-done .step-status {
    color: var(--success-600);
}

.sensor-setup-steps .step-pending .step-index,
.sensor-setup-steps .step-needed .step-index,
.sensor-setup-steps .step-stale .step-index {
    background: var(--warning-500);
    color: white;
}
.sensor-setup-steps .step-pending .step-status,
.sensor-setup-steps .step-needed .step-status,
.sensor-setup-steps .step-stale .step-status {
    color: var(--warning-700);
}

.sensor-setup-steps .step-blocked .step-button {
    opacity: 0.7;
}
.sensor-setup-steps .step-blocked .step-status,
.sensor-setup-steps .step-default .step-status,
.sensor-setup-steps .step-set .step-status,
.sensor-setup-steps .step-waiting .step-status {
    color: var(--surface-600);
}
</style>
