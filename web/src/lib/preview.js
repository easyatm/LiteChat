import DOMPurify from 'dompurify';
import { parse, generate, walk } from 'css-tree';

export const fileUrl = file => `/api/files/${file.id}?version=${encodeURIComponent(file.version)}`;
export async function loadFile(file) {
  const response = await fetch(fileUrl(file), { cache: 'no-store' });
  if (!response.ok) throw new Error(`无法读取 ${file.path}`);
  return response;
}
export function svgImage(text) {
  const clean = DOMPurify.sanitize(text, { USE_PROFILES: { svg: true, svgFilters: true }, FORBID_TAGS: ['style', 'foreignObject'] });
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(clean)}`;
}
export function projectPath(base, relative) {
  relative = relative.trim();
  if (!relative || /^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(relative)) return null;
  const parts = relative.startsWith('/') ? [] : base.split('/').slice(0, -1);
  for (const part of decodeURIComponent(relative.split(/[?#]/)[0]).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.pop()) throw new Error(`路径越界：${relative}`);
    } else parts.push(part);
  }
  return parts.join('/');
}

export async function bundlePage(entry, files) {
  const find = (base, relative, kind) => {
    const name = projectPath(base, relative);
    if (name === null) return null;
    const file = files.find(item => !item.deleted && item.path === name && item.kind === 'file');
    if (!file && relative.startsWith('/')) return null;
    if (!file || !(kind === 'image' ? file.mime.startsWith('image/') || /\.svg$/i.test(name) : name.toLowerCase().endsWith(kind))) throw new Error(`缺失或类型不匹配：${name}`);
    return file;
  };
  const image = async file => {
    const response = await loadFile(file);
    if (/\.svg$/i.test(file.path)) return svgImage(await response.text());
    const blob = await response.blob();
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  };
  const stylesheet = async (text, base, parents = []) => {
    if (parents.includes(base)) throw new Error(`样式表循环引用：${base}`);
    const ast = parse(text);
    const urls = [];
    walk(ast, node => {
      if (node.type === 'Atrule' && node.name.toLowerCase() === 'import') {
        const source = node.prelude?.children?.first;
        if (source?.value) urls.push({ source, kind: '.css' });
        return walk.skip;
      }
      if (node.type === 'Url') urls.push({ source: node, kind: 'image' });
    });
    for (const { source, kind } of urls) {
      const file = find(base, source.value, kind);
      if (!file) continue;
      if (kind === 'image') source.value = await image(file);
      else {
        const css = await stylesheet(await (await loadFile(file)).text(), file.path, [...parents, base]);
        source.value = 'data:text/css;charset=utf-8,' + encodeURIComponent(css);
      }
    }
    return generate(ast);
  };
  const inert = document.createElement('template');
  inert.innerHTML = entry.base;
  const root = inert.content;
  const externalBase = /^(https?:)?\/\//i.test(root.querySelector('base[href]')?.getAttribute('href') || '');
  if (!externalBase) for (const element of root.querySelectorAll('style')) element.textContent = await stylesheet(element.textContent, entry.path);
  if (!externalBase) for (const element of root.querySelectorAll('link[rel~="stylesheet"][href]')) {
    const file = find(entry.path, element.getAttribute('href'), '.css');
    if (!file) continue;
    const css = await stylesheet(await (await loadFile(file)).text(), file.path);
    element.href = 'data:text/css;charset=utf-8,' + encodeURIComponent(css);
  }
  if (!externalBase) for (const element of root.querySelectorAll('script[src]')) {
    const file = find(entry.path, element.getAttribute('src'), '.js');
    if (!file) continue;
    element.src = 'data:text/javascript;charset=utf-8,' + encodeURIComponent(await (await loadFile(file)).text());
  }
  if (!externalBase) for (const element of root.querySelectorAll('img[src]')) {
    const file = find(entry.path, element.getAttribute('src'), 'image');
    if (file) element.src = await image(file);
  }
  return `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><script>addEventListener('error',event=>parent.postMessage({previewError:String(event.message)},'*'))</script>${inert.innerHTML}`;
}