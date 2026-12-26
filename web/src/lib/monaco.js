import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js';
import 'monaco-editor/esm/vs/base/browser/ui/codicons/codiconStyles.js';
import 'monaco-editor/esm/vs/editor/contrib/find/browser/findController.js';
import 'monaco-editor/esm/vs/editor/contrib/folding/browser/folding.js';
import 'monaco-editor/esm/vs/editor/contrib/clipboard/browser/clipboard.js';
import 'monaco-editor/esm/vs/editor/contrib/contextmenu/browser/contextmenu.js';
import 'monaco-editor/esm/vs/editor/standalone/browser/quickAccess/standaloneGotoLineQuickAccess.js';
import 'monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/html/html.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/css/css.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/xml/xml.contribution.js';
import 'monaco-editor/esm/vs/language/json/monaco.contribution.js';
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import JsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker';

self.MonacoEnvironment = { getWorker: (_, label) => label === 'json' ? new JsonWorker() : new EditorWorker() };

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