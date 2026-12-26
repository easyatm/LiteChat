import { createApp } from 'vue';
import App from './App.vue';
import './style.css';
import { initGlobalContextMenu } from './lib/contextMenu.js';
import { initOverlayScrollbars } from './lib/overlayScroll.js';

// 初始化主题（默认深色，按规划第 7.1 节）
const savedTheme = localStorage.getItem('litechat_theme');
const initialTheme = savedTheme === 'light' || savedTheme === 'dark' ? savedTheme : 'dark';
document.documentElement.dataset.theme = initialTheme;

const app = createApp(App);
app.mount('#app-root');

// 启用全局 VS Code 风格悬浮半透明滚动条与仿桌面右键菜单
initOverlayScrollbars();
initGlobalContextMenu();

// 仅在安全上下文注册 Service Worker（不缓存 API、对话和文件）
if ('serviceWorker' in navigator && window.isSecureContext) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // 忽略注册失败，不影响文字对话功能
    });
  });
}
