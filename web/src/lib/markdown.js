// 安全 Markdown 解析器：先彻底转义 HTML，再渲染标题、粗体、行内代码、代码块与安全链接

export function escHtml(str) {
  return String(str ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

/**
 * 将 Markdown 文本拆分为结构化块，避免通过 v-html 插入交互事件处理器
 * 返回：Array<{ type: 'text' | 'code', html?: string, lang?: string, code?: string }>
 */
export function parseMarkdownBlocks(text) {
  const source = String(text ?? '');
  if (!source) return [];
  const parts = source.split('```');
  const blocks = [];

  for (let i = 0; i < parts.length; i += 1) {
    const chunk = parts[i];
    if (i % 2 === 1) {
      const m = chunk.match(/^([\w.+-]*)\r?\n([\s\S]*)$/);
      const lang = m ? m[1] || '代码' : '代码';
      const code = (m ? m[2] : chunk).replace(/\s+$/, '');
      blocks.push({ type: 'code', lang, code });
    } else if (chunk) {
      const html = escHtml(chunk)
        .replace(/^#{1,4} (.+)$/gm, '<b class="heading">$1</b>')
        .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
        .replace(/`([^`\n]+)`/g, '<code>$1</code>')
        .replace(
          /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
          '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
        );
      blocks.push({ type: 'text', html });
    }
  }
  return blocks;
}

/**
 * 将无引号小型 CSV 文本转为安全二维数组（超出限制或含引号回退原文）
 */
export function tryParseSimpleCsv(text) {
  if (!text || text.length >= 32000 || text.includes('"')) return null;
  const lines = text.trimEnd().split(/\r?\n/);
  if (lines.length === 0) return null;
  return lines.map((line) => line.split(','));
}
