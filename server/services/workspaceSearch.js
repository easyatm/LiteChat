import fs from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { assertSafeChildSegments, validPath } from './workspace.js';

function excerpt(line, offset) {
  if (line.length <= 500) return line;
  const start = Math.min(Math.max(0, offset - 100), line.length - 500);
  const end = start + 500;
  return `${start ? '…' : ''}${line.slice(start, end)}${end < line.length ? '…' : ''}`;
}

function search({ root, directory, files, args }) {
  const { query, isRegexp = false, includePattern, maxResults = 50 } = args;
  if (typeof query !== 'string' || !query || !Number.isInteger(maxResults) || maxResults < 1 || maxResults > 200) {
    return { isError: true, text: '请输入非空 query，maxResults 须为 1 至 200 的整数。' };
  }
  if (includePattern && (path.win32.isAbsolute(includePattern) || includePattern.includes('\\') || includePattern.split('/').includes('..'))) {
    return { isError: true, text: 'includePattern 必须是用 / 分隔的空间内相对路径或 Glob。' };
  }
  let pattern;
  try {
    pattern = new RegExp(isRegexp ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
  } catch {
    return { isError: true, text: '正则表达式无效，请检查 query 或关闭 isRegexp。' };
  }

  let body = '';
  let count = 0;
  let fileCount = 0;
  let bytes = 0;
  // 为统计行和截断提示预留空间，完整输出不超过 32 KiB。
  const bodyLimit = 32 * 1024 - 128;
  let notice = '';
  for (const file of files) {
    if (includePattern && file !== includePattern && !path.posix.matchesGlob(file, includePattern)) continue;
    const filename = assertSafeChildSegments(root, [directory, ...validPath(file).split('/')]);
    const text = fs.readFileSync(filename, 'utf8');
    let first = true;
    // 逐行定位，避免对大文件 split 产生大量临时字符串。
    for (let start = 0, number = 1; start < text.length; number++) {
      const newline = text.indexOf('\n', start);
      const end = newline === -1 ? text.length : newline;
      const line = text.slice(start, text[end - 1] === '\r' ? end - 1 : end);
      start = end + 1;
      const offset = line.search(pattern);
      if (offset < 0) continue;
      const part = `${first ? `\n\n${file}` : ''}\n${number}|${excerpt(line, offset)}`;
      bytes += Buffer.byteLength(part);
      if (count === maxResults || bytes > bodyLimit) {
        notice = bytes > bodyLimit || maxResults === 200
          ? '\n\n[Results truncated. Narrow your search.]'
          : '\n\n[Results truncated. Narrow your search or increase maxResults.]';
        break;
      }
      if (first) fileCount++;
      first = false;
      body += part;
      count++;
    }
    if (notice) break;
  }
  const header = `${count} match${count === 1 ? '' : 'es'} in ${fileCount} file${fileCount === 1 ? '' : 's'}`;
  return { isError: false, text: count ? header + body + notice : 'No matches found.' };
}

try {
  parentPort.postMessage(search(workerData));
} catch (error) {
  parentPort.postMessage({ isError: true, text: error.issue?.message || '搜索失败，请检查文件是否可读及 Glob 是否有效。' });
}
