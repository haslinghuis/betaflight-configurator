<template>
    <UModal
        :open="open"
        :title="title"
        class="interactive-dialog"
        :close="false"
        :dismissible="false"
        :ui="{ content: 'max-w-3xl w-[calc(100vw-2rem)] h-[80vh]' }"
        @after:enter="commandInput?.focus()"
    >
        <template #body>
            <div class="flex flex-col h-full gap-3">
                <textarea
                    id="cli-response"
                    class="cli-response flex-1 w-full"
                    readonly
                    :value="response"
                    :aria-label="$t('cliPanelTitle')"
                ></textarea>
                <input
                    id="cli-command"
                    ref="commandInput"
                    class="cli-command w-full"
                    type="text"
                    :placeholder="commandPlaceholder"
                    :aria-label="$t('cliCommand')"
                    @keydown.enter="sendCommand"
                />
            </div>
        </template>
        <template #footer>
            <div class="flex justify-end w-full">
                <UButton @click="$emit('close')">{{ buttonCloseText }}</UButton>
            </div>
        </template>
    </UModal>
</template>

<script setup lang="ts">
import { ref } from "vue";

defineProps({
    title: {
        type: String,
        default: "",
    },
    buttonCloseText: {
        type: String,
        default: "Close",
    },
    commandPlaceholder: {
        type: String,
        default: "Enter command here",
    },
    response: {
        type: String,
        default: "",
    },
});

const emit = defineEmits<{ close: []; command: [command: string] }>();

const open = ref(false);
const commandInput = ref<HTMLInputElement | null>(null);

const sendCommand = () => {
    const command = commandInput.value?.value;
    if (!commandInput.value || !command) {
        return;
    }
    commandInput.value.value = "";
    emit("command", command);
};

const show = () => {
    open.value = true;
};

const close = () => {
    open.value = false;
};

defineExpose({
    show,
    close,
});
</script>

<style lang="less">
.interactive-dialog {
    .cli-response {
        min-height: 0;
        padding: 0.5rem 0.75rem;
        font-family: "Courier New", Courier, monospace;
        font-size: 11px;
        line-height: 1.4;
        white-space: pre-line;
        resize: none;
        color: var(--text);
        background-color: var(--surface-0);
        border: 1px solid var(--subtleAccent);
        border-radius: 4px;
    }

    .cli-command {
        padding: 0.4rem 0.75rem;
        color: var(--text);
        background-color: var(--surface-0);
        border: 1px solid var(--subtleAccent);
        border-radius: 4px;
    }
}
</style>
