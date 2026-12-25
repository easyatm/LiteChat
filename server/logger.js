// 轻量统一后端日志模块（零依赖，绝不记录密码、Token、API 密钥或对话正文）

const levels = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function getMinLevel() {
  const raw = String(process.env.LITECHAT_LOG_LEVEL || 'info').trim().toLowerCase();
  return levels[raw] ?? levels.info;
}

function formatTime(date = new Date()) {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
  );
}

function formatMeta(meta) {
  if (!meta || typeof meta !== 'object') return '';
  const parts = [];
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined || v === null || v === '') continue;
    let text = typeof v === 'object' ? JSON.stringify(v) : String(v);
    if (text.length > 180) text = `${text.slice(0, 180)}…`;
    // 基础脱敏，防止意外泄漏 bearer 或 sk- 类密钥片段
    text = text
      .replace(/Bearer\s+\S+/gi, 'Bearer [已脱敏]')
      .replace(/\b(sk|lcs|lc)_[a-zA-Z0-9_-]{6,}\b/g, '$1_[已脱敏]')
      .replace(/\bsk-[a-zA-Z0-9_-]{6,}\b/g, 'sk-[已脱敏]');
    parts.push(`${k}=${text}`);
  }
  return parts.length ? ` ${parts.join(' ')}` : '';
}

function writeLog(levelName, scope, message, meta = null) {
  if ((levels[levelName] ?? levels.info) < getMinLevel()) return;
  const line = `[${formatTime()}] [${levelName.toUpperCase()}] [${scope}] ${message}${formatMeta(meta)}`;
  if (levelName === 'error') {
    console.error(line);
  } else if (levelName === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export const logger = {
  debug: (scope, message, meta) => writeLog('debug', scope, message, meta),
  info: (scope, message, meta) => writeLog('info', scope, message, meta),
  warn: (scope, message, meta) => writeLog('warn', scope, message, meta),
  error: (scope, message, meta) => writeLog('error', scope, message, meta),
};
