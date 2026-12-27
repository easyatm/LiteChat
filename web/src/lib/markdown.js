// 基于 markdown-it + highlight.js + DOMPurify 的统一 Markdown 渲染引擎
import MarkdownIt from 'markdown-it';
import hljs from 'highlight.js';
import DOMPurify from 'dompurify';

const DIAGRAM_LANGS = new Map([
  ['mermaid', 'mermaid'],
  ['plantuml', 'plantuml'],
  ['puml', 'plantuml'],
  ['uml', 'plantuml'],
]);

function escapeHtmlAttr(str) {
  return String(str ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

function normalizeLang(info) {
  return String(info || '').trim().split(/\s+/)[0].toLowerCase();
}

/**
 * 使用 highlight.js 对代码进行语法高亮（未知语言安全回退为自动转义纯文本）
 */
export function highlightCode(code, lang = '') {
  const source = String(code ?? '');
  const cleanLang = normalizeLang(lang);
  try {
    if (cleanLang && hljs.getLanguage(cleanLang)) {
      return {
        html: hljs.highlight(source, { language: cleanLang, ignoreIllegals: true }).value,
        lang: cleanLang,
      };
    }
  } catch {
    // 单次高亮失败回退纯文本，避免阻塞渲染
  }
  return {
    html: escapeHtmlAttr(source),
    lang: cleanLang || 'text',
  };
}

const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
  typographer: false,
  highlight(str, lang) {
    const result = highlightCode(str, lang);
    const label = result.lang && result.lang !== 'text' ? result.lang : '';
    return `<pre class="hljs"><code${label ? ` class="language-${escapeHtmlAttr(label)}"` : ''}>${result.html}</code></pre>`;
  },
});

// 仅允许安全的链接协议
const defaultValidateLink = md.validateLink.bind(md);
md.validateLink = (url) => {
  const raw = String(url || '').trim().toLowerCase();
  if (raw.startsWith('javascript:') || raw.startsWith('vbscript:') || raw.startsWith('data:')) {
    return false;
  }
  return defaultValidateLink(url);
};

// 所有外链在新标签打开并添加安全属性
const defaultLinkOpen = md.renderer.rules.link_open || ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const href = token.attrGet('href') || '';
  if (/^https?:\/\//i.test(href)) {
    token.attrSet('target', '_blank');
    token.attrSet('rel', 'noopener noreferrer');
  }
  return defaultLinkOpen(tokens, idx, options, env, self);
};

function sanitizeMarkdownHtml(html) {
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ['target', 'rel'],
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form'],
  });
}

function isFenceClosed(source, token) {
  if (!token?.map || token.map.length < 2) return true;
  const lines = source.split(/\r?\n/);
  const endIdx = token.map[1] - 1;
  if (endIdx < token.map[0]) return false;
  const endLine = (lines[endIdx] ?? '').trim();
  const marker = token.markup || '```';
  return endLine.length >= marker.length && endLine.startsWith(marker[0].repeat(marker.length));
}

/**
 * 将 Markdown 文本解析为渲染块数组：
 * - { type: 'html', html }：经 DOMPurify 清洗后的 markdown-it HTML（含标题/表格/列表/引用/粗斜体/链接/图片等）
 * - { type: 'code', lang, code, html }：顶层代码块（附带 highlight.js 高亮结果与原文供复制）
 * - { type: 'diagram', kind: 'mermaid' | 'plantuml', lang, code, closed }：顶层图表块
 */
export function parseMarkdown(text) {
  const source = String(text ?? '');
  if (!source) return [];

  const env = {};
  const tokens = md.parse(source, env);
  const blocks = [];
  let htmlBuffer = [];

  const flushHtml = () => {
    if (!htmlBuffer.length) return;
    const rawHtml = md.renderer.render(htmlBuffer, md.options, env);
    htmlBuffer = [];
    if (rawHtml.trim()) {
      blocks.push({ type: 'html', html: sanitizeMarkdownHtml(rawHtml) });
    }
  };

  for (const token of tokens) {
    if (token.type === 'fence' && token.level === 0) {
      flushHtml();
      const lang = normalizeLang(token.info);
      const code = String(token.content ?? '').replace(/\r?\n$/, '');
      const diagramKind = DIAGRAM_LANGS.get(lang);
      if (diagramKind) {
        blocks.push({
          type: 'diagram',
          kind: diagramKind,
          lang,
          code,
          closed: isFenceClosed(source, token),
        });
      } else {
        const highlighted = highlightCode(code, lang);
        blocks.push({
          type: 'code',
          lang: lang || '代码',
          code,
          html: highlighted.html,
        });
      }
      continue;
    }
    htmlBuffer.push(token);
  }
  flushHtml();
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
