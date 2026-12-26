// 加载完整的 Monaco Editor（包含自带默认右键菜单：格式化文档、命令面板、重命名、速览、注释、折叠、查找替换、剪贴板等）及内置语言服务
import * as monaco from 'monaco-editor/esm/vs/editor/editor.main.js';
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import JsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker';
import CssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker';
import HtmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker';
import TsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker';

self.MonacoEnvironment = {
  getWorker(_, label) {
    if (label === 'json') return new JsonWorker();
    if (label === 'css' || label === 'scss' || label === 'less') return new CssWorker();
    if (label === 'html' || label === 'handlebars' || label === 'razor') return new HtmlWorker();
    if (label === 'typescript' || label === 'javascript') return new TsWorker();
    return new EditorWorker();
  },
};

// 与 LiteChat 整体配色一致的浅色/深色编辑器主题
monaco.editor.defineTheme('litechat-light', {
  base: 'vs',
  inherit: true,
  rules: [],
  colors: {
    'editor.background': '#f9fafb',
    'editor.foreground': '#141b20',
    'editorLineNumber.foreground': '#606f79',
    'editorLineNumber.activeForeground': '#141b20',
    'editor.lineHighlightBackground': '#e9eef1',
    'editor.selectionBackground': '#d9f2ed',
    'editor.inactiveSelectionBackground': '#e1e8eb',
    'editorCursor.foreground': '#007c68',
    'editorGutter.background': '#f9fafb',
    'editorWidget.background': '#ffffff',
    'editorWidget.border': '#dce2e6',
    'editorIndentGuide.background': '#dce2e6',
    'editorIndentGuide.activeBackground': '#c5cfd6',
  },
});

monaco.editor.defineTheme('litechat-dark', {
  base: 'vs-dark',
  inherit: true,
  rules: [],
  colors: {
    'editor.background': '#101215',
    'editor.foreground': '#eff3f6',
    'editorLineNumber.foreground': '#909ba7',
    'editorLineNumber.activeForeground': '#eff3f6',
    'editor.lineHighlightBackground': '#1d2126',
    'editor.selectionBackground': '#16332f',
    'editor.inactiveSelectionBackground': '#24292f',
    'editorCursor.foreground': '#65e4cb',
    'editorGutter.background': '#101215',
    'editorWidget.background': '#191c20',
    'editorWidget.border': '#272c32',
    'editorIndentGuide.background': '#272c32',
    'editorIndentGuide.activeBackground': '#373e46',
  },
});

export default monaco;
