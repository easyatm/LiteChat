// Monaco Editor 简体中文 NLS 本地化模块（通过 vite.config.js 替换 monaco-editor/esm/vs/nls.js）

const ZH_BY_KEY = {
  // 剪贴板与基础编辑
  miCut: '剪切(&&T)',
  miCopy: '复制(&&C)',
  miPaste: '粘贴(&&P)',
  miUndo: '撤消(&&U)',
  miRedo: '重做(&&R)',
  miSelectAll: '全选(&&S)',
  'actions.clipboard.cutLabel': '剪切',
  'actions.clipboard.copyLabel': '复制',
  'actions.clipboard.pasteLabel': '粘贴',
  'actions.clipboard.copyWithSyntaxHighlightingLabel': '连同语法高亮一起复制',
  'copy as': '复制为',

  // 格式化与代码操作
  'formatDocument.label': '格式化文档',
  'formatSelection.label': '格式化选定内容',
  'quickfix.trigger.label': '快速修复...',
  'refactor.label': '重构...',
  'source.label': '源代码操作...',
  'organizeImports.label': '整理导入',
  'autoFix.label': '自动修复...',
  'fixAll.label': '全部修复',
  codeAction: '显示代码操作',
  'codeAction.widget.id.quickfix': '快速修复',
  'codeAction.widget.id.extract': '提取',
  'codeAction.widget.id.inline': '内联',
  'codeAction.widget.id.convert': '重写',
  'codeAction.widget.id.move': '移动',
  'codeAction.widget.id.source': '源代码操作',
  'codeAction.widget.id.surround': '环绕',
  'codeAction.widget.id.more': '更多操作...',
  'editor.action.codeAction.noneMessage': '没有可用的代码操作',
  'editor.action.quickFix.noneMessage': '没有可用的代码操作',
  'editor.action.refactor.noneMessage': '没有可用的重构',
  'editor.action.source.noneMessage': '没有可用的源代码操作',
  'editor.action.organize.noneMessage': '没有可用的整理导入操作',
  'editor.action.autoFix.noneMessage': '没有可用的自动修复',
  'fixAll.noneMessage': '没有可用的全部修复操作',

  // 导航、符号、重命名与命令面板
  quickCommandActionLabel: '命令面板',
  quickCommandActionHelp: '显示并运行命令',
  gotoLineActionLabel: '转到行/列...',
  quickOutlineActionLabel: '转到符号...',
  quickOutlineByCategoryActionLabel: '按类别转到符号...',
  helpQuickAccess: '显示所有快速访问提供程序',
  inspectTokens: '开发人员：检查标记',
  toggleHighContrast: '切换高对比度主题',
  'changeAll.label': '更改所有匹配项',
  'rename.label': '重命名符号',
  'actions.goToDecl.label': '转到定义',
  'actions.goToDeclaration.label': '转到声明',
  'actions.goToDeclToSide.label': '在侧边打开定义',
  'actions.goToImplementation.label': '转到实现',
  'actions.goToTypeDefinition.label': '转到类型定义',
  'actions.previewDecl.label': '查看定义',
  'actions.peekDecl.label': '查看声明',
  'actions.peekImplementation.label': '查看实现',
  'actions.peekTypeDefinition.label': '查看类型定义',
  'goToReferences.label': '转到引用',
  'references.action.label': '查看引用',
  'peek.submenu': '速览',
  'def.title': '定义',
  'decl.title': '声明',
  'impl.title': '实现',
  'ref.title': '引用',
  'typedef.title': '类型定义',
  'generic.title': '位置',
  'generic.noResults': '未找到定义',
  'decl.generic.noResults': '未找到声明',
  'goToImplementation.generic.noResults': '未找到实现',
  'goToTypeDefinition.generic.noResults': '未找到类型定义',
  'references.noGeneric': '未找到引用',
  'label.generic': '转到任意符号',
  'label.noResults': '无结果',
  'rename.failed': '重命名计算编辑失败',
  'rename.failedApply': '重命名应用编辑失败',
  cancelRenameSuggestionsButton: '取消',

  // 查找与替换
  startFindAction: '查找',
  startReplace: '替换',
  startFindWithSelectionAction: '使用选中内容查找',
  startFindWithArgsAction: '带参数查找',
  findNextMatchAction: '查找下一个',
  findPreviousMatchAction: '查找上一个',
  nextSelectionMatchFindAction: '查找下一个选中项',
  previousSelectionMatchFindAction: '查找上一个选中项',
  'label.find': '查找',
  'label.findDialog': '查找 / 替换',
  'label.replace': '替换',
  'label.closeButton': '关闭',
  'label.nextMatchButton': '下一个匹配项',
  'label.previousMatchButton': '上一个匹配项',
  'label.replaceButton': '替换',
  'label.replaceAllButton': '全部替换',
  'label.toggleReplaceButton': '切换替换',
  'label.toggleSelectionFind': '在选定内容中查找',
  'placeholder.find': '查找',
  'placeholder.replace': '替换',
  'label.matchesLocation': '第 {0} 项，共 {1} 项',
  'findMatchAction.goToMatch': '转到匹配项...',
  'findMatchAction.noResults': '无匹配项，请尝试其他关键字。',

  // 注释、行操作、多光标与大小写转换
  'comment.line': '切换行注释',
  'comment.block': '切换块注释',
  'comment.line.add': '添加行注释',
  'comment.line.remove': '删除行注释',
  'lines.copyUp': '向上复制行',
  'lines.copyDown': '向下复制行',
  'lines.moveUp': '向上移动行',
  'lines.moveDown': '向下移动行',
  'lines.delete': '删除行',
  'lines.insertBefore': '在上面插入行',
  'lines.insertAfter': '在下面插入行',
  'lines.indent': '增加行缩进',
  'lines.outdent': '减少行缩进',
  'lines.joinLines': '合并行',
  'lines.sortAscending': '按升序排列行',
  'lines.sortDescending': '按降序排列行',
  'lines.trimTrailingWhitespace': '裁剪尾随空格',
  'lines.deleteDuplicates': '删除重复行',
  duplicateSelection: '复制所选内容',
  addSelectionToNextFindMatch: '将下一个查找匹配项添加到选择',
  addSelectionToPreviousFindMatch: '将上一个查找匹配项添加到选择',
  moveSelectionToNextFindMatch: '将上一个选择移动到下一个查找匹配项',
  moveSelectionToPreviousFindMatch: '将上一个选择移动到上一个查找匹配项',
  selectAllOccurrencesOfFindMatch: '选择所有查找匹配项',
  'mutlicursor.insertAbove': '在上面添加光标',
  'mutlicursor.insertBelow': '在下面添加光标',
  'mutlicursor.insertAtEndOfEachLineSelected': '在行尾添加光标',
  'mutlicursor.addCursorsToBottom': '在底部添加光标',
  'mutlicursor.addCursorsToTop': '在顶部添加光标',
  'editor.transformToUppercase': '转换为大写',
  'editor.transformToLowercase': '转换为小写',
  'editor.transformToTitlecase': '转换为首字母大写',
  'editor.transformToCamelcase': '转换为驼峰命名',
  'editor.transformToPascalcase': '转换为帕斯卡命名',
  'editor.transformToSnakecase': '转换为蛇形命名',
  'editor.transformToKebabcase': '转换为短横线命名',
  'editor.transpose': '转置光标周围的字符',

  // 折叠与缩略图
  'foldAction.label': '折叠',
  'unfoldAction.label': '展开',
  'foldAllAction.label': '全部折叠',
  'unfoldAllAction.label': '全部展开',
  'toggleFoldAction.label': '切换折叠',
  'foldRecursivelyAction.label': '递归折叠',
  'unFoldRecursivelyAction.label': '递归展开',
  'toggleFoldRecursivelyAction.label': '递归切换折叠',
  'foldAllBlockComments.label': '折叠所有块注释',
  'foldAllMarkerRegions.label': '折叠所有区域',
  'unfoldAllMarkerRegions.label': '展开所有区域',
  'foldAllExcept.label': '折叠除所选内容外的所有项',
  'unfoldAllExcept.label': '展开除所选内容外的所有项',
  'gotoParentFold.label': '转到父级折叠',
  'gotoNextFold.label': '转到下一个折叠范围',
  'gotoPreviousFold.label': '转到上一个折叠范围',
  'createManualFoldRange.label': '从选定内容创建折叠范围',
  'removeManualFoldingRanges.label': '移除手动折叠范围',
  'action.showContextMenu.label': '显示编辑器上下文菜单',
  'context.minimap.minimap': '缩略图',
  'context.minimap.renderCharacters': '渲染字符',
  'context.minimap.size': '垂直大小',
  'context.minimap.size.proportional': '按比例',
  'context.minimap.size.fill': '填充',
  'context.minimap.size.fit': '适应',
  'context.minimap.slider': '滑块',
  'context.minimap.slider.mouseover': '悬停时显示',
  'context.minimap.slider.always': '始终显示',

  // 其它常用提示
  editorViewAccessibleLabel: '编辑器内容',
  'aria.result.0': '未找到结果',
  'find.noResults': '无结果',
};

