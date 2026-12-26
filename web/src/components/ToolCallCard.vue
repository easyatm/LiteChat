<script setup>
import { computed, ref } from 'vue';
import Icon from './Icon.vue';
import { toolStateLabels } from '../lib/format.js';
import { formatToolData, previewToolArgs } from '../lib/toolCalls.js';
import { confirmToolCall, isActiveReadOnly, openLibrary, state } from '../lib/store.js';

const props = defineProps({ call: { type: Object, required: true } });
defineEmits(['copy']);
const expanded = ref(false);
const preview = computed(() => previewToolArgs(props.call.args));
const sections = computed(() => {
  const { argsRaw, resultText } = props.call;
  return [
    { label: '调用参数', raw: argsRaw },
    { label: '执行结果', raw: resultText },
  ].filter((section) => section.raw).map((section) => ({ ...section, text: formatToolData(section.raw) }));
});
</script>

<template>
  <div class="call">
    <details :open="call.state === 'pending'" @toggle="expanded = $event.target.open">
      <summary title="操作详情">
        <span class="callHeader row">
          <span class="callIcon"><Icon name="tools" :size="17" /></span>
          <span class="callName grow">
            <b>{{ call.serviceName }}</b>
            <code>{{ call.toolName }}</code>
          </span>
          <span class="chip" :data-state="call.state">
            {{ toolStateLabels[call.state] || call.state }}
          </span>
          <Icon name="chev" :size="16" extra-class="callChevron" />
        </span>
        <span v-if="preview.length" class="callPreview">
          <span v-for="arg in preview" :key="arg.key" class="ell">{{ arg.key }} <b>{{ arg.value }}</b></span>
        </span>
      </summary>
      <div v-if="expanded" class="callBody">
        <div v-if="call.decision || call.userAnswerText" class="callDecision row wrap">
          <span v-if="call.decision">授权判断 <b>{{ call.decision }}</b></span>
          <span v-if="call.userAnswerText">用户回答 <b>{{ call.userAnswerText }}</b></span>
        </div>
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
    </details>
    <div v-if="call.serviceId==='workspace' && call.args?.path" class="actions wrap">
      <button class="btn" @click="openLibrary({conversationId:call.conversationId,path:call.args.targetPath || call.args.path})"><Icon name="file" :size="14" />打开文件</button>
      <button v-if="call.state==='pending' && ['workspace_write','workspace_edit','workspace_delete'].includes(call.toolName)" class="btn" @click="openLibrary({conversationId:call.conversationId,path:call.args.path,proposal:call.id})">查看差异</button>
    </div>
    <div v-if="call.state === 'pending' && !isActiveReadOnly" class="actions wrap">
      <button class="primary" :disabled="!state.online" @click.stop="confirmToolCall(call.id, true)">同意执行</button>
      <button class="btn" :disabled="!state.online" @click.stop="confirmToolCall(call.id, false)">拒绝</button>
    </div>
  </div>
</template>
