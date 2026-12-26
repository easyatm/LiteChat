<script setup>
import { onBeforeUnmount, ref } from 'vue';
import { apiRequest, setCsrfToken } from '../lib/api.js';
import { brandLogoSvg } from '../lib/icons.js';
import { ensureSocket, loadWorkspaceData, state } from '../lib/store.js';

const password = ref('');
const errorMsg = ref('');
const submitting = ref(false);
const cooldown = ref(0);
let timer = null;

function startCooldown(seconds) {
  clearInterval(timer);
  cooldown.value = Math.max(1, Number(seconds) || 1);
  timer = setInterval(() => {
    cooldown.value -= 1;
    if (cooldown.value <= 0) {
      clearInterval(timer);
      cooldown.value = 0;
    }
  }, 1000);
}

async function submitLogin() {
  if (submitting.value || cooldown.value > 0) return;
  if (!password.value) {
    errorMsg.value = '请输入访问密码';
    return;
  }
  errorMsg.value = '';
  submitting.value = true;
  try {
    const res = await apiRequest('/api/auth/login', {
      method: 'POST',
      body: { password: password.value },
    });
    setCsrfToken(res.csrfToken);
    state.authenticated = true;
    state.accessMode = '密码登录';
    password.value = '';
    await loadWorkspaceData();
    ensureSocket();
  } catch (err) {
    errorMsg.value = err.message || '验证失败，请检查密码后重试';
    if (err.data?.retryAfterSeconds) {
      startCooldown(err.data.retryAfterSeconds);
    }
  } finally {
    submitting.value = false;
  }
}

onBeforeUnmount(() => {
  clearInterval(timer);
});
</script>

<template>
  <div class="login-page">
    <div class="loginCard stack">
      <div class="brandName">
        <span v-html="brandLogoSvg"></span>
        LiteChat
      </div>
      <h2>进入个人空间</h2>
      <p class="info">当前为外部访问，请验证访问密码。</p>

      <div v-if="!state.passwordInitialized" class="notice warn">
        尚未设置访问密码，外部登录不可用。请在受信任的内网中打开「设置 → 访问安全」完成首次设置。
      </div>

      <form v-else class="stack" autocomplete="on" @submit.prevent="submitLogin">
        <input
          type="text"
          name="username"
          value="LiteChat"
          autocomplete="username"
          tabindex="-1"
          aria-hidden="true"
          class="sr-only"
          readonly
        />
        <div class="field">
          <label for="login-pass">访问密码</label>
          <input
            id="login-pass"
            v-model="password"
            name="password"
            class="input"
            type="password"
            autocomplete="current-password"
            placeholder="请输入访问密码"
            :aria-invalid="errorMsg ? 'true' : 'false'"
            @input="errorMsg = ''"
          />
          <span v-if="errorMsg" class="error" role="alert">{{ errorMsg }}</span>
        </div>
        <button
          type="submit"
          class="primary"
          :disabled="submitting || cooldown > 0"
        >
          {{ cooldown > 0 ? `请 ${cooldown} 秒后重试` : submitting ? '验证中…' : '登录' }}
        </button>
      </form>
    </div>
  </div>
</template>
