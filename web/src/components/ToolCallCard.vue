<script setup>
import { computed, ref } from 'vue';
import Icon from './Icon.vue';
import { toolStateLabels } from '../lib/format.js';
import { formatToolData } from '../lib/toolCalls.js';
import { confirmToolCall, isActiveReadOnly, openLibrary, state } from '../lib/store.js';

const props = defineProps({ call: { type: Object, required: true } });
defineEmits(['copy']);
const expanded = ref(props.call.state === 'pending');
const stateLabel = computed(() => toolStateLabels[props.call.state] || props.call.state);
const sections = computed(() => {
  const { argsRaw, resultText } = props.call;
  return [
    { label: '调用参数', raw: argsRaw },
    { label: '执行结果', raw: resultText },
  ].filter((section) => section.raw).map((section) => ({ ...section, text: formatToolData(section.raw) }));
});
</script>

<template>
  <div class="call" :class="{ 'is-expanded': expanded, 'is-pending': call.state === 'pending' }">
    <details :open="call.state === 'pending'" @toggle="expanded = $event.target.open">
      <summary class="callTrigger" :title="`${call.serviceName ? call.serviceName + '.' : ''}${call.toolName} · ${stateLabel}`">
        <span class="callDot" :data-state="call.state" aria-hidden="true"></span>
        <span class="callLabel ell">
          <template v-if="call.serviceName">
            <span class="callService">{{ call.serviceName }}</span><span class="callSep">.</span>
          </template>
          <span class="callFunc">{{ call.toolName }}</span>
        </span>
        <Icon name="right" :size="14" extra-class="callChevron" />
      </summary>
      <div v-if="expanded" class="callPanel">
        <div class="callMeta row wrap">
          <span class="chip" :data-state="call.state">{{ stateLabel }}</span>
          <span v-if="call.decision" class="callDecision">授权判断 <b>{{ call.decision }}</b></span>
          <span v-if="call.userAnswerText" class="callDecision">用户回答 <b>{{ call.userAnswerText }}</b></span>
        </div>
        <div v-if="sections.length" class="callBody">
          <div v-for="section in sections" :key="section.label" class="callSection">
            <div class="between">
              <b>{{ section.label }}</b>
              <button :aria-label="`复制${section.label}`" @click.stop="$emit('copy', section.raw)">
                <Icon name="copy" :size="14" />复制
              </button>
            </div>
            <pre tabindex="0" :aria-label="section.label">{{ section.text }}</pre>
          </div>
        </div>
        <div v-if="call.serviceId === 'workspace' && call.args?.path" class="actions wrap callActions">
          <button class="btn" @click="openLibrary({ conversationId: call.conversationId, path: call.args.targetPath || call.args.path })">
            <Icon name="file" :size="14" />打开文件
          </button>
          <button v-if="call.state === 'pending' && ['workspace_write', 'workspace_edit', 'workspace_delete'].includes(call.toolName)" class="btn" @click="openLibrary({ conversationId: call.conversationId, path: call.args.path, proposal: call.id })">
            查看差异
          </button>
        </div>
      </div>
    </details>
    <div v-if="call.state === 'pending' && !isActiveReadOnly" class="actions wrap callActions">
      <button class="primary" :disabled="!state.online" @click.stop="confirmToolCall(call.id, true)">同意执行</button>
      <button class="btn" :disabled="!state.online" @click.stop="confirmToolCall(call.id, false)">拒绝</button>
    </div>
  </div>
</template>
