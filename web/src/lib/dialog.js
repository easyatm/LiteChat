import { reactive } from 'vue';

// 全局统一自定义对话框服务（替代浏览器原生 alert / confirm / prompt）
// 支持 Escape 取消、Enter 确认当前聚焦项、左右方向键与 Tab 切换按钮

export const dialogState = reactive({
  current: null, // { title, message, buttons: [{ value, label, primary?, danger? }], defaultIndex, cancelValue, resolve }
  queue: [],
});

function enqueue(spec) {
  return new Promise((resolve) => {
    const item = { ...spec, resolve };
    if (dialogState.current) {
      dialogState.queue.push(item);
    } else {
      dialogState.current = item;
    }
  });
}

export function resolveDialog(value) {
  const cur = dialogState.current;
  if (!cur) return;
  dialogState.current = dialogState.queue.shift() || null;
  cur.resolve(value);
}

/**
 * 提示弹窗（替代 alert）
 */
export function showAlert(message, { title = '提示', okText = '确定' } = {}) {
  return enqueue({
    title,
    message: String(message ?? ''),
    buttons: [{ value: 'ok', label: okText }],
    defaultIndex: 0,
    cancelValue: 'ok',
  }).then(() => undefined);
}

/**
 * 确认弹窗（替代 confirm）
 */
export function showConfirm(
  message,
  { title = '确认操作', confirmText = '确定', cancelText = '取消', defaultIndex = 0, danger = false } = {},
) {
  return enqueue({
    title,
    message: String(message ?? ''),
    buttons: [
      { value: 'confirm', label: confirmText, danger },
      { value: 'cancel', label: cancelText },
    ],
    defaultIndex,
    cancelValue: 'cancel',
  }).then((value) => value === 'confirm');
}

/**
 * 多按钮选择弹窗（如：保存 / 不保存 / 取消）
 */
export function showChoiceDialog({
  title = '提示',
  message = '',
  buttons = [],
  defaultIndex = 0,
  cancelValue = 'cancel',
}) {
  const safeIndex = Math.max(0, Math.min(Math.max(0, buttons.length - 1), defaultIndex));
  return enqueue({
    title,
    message: String(message ?? ''),
    buttons,
    defaultIndex: safeIndex,
    cancelValue,
  });
}

/**
 * 关闭未保存文件专用三态弹窗：保存 / 不保存 / 取消（默认选中保存，使用统一中性样式）
 */
export function showUnsavedDialog(filePath) {
  return showChoiceDialog({
    title: '未保存的更改',
    message: `是否保存对「${filePath}」的更改？`,
    buttons: [
      { value: 'save', label: '保存' },
      { value: 'discard', label: '不保存' },
      { value: 'cancel', label: '取消' },
    ],
    defaultIndex: 0,
    cancelValue: 'cancel',
  });
}