const ZH_BY_TEXT = {
  'Cut': '剪切',
  'Cu&&t': '剪切(&&T)',
  'Copy': '复制',
  '&&Copy': '复制(&&C)',
  'Paste': '粘贴',
  '&&Paste': '粘贴(&&P)',
  'Undo': '撤消',
  'Redo': '重做',
  'Select All': '全选',
  'Format Document': '格式化文档',
  'Format Selection': '格式化选定内容',
  'Command Palette': '命令面板',
  'Change All Occurrences': '更改所有匹配项',
  'Rename Symbol': '重命名符号',
  'Go to Definition': '转到定义',
  'Go to Declaration': '转到声明',
  'Go to Implementations': '转到实现',
  'Go to Type Definition': '转到类型定义',
  'Go to References': '转到引用',
  'Go to Symbol...': '转到符号...',
  'Go to Line/Column...': '转到行/列...',
  'Peek Definition': '查看定义',
  'Peek Declaration': '查看声明',
  'Peek Implementations': '查看实现',
  'Peek Type Definition': '查看类型定义',
  'Peek References': '查看引用',
  'Peek': '速览',
  'Toggle Line Comment': '切换行注释',
  'Toggle Block Comment': '切换块注释',
  'Find': '查找',
  'Replace': '替换',
  'Quick Fix...': '快速修复...',
  'Refactor...': '重构...',
  'Source Action...': '源代码操作...',
  'Organize Imports': '整理导入',
  'Copy With Syntax Highlighting': '连同语法高亮一起复制',
  'Copy As': '复制为',
  'Close': '关闭',
  'Cancel': '取消',
  'No results': '无结果',
  'No Results': '无结果',
  'Cannot edit in read-only editor': '无法在只读编辑器中编辑',
  'Show Editor Context Menu': '显示编辑器上下文菜单',
};

export function getNLSMessages() {
  return undefined;
}

export function getNLSLanguage() {
  return 'zh-cn';
}

function formatMessage(message, args) {
  if (!args || args.length === 0) return message;
  return String(message).replace(/\{(\d+)\}/g, (match, indexStr) => {
    const idx = Number(indexStr);
    const arg = args[idx];
    if (typeof arg === 'string') return arg;
    if (typeof arg === 'number' || typeof arg === 'boolean' || arg === undefined || arg === null) {
      return String(arg);
    }
    return match;
  });
}

function translate(data, originalMessage) {
  const key = typeof data === 'string' ? data : (data && typeof data === 'object' ? data.key : null);
  if (key && ZH_BY_KEY[key]) return ZH_BY_KEY[key];
  if (typeof originalMessage === 'string' && ZH_BY_TEXT[originalMessage]) return ZH_BY_TEXT[originalMessage];
  return originalMessage;
}

export function localize(data, message, ...args) {
  return formatMessage(translate(data, message), args);
}

export function localize2(data, originalMessage, ...args) {
  const translated = translate(data, originalMessage);
  const value = formatMessage(translated, args);
  return {
    value,
    original: translated === originalMessage ? value : formatMessage(originalMessage, args),
  };
}
