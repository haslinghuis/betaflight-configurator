<template>
    <div class="subtab-nav">
        <UTabs
            :items="items"
            :model-value="modelValue"
            :content="false"
            color="primary"
            variant="link"
            @update:model-value="$emit('update:modelValue', $event)"
        >
            <template v-if="panels" #list-leading>
                <ConnectPanels :panels="panels" />
            </template>
        </UTabs>
    </div>
</template>

<script lang="ts">
import { defineComponent } from "vue";
import type { PropType } from "vue";
import type { TabsItem } from "@nuxt/ui";
import { injectTabsRootContext } from "reka-ui";
import type { SubtabPanels } from "@/composables/useSubtabPanels";

/** Renders nothing: the Reka context that the panels need exists only inside UTabs. */
const ConnectPanels = defineComponent({
    props: {
        panels: {
            type: Object as PropType<SubtabPanels>,
            required: true,
        },
    },
    setup(props) {
        props.panels.connect(injectTabsRootContext());
        return () => null;
    },
});

export default defineComponent({
    name: "SubtabNav",
    components: { ConnectPanels },
    props: {
        items: {
            type: Array as PropType<TabsItem[]>,
            required: true,
        },
        modelValue: {
            type: String,
            required: true,
        },
        /** From useSubtabPanels(): connects the controls with the SubtabPanels that get the same object. */
        panels: {
            type: Object as PropType<SubtabPanels>,
            default: undefined,
        },
    },
    emits: ["update:modelValue"],
});
</script>

<style lang="less">
.subtab-nav {
    width: calc(100% - 22px);
    margin-bottom: 6px;
}
</style>
