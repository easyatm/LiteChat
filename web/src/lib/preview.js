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
  const bridge = `<script>(function(){
var maxLen=4000;
function fmt(v){
  if(v===undefined)return'undefined';
  if(v===null)return'null';
  if(typeof v==='string')return v.length>maxLen?v.slice(0,maxLen)+'…':v;
  if(typeof v==='symbol')return v.toString();
  if(v instanceof Error)return v.stack||v.name+': '+v.message;
  if(typeof v==='object'){
    try{var s=JSON.stringify(v,null,2);return s.length>maxLen?s.slice(0,maxLen)+'…':s;}catch(_){return String(v);}
  }
  return String(v);
}
function send(level,args){
  try{
    var text=Array.prototype.map.call(args,fmt).join(' ');
    parent.postMessage({previewLog:{level:level,text:text.slice(0,maxLen),time:Date.now()}},'*');
  }catch(_){}
}
['log','info','warn','error','debug'].forEach(function(level){
  var orig=console[level];
  console[level]=function(){
    send(level==='debug'?'log':level,arguments);
    if(orig)try{orig.apply(console,arguments);}catch(_){}
  };
});
addEventListener('error',function(e){
  if(e.target&&e.target!==window&&e.target.tagName){
    send('error',['资源加载失败: <'+String(e.target.tagName).toLowerCase()+'> '+(e.target.src||e.target.href||'')]);
    return;
  }
  var loc=e.lineno?' (行 '+e.lineno+(e.colno?':'+e.colno:'')+')':'';
  send('error',[String(e.message||'未知脚本错误')+loc]);
},true);
addEventListener('unhandledrejection',function(e){
  var reason=e.reason;
  send('error',['未处理的 Promise 拒绝:',fmt(reason)]);
});
// 捕获动态创建的离屏 Image（如 Three.js TextureLoader）加载失败（浏览器安全策略不暴露跨域 img 状态码，仅能报告失败 URL）
var OrigImage=window.Image;
if(typeof OrigImage==='function'){
  window.Image=function(w,h){
    var img=arguments.length>1?new OrigImage(w,h):arguments.length===1?new OrigImage(w):new OrigImage();
    img.addEventListener('error',function(){
      var src=img.currentSrc||img.src||'';
      if(src)send('error',['图片资源加载失败:',src]);
    });
    return img;
  };
  window.Image.prototype=OrigImage.prototype;
}
// 捕获 fetch 网络异常与 HTTP >= 400 响应（可获取状态码）
var origFetch=window.fetch;
if(typeof origFetch==='function'){
  window.fetch=function(input,init){
    var url=typeof input==='string'?input:(input&&input.url)||String(input);
    var method=(init&&init.method)||(input&&input.method)||'GET';
    return origFetch.apply(this,arguments).then(function(res){
      if(!res.ok&&res.type!=='opaque'){
        send('error',[method.toUpperCase()+' '+url+' '+res.status+(res.statusText?' ('+res.statusText+')':'')]);
      }
      return res;
    },function(err){
      send('error',[method.toUpperCase()+' '+url+' 请求失败:',fmt(err)]);
      throw err;
    });
  };
}
// 捕获 XMLHttpRequest 网络异常与 HTTP >= 400 响应
var origXhrOpen=XMLHttpRequest.prototype.open;
var origXhrSend=XMLHttpRequest.prototype.send;
XMLHttpRequest.prototype.open=function(method,url){
  this.__lcMethod=String(method||'GET').toUpperCase();
  this.__lcUrl=String(url||'');
  return origXhrOpen.apply(this,arguments);
};
XMLHttpRequest.prototype.send=function(){
  var xhr=this;
  xhr.addEventListener('loadend',function(){
    if(xhr.status>=400){
      send('error',[xhr.__lcMethod+' '+xhr.__lcUrl+' '+xhr.status+(xhr.statusText?' ('+xhr.statusText+')':'')]);
    }
  });
  xhr.addEventListener('error',function(){
    send('error',[xhr.__lcMethod+' '+xhr.__lcUrl+' 网络错误']);
  });
  xhr.addEventListener('timeout',function(){
    send('error',[xhr.__lcMethod+' '+xhr.__lcUrl+' 请求超时']);
  });
  return origXhrSend.apply(this,arguments);
};
})();</script>`;
  return `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">${bridge}${inert.innerHTML}`;
}