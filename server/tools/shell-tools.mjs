import { requireExistingFile, requireExistingPath, resolveBatchExistingPaths } from './common.mjs';

async function handleRevealInExplorer(args, { shell }) {
  const check = await requireExistingPath(args.path, '文件或目录不存在', { shell });
  if (!check.ok) return check.error;
  const meta = await shell.revealInSystemExplorer(check.targetPath);
  return {
    content: [{ type: 'text', text: `已在资源管理器中定位显示：${check.targetPath}` }],
    structuredContent: { ok: true, path: check.targetPath, action: 'reveal', ...meta },
  };
}

async function handleOpenFolderInExplorer(args, { shell }) {
  const check = await requireExistingPath(args.path, '目录不存在', { shell, literalOnly: true });
  if (!check.ok) return check.error;
  const meta = await shell.openFolderInSystemExplorer(check.targetPath, {
    isDirectory: check.isDirectory,
  });
  return {
    content: [{ type: 'text', text: `已在资源管理器中打开目录：${check.targetPath}` }],
    structuredContent: { ok: true, path: check.targetPath, action: 'open_folder', ...meta },
  };
}

async function handleOpenInSystem(args, { shell }) {
  const check = await requireExistingPath(args.path, '文件或目录不存在', { shell, literalOnly: true });
  if (!check.ok) return check.error;
  const meta = await shell.openWithDefaultApp(check.targetPath);
  const openMsg = meta.mode === 'openas'
    ? `该文件未关联默认程序，已弹出系统「打开方式」：${check.targetPath}`
    : `已用系统默认程序打开：${check.targetPath}`;
  return {
    content: [{ type: 'text', text: openMsg }],
    structuredContent: { ok: true, path: check.targetPath, action: 'open', ...meta },
  };
}

async function handleOpenTerminal(args, { shell, stateStore }) {
  const check = await requireExistingPath(args.path, '路径不存在', { shell, literalOnly: true });
  if (!check.ok) return check.error;
  const appState = stateStore?.getState?.();
  const opts = { isDirectory: check.isDirectory };
  if (appState?.terminalApp && appState.terminalApp !== 'auto') {
    opts.terminalApp = appState.terminalApp;
  }
  if (appState?.wtMode && appState.wtMode !== 'new_tab') {
    opts.wtMode = appState.wtMode;
  }
  const meta = await shell.openTerminalInDir(check.targetPath, opts);
  return {
    content: [{ type: 'text', text: `已在终端打开目录：${meta.dir}` }],
    structuredContent: { ok: true, path: meta.dir, action: 'open_terminal', ...meta },
  };
}

async function handleCopyFileToClipboard(args, { shell }) {
  const check = await resolveBatchExistingPaths(args, { shell, literalOnly: true, skipBrokenLinks: true });
  if (!check.ok) return check.error;
  const cut = Boolean(args.cut);
  const meta = await shell.copyFilesToSystemClipboard(check.paths, { cut });
  const paths = meta.paths || check.paths;
  const count = meta.count || paths.length;
  const skipped = check.skipped + (meta.skipped || 0);
  const verb = cut ? '剪切' : '复制';
  const text = count > 1
    ? `已${verb} ${count} 个文件到剪贴板`
    : `已${verb}文件到剪贴板：${paths[0]}`;
  return {
    content: [{ type: 'text', text: skipped ? text + '，已跳过 ' + skipped + ' 个失效路径' : text }],
    structuredContent: {
      ok: true,
      ...meta,
      path: paths[0],
      paths,
      count,
      skipped,
      effect: cut ? 'move' : 'copy',
      action: 'copy_file',
    },
  };
}

async function handleShowProperties(args, { shell }) {
  const check = await requireExistingPath(args.path, '文件或目录不存在', { shell, literalOnly: true });
  if (!check.ok) return check.error;
  const meta = await shell.showFileProperties(check.targetPath);
  return {
    content: [{ type: 'text', text: `已弹出属性窗口：${check.targetPath}` }],
    structuredContent: { ok: true, path: check.targetPath, action: 'show_properties', ...meta },
  };
}

