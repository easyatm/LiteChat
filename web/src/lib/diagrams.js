// Mermaid 与 PlantUML (@plantuml/core) 按需加载与安全 SVG 渲染引擎
import DOMPurify from 'dompurify';

const RENDER_TIMEOUT_MS = 15_000;
const scriptPromises = new Map();
let mermaidPromise = null;
let mermaidThemeApplied = '';
let mermaidQueue = Promise.resolve();
let mermaidSeq = 0;
let plantumlPromise = null;

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]);
}

function loadClassicScript(src, timeoutMs = 15_000) {
  if (scriptPromises.has(src)) return scriptPromises.get(src);
  const promise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    const timer = setTimeout(() => {
      scriptPromises.delete(src);
      script.remove();
      reject(new Error(`加载脚本超时：${src}`));
    }, timeoutMs);
    script.onload = () => {
      clearTimeout(timer);
      resolve();
    };
    script.onerror = () => {
      clearTimeout(timer);
      scriptPromises.delete(src);
      script.remove();
      reject(new Error(`加载脚本失败：${src}`));
    };
    document.head.appendChild(script);
  });
  scriptPromises.set(src, promise);
  return promise;
}

function sanitizeSvg(svg) {
  return DOMPurify.sanitize(String(svg || ''), {
    USE_PROFILES: { svg: true, svgFilters: true, html: true },
    ADD_TAGS: ['style', 'foreignObject'],
    ADD_ATTR: ['dominant-baseline', 'text-anchor', 'preserveAspectRatio', 'viewBox', 'xmlns', 'xmlns:xlink', 'xlink:href', 'class', 'style'],
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed'],
  });
}

async function loadMermaid() {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid')
      .then((mod) => mod.default || mod)
      .catch((err) => {
        mermaidPromise = null;
        throw err;
      });
  }
  return mermaidPromise;
}

/**
 * 渲染 Mermaid 图表为已清洗的 SVG 字符串（串行队列防止全局主题配置互相干扰）
 */
export function renderMermaidSvg(code, isDark = false) {
  const source = String(code ?? '').trim();
  if (!source) return Promise.resolve('');
  const task = mermaidQueue.then(async () => {
    const mermaid = await withTimeout(loadMermaid(), RENDER_TIMEOUT_MS, 'Mermaid 引擎加载超时');
    const theme = isDark ? 'dark' : 'default';
    if (mermaidThemeApplied !== theme) {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        suppressErrorRendering: true,
        theme,
        fontFamily: 'inherit',
      });
      mermaidThemeApplied = theme;
    }
    const id = `lc-mermaid-${++mermaidSeq}`;
    const result = await withTimeout(
      mermaid.render(id, source),
      RENDER_TIMEOUT_MS,
      'Mermaid 渲染超时',
    );
    return sanitizeSvg(result?.svg || '');
  });
  // 确保单次渲染异常不会中断后续队列
  mermaidQueue = task.catch(() => {});
  return task;
}

async function loadPlantUml() {
  if (!plantumlPromise) {
    plantumlPromise = (async () => {
      // 必须先加载 viz-global.js 并暴露到 globalThis.PLANTUML_VIZ，类图/组件图/状态图等依赖 Graphviz 布局
      if (!globalThis.PLANTUML_VIZ && typeof globalThis.Viz === 'undefined') {
        await loadClassicScript('/plantuml/viz-global.js');
      }
      if (!globalThis.PLANTUML_VIZ && typeof globalThis.Viz !== 'undefined') {
        globalThis.PLANTUML_VIZ = globalThis.Viz;
      }
      // 加载内置 !theme 定义（失败不阻塞默认主题渲染）
      if (!globalThis.PLANTUML_THEMES) {
        await loadClassicScript('/plantuml/themes.js').catch(() => {});
      }
      const mod = await import('@plantuml/core');
      if (typeof mod.renderToString !== 'function') {
        throw new Error('PlantUML 引擎初始化失败：缺少 renderToString');
      }
      return mod;
    })().catch((err) => {
      plantumlPromise = null;
      throw err;
    });
  }
  return plantumlPromise;
}

/**
 * 渲染 PlantUML (@plantuml/core) 图表为已清洗的 SVG 字符串
 */
export async function renderPlantUmlSvg(code, isDark = false) {
  let source = String(code ?? '').trim();
  if (!source) return '';
  if (!/^@start\w+/i.test(source)) {
    source = `@startuml\n${source}\n@enduml`;
  }
  const engine = await withTimeout(loadPlantUml(), RENDER_TIMEOUT_MS, 'PlantUML 引擎加载超时');
  const lines = source.split(/\r?\n/);
  const svg = await withTimeout(
    new Promise((resolve, reject) => {
      try {
        engine.renderToString(
          lines,
          (output) => resolve(output),
          (error) => reject(new Error(typeof error === 'string' ? error : error?.message || 'PlantUML 语法或渲染错误')),
          { dark: Boolean(isDark), maxSvgSize: 8192 },
        );
      } catch (err) {
        reject(err);
      }
    }),
    RENDER_TIMEOUT_MS,
    'PlantUML 渲染超时',
  );
  return sanitizeSvg(svg);
}
