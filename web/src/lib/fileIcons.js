// 文件树与编辑器标签统一图标映射（含未知类型兜底图标）

const EXT_ICON_MAP = {
  // 前端与标记语言
  js: { icon: 'fileJs', color: '#e0b84c' },
  mjs: { icon: 'fileJs', color: '#e0b84c' },
  cjs: { icon: 'fileJs', color: '#e0b84c' },
  jsx: { icon: 'fileJs', color: '#61dafb' },
  ts: { icon: 'fileTs', color: '#4d9de0' },
  tsx: { icon: 'fileTs', color: '#4d9de0' },
  vue: { icon: 'fileVue', color: '#41b883' },
  html: { icon: 'fileHtml', color: '#e3704b' },
  htm: { icon: 'fileHtml', color: '#e3704b' },
  css: { icon: 'fileCss', color: '#56a3e6' },
  scss: { icon: 'fileCss', color: '#cf649a' },
  sass: { icon: 'fileCss', color: '#cf649a' },
  less: { icon: 'fileCss', color: '#6b8cc7' },
  svg: { icon: 'image', color: '#e6a84c' },
  xml: { icon: 'fileCode', color: '#d98c54' },
  // 数据与文档
  json: { icon: 'fileJson', color: '#d8b44c' },
  jsonc: { icon: 'fileJson', color: '#d8b44c' },
  md: { icon: 'fileMd', color: '#68a4dc' },
  markdown: { icon: 'fileMd', color: '#68a4dc' },
  txt: { icon: 'fileText', color: '' },
  log: { icon: 'fileText', color: '' },
  csv: { icon: 'fileTable', color: '#5ab883' },
  tsv: { icon: 'fileTable', color: '#5ab883' },
  sql: { icon: 'fileDb', color: '#d9985a' },
  sqlite: { icon: 'fileDb', color: '#5ca9e6' },
  sqlite3: { icon: 'fileDb', color: '#5ca9e6' },
  db: { icon: 'fileDb', color: '#5ca9e6' },
  pdf: { icon: 'filePdf', color: '#d95c5c' },
  // 后端与脚本
  py: { icon: 'fileCode', color: '#5ba0d0' },
  go: { icon: 'fileCode', color: '#58b8c9' },
  rs: { icon: 'fileCode', color: '#d67c52' },
  java: { icon: 'fileCode', color: '#cf7454' },
  kt: { icon: 'fileCode', color: '#9c7cd9' },
  c: { icon: 'fileCode', color: '#6d9ed1' },
  h: { icon: 'fileCode', color: '#8f87c9' },
  cpp: { icon: 'fileCode', color: '#6d9ed1' },
  hpp: { icon: 'fileCode', color: '#8f87c9' },
  cc: { icon: 'fileCode', color: '#6d9ed1' },
  cs: { icon: 'fileCode', color: '#7db86a' },
  php: { icon: 'fileCode', color: '#8588c9' },
  rb: { icon: 'fileCode', color: '#cc5c5c' },
  swift: { icon: 'fileCode', color: '#e07a52' },
  sh: { icon: 'fileTerminal', color: '#6bb88a' },
  bash: { icon: 'fileTerminal', color: '#6bb88a' },
  zsh: { icon: 'fileTerminal', color: '#6bb88a' },
  ps1: { icon: 'fileTerminal', color: '#5b9cd9' },
  bat: { icon: 'fileTerminal', color: '#9aa5b1' },
  cmd: { icon: 'fileTerminal', color: '#9aa5b1' },
  // 配置
  yml: { icon: 'fileConfig', color: '#c97b84' },
  yaml: { icon: 'fileConfig', color: '#c97b84' },
  toml: { icon: 'fileConfig', color: '#b5927a' },
  ini: { icon: 'fileConfig', color: '#9aa5b1' },
  cfg: { icon: 'fileConfig', color: '#9aa5b1' },
  conf: { icon: 'fileConfig', color: '#9aa5b1' },
  env: { icon: 'fileConfig', color: '#d4b85e' },
  gitignore: { icon: 'fileConfig', color: '#d97a5b' },
  // 图片与媒体
  png: { icon: 'image', color: '#67b89c' },
  jpg: { icon: 'image', color: '#67b89c' },
  jpeg: { icon: 'image', color: '#67b89c' },
  gif: { icon: 'image', color: '#c985c9' },
  webp: { icon: 'image', color: '#67b89c' },
  bmp: { icon: 'image', color: '#67b89c' },
  ico: { icon: 'image', color: '#c9b45c' },
  mp3: { icon: 'fileMedia', color: '#d98a5f' },
  wav: { icon: 'fileMedia', color: '#d98a5f' },
  ogg: { icon: 'fileMedia', color: '#d98a5f' },
  mp4: { icon: 'fileMedia', color: '#8f84d9' },
  webm: { icon: 'fileMedia', color: '#8f84d9' },
  // 压缩包
  zip: { icon: 'fileArchive', color: '#c99f57' },
  gz: { icon: 'fileArchive', color: '#c99f57' },
  tar: { icon: 'fileArchive', color: '#c99f57' },
  rar: { icon: 'fileArchive', color: '#c99f57' },
  '7z': { icon: 'fileArchive', color: '#c99f57' },
};

const NAME_ICON_MAP = {
  dockerfile: { icon: 'fileConfig', color: '#58a6d8' },
  makefile: { icon: 'fileTerminal', color: '#c99457' },
  '.gitignore': { icon: 'fileConfig', color: '#d97a5b' },
  '.env': { icon: 'fileConfig', color: '#d4b85e' },
  'package.json': { icon: 'fileJson', color: '#78b86a' },
  'readme.md': { icon: 'fileMd', color: '#5b9cd9' },
};

export function getFileIcon(node, isOpen = false) {
  if (!node) return { icon: 'fileUnknown', color: '' };
  if (node.kind === 'dir') {
    return { icon: isOpen ? 'folderOpen' : 'folderClosed', color: '' };
  }
  const fullName = String(node.path || '').split('/').pop() || '';
  const lower = fullName.toLowerCase();
  if (NAME_ICON_MAP[lower]) return NAME_ICON_MAP[lower];
  const dot = lower.lastIndexOf('.');
  if (dot >= 0) {
    const ext = lower.slice(dot + 1);
    if (EXT_ICON_MAP[ext]) return EXT_ICON_MAP[ext];
  }
  if (node.mime?.startsWith('image/')) return { icon: 'image', color: '#67b89c' };
  return { icon: 'fileUnknown', color: '' };
}
