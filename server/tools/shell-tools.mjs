import { requireExistingPath, resolveBatchExistingPaths } from './common.mjs';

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
  const meta = await shell.copyFilesToSystemClipboard(check.paths);
  const paths = meta.paths || check.paths;
  const count = meta.count || paths.length;
  const skipped = check.skipped + (meta.skipped || 0);
  const text = count > 1
    ? `已复制 ${count} 个文件到剪贴板`
    : `已复制文件到剪贴板：${paths[0]}`;
  return {
    content: [{ type: 'text', text: skipped ? text + '，已跳过 ' + skipped + ' 个失效路径' : text }],
    structuredContent: {
      ok: true,
      ...meta,
      path: paths[0],
      paths,
      count,
      skipped,
      action: 'copy_file',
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
      title: '复制文件到系统剪贴板',
      description: '将一个或多个文件/目录写入 Windows CF_HDROP 文件剪贴板。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleCopyFileToClipboard,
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