async function handleOpenInEditor(args, { shell, stateStore }) {
  const check = await requireExistingPath(args.path, '文件或目录不存在', { shell, literalOnly: true });
  if (!check.ok) return check.error;
  let line = Number.isInteger(args.line) && args.line > 0 ? args.line : null;
  if (!line && typeof args.location === 'string' && args.location.trim()) {
    const m = /^#?L?(\d+)/i.exec(args.location.trim());
    if (m) line = Number(m[1]);
  }
  const appState = stateStore?.getState?.();
  const editorApp = appState?.editorApp || 'auto';
  const meta = await shell.openInExternalEditor(check.targetPath, {
    editorApp,
    line,
    isDirectory: check.isDirectory,
  });
  return {
    content: [{ type: 'text', text: `已用 ${meta.label || '外部编辑器'} 打开：${check.targetPath}` }],
    structuredContent: { ok: true, path: check.targetPath, action: 'open_in_editor', ...meta },
  };
}

async function handleCompareFiles(args, { shell, stateStore }) {
  const leftCheck = await requireExistingFile(args.leftPath, { notFoundPrefix: '左侧文件不存在', shell });
  if (!leftCheck.ok) return leftCheck.error;
  const rightCheck = await requireExistingFile(args.rightPath, { notFoundPrefix: '右侧文件不存在', shell });
  if (!rightCheck.ok) return rightCheck.error;
  const appState = stateStore?.getState?.();
  const editorApp = appState?.editorApp || 'auto';
  const meta = await shell.compareTwoFiles(leftCheck.targetPath, rightCheck.targetPath, { editorApp });
  return {
    content: [{ type: 'text', text: `已用 ${meta.label || '外部对比工具'} 对比两个文件` }],
    structuredContent: {
      ok: true,
      leftPath: leftCheck.targetPath,
      rightPath: rightCheck.targetPath,
      action: 'compare_files',
      ...meta,
    },
  };
}

async function handleCopyTextToClipboard(args, { shell }) {
  const text = typeof args.text === 'string' ? args.text : '';
  const meta = await shell.copyTextToSystemClipboard(text);
  return {
    content: [{ type: 'text', text: '已复制到系统剪贴板' }],
    structuredContent: { ok: true, action: 'copy_text', ...meta },
  };
}

export const SHELL_TOOLS = [
  {
    schema: {
      name: 'reveal_in_explorer',
      title: '在资源管理器中定位显示',
      description: '调用 Windows Shell API（SHOpenFolderAndSelectItems）置顶高亮选中指定文件或目录。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件或目录绝对路径' },
        },
        required: ['path'],
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { visibility: ['model', 'app'] } },
    },
    handler: handleRevealInExplorer,
  },
  {
    schema: {
      name: 'open_folder_in_explorer',
      title: '在资源管理器中打开目录',
      description: '在 Windows 资源管理器中打开并置顶指定文件夹。',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleOpenFolderInExplorer,
  },
  {
    schema: {
      name: 'open_in_system',
      title: '用系统默认程序打开',
      description: '使用 Windows 默认程序打开文件（未关联时弹「打开方式」）。',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleOpenInSystem,
  },
  {
    schema: {
      name: 'open_terminal',
      title: '在指定目录打开终端',
      description: '在指定目录打开终端（优先 Windows Terminal，回退 PowerShell）。',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleOpenTerminal,
  },
  {
    schema: {
      name: 'copy_file_to_clipboard',
      title: '复制或剪切文件到系统剪贴板',
      description: '将一个或多个文件/目录写入 Windows CF_HDROP 文件剪贴板（支持复制与剪切 DropEffect）。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
          cut: { type: 'boolean' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleCopyFileToClipboard,
  },
  {
    schema: {
      name: 'show_properties',
      title: '查看系统文件属性',
      description: '调用 Windows 原生 SHObjectProperties 弹出文件或目录属性对话框。',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleShowProperties,
  },
  {
    schema: {
      name: 'open_in_editor',
      title: '用外部编辑器打开',
      description: '使用已安装的外部代码编辑器（VS Code / Cursor / Notepad++，无则回退默认程序）打开文件或目录，支持行号跳转。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          line: { type: 'integer' },
          location: { type: 'string' },
        },
        required: ['path'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleOpenInEditor,
  },
  {
    schema: {
      name: 'compare_files',
      title: '用外部对比工具对比两个文件',
      description: '调用本机 VS Code / Cursor / WinMerge / Beyond Compare 对比两个文件。',
      inputSchema: {
        type: 'object',
        properties: {
          leftPath: { type: 'string' },
          rightPath: { type: 'string' },
        },
        required: ['leftPath', 'rightPath'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleCompareFiles,
  },
  {
    schema: {
      name: 'copy_text_to_clipboard',
      title: '复制文本到系统剪贴板',
      description: '通过后端写入 Windows Unicode 剪贴板，作为 iframe 剪贴板兜底。',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleCopyTextToClipboard,
  },
];
