import { config } from '../config.js';

// 纯 JS 校验常见图片格式魔数与宽高，防止伪造扩展名或超大分辨率炸弹

/**
 * 从 PNG 文件头解析宽高
 */
function parsePng(buf) {
  if (buf.length < 24) return null;
  // 8 字节 PNG 签名 + IHDR 块
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i += 1) {
    if (buf[i] !== sig[i]) return null;
  }
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (!width || !height) return null;
  return { mime: 'image/png', ext: '.png', width, height };
}

/**
 * 从 GIF 文件头解析宽高
 */
function parseGif(buf) {
  if (buf.length < 10) return null;
  const header = buf.toString('ascii', 0, 6);
  if (header !== 'GIF87a' && header !== 'GIF89a') return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (!width || !height) return null;
  return { mime: 'image/gif', ext: '.gif', width, height };
}

/**
 * 从 JPEG SOF 段解析宽高
 */
function parseJpeg(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) return null;
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;
    const marker = buf[offset];
    offset += 1;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) break;
    // SOF0~SOF3, SOF5~SOF7, SOF9~SOF11, SOF13~SOF15
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 7) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (!width || !height) return null;
      return { mime: 'image/jpeg', ext: '.jpg', width, height };
    }
    offset += segLen;
  }
  return null;
}

/**
 * 从 WebP VP8 / VP8L / VP8X 块解析宽高
 */
function parseWebp(buf) {
  if (buf.length < 30) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    return null;
  }
  const chunkType = buf.toString('ascii', 12, 16);
  if (chunkType === 'VP8X') {
    const width = 1 + buf.readUIntLE(24, 3);
    const height = 1 + buf.readUIntLE(27, 3);
    return { mime: 'image/webp', ext: '.webp', width, height };
  }
  if (chunkType === 'VP8L') {
    if (buf[20] !== 0x2f) return null;
    const b1 = buf[21];
    const b2 = buf[22];
    const b3 = buf[23];
    const b4 = buf[24];
    const width = 1 + (((b2 & 0x3f) << 8) | b1);
    const height = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6));
    return { mime: 'image/webp', ext: '.webp', width, height };
  }
  if (chunkType === 'VP8 ') {
    if (buf.length < 30) return null;
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    if (!width || !height) return null;
    return { mime: 'image/webp', ext: '.webp', width, height };
  }
  return null;
}

/**
 * 识别并校验图片字节
 */
export function inspectImageBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return { ok: false, error: '文件内容为空' };
  }
  if (buf.length > config.maxImageBytes) {
    return { ok: false, error: '单张图片不能超过 10 MB' };
  }
  const info = parsePng(buf) || parseJpeg(buf) || parseGif(buf) || parseWebp(buf);
  if (!info) {
    return { ok: false, error: '不支持或已损坏的图片格式（仅支持 PNG、JPEG、GIF、WebP）' };
  }
  if (info.width * info.height > config.maxImagePixels) {
    return { ok: false, error: '图片分辨率超过 2500 万像素限制' };
  }
  return { ok: true, ...info };
}

export const allowedTextExts = new Set(['.txt', '.md', '.csv', '.json', '.html', '.css', '.js', '.svg']);
const textMimeMap = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

/**
 * 校验 UTF-8 文本文件（严格解码，不允许 NUL 字节和非法序列）
 */
export function inspectTextBuffer(buf, ext) {
  const lowerExt = String(ext || '').toLowerCase();
  if (!allowedTextExts.has(lowerExt)) {
    return { ok: false, error: '仅支持 TXT、MD、CSV、JSON、HTML、CSS、JS、SVG 文本文件' };
  }
  if (!Buffer.isBuffer(buf)) {
    return { ok: false, error: '无效的文件内容' };
  }
  if (buf.length > config.maxTextFileBytes) {
    return { ok: false, error: '单个文本文件不能超过 1 MB' };
  }
  if (buf.includes(0x00)) {
    return { ok: false, error: '文本文件包含无效的二进制字节' };
  }
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const text = decoder.decode(buf);
    return {
      ok: true,
      mime: textMimeMap[lowerExt] || 'text/plain; charset=utf-8',
      ext: lowerExt,
      text,
    };
  } catch {
    return { ok: false, error: '文本文件必须为有效的 UTF-8 编码' };
  }
}

export function getTextMimeByExt(ext) {
  return textMimeMap[String(ext || '').toLowerCase()] || 'text/plain; charset=utf-8';
}
