import { getRemoteProbeTimeoutMs, resolveExplicitPath } from '../fs-browse.mjs';
import {
  buildInlineItems,
  collectInlineArtifactItems,
  readInlineDirectory,
} from '../inline-card.mjs';
import { GitError, annotateItemsWithGit, readGitDiff } from '../git.mjs';
import {
  INLINE_URI,
  clearRemoteNegativeCache,
  dedupePaths,
  inspectFilePathAsync,
  mapWithConcurrency,
} from '../paths.mjs';
import { REMOTE_ACTION_TIMEOUT_MS, REMOTE_PROBE_TIMEOUT_MS, errorResult, formatMissingNotice, resolveDrivesForPaths } from './common.mjs';

async function handleShowFilesInline(args, { stateStore, shell }) {
  shell.warmUp();
  const pathCandidates = [
    args.baseDir,
    args.directory,
    args.git,
    ...(Array.isArray(args.items) ? args.items : []),
    ...(Array.isArray(args.paths) ? args.paths : []),
  ];
  const knownDrives = await resolveDrivesForPaths(pathCandidates, shell);
  const inlineData = await buildInlineItems(args, stateStore, {
    knownDrives,
    remoteTimeoutMs: REMOTE_PROBE_TIMEOUT_MS,
  });
  if (inlineData?.error) {
    return errorResult(inlineData.error);
  }
  const missingItems = inlineData.items.filter(
    (it) => !it.exists && (!it.status || it.status.key !== 'deleted')
  );
  const limitCap = 200;
  const truncatedNotice = inlineData.omittedCount > 0
    ? inlineData.sourceMode === 'directory' && Number.isInteger(inlineData.totalCount)
      ? `（目录共 ${inlineData.totalCount} 项，已达 ${limitCap} 项上限，另省略 ${inlineData.omittedCount} 项）`
      : `（已达 ${limitCap} 项上限，另省略 ${inlineData.omittedCount} 项）`
    : inlineData.truncated
      ? `（输入项过多已截断，仅展示前 ${limitCap} 项内去重结果）`
      : '';
  const missingNotice = formatMissingNotice(missingItems, '路径');
  const gitNotice = inlineData.sourceMode === 'git' && inlineData.items.length === 0 ? '（没有 git 改动）' : '';

  return {
    content: [
      {
        type: 'text',
        text: `已在消息中展示 ${inlineData.items.length} 个文件（${inlineData.title}）。${gitNotice}${truncatedNotice}${missingNotice}（卡片已渲染，如无新增说明请直接结束回复、勿补话；若触发 enter_plan_mode 切回计划模式直接收口，末尾按原参数补调一次）`,
      },
    ],
    structuredContent: inlineData,
  };
}

async function refreshInlineFiles({ paths, directory, mode, git, gitBase }, { shell, stateStore } = {}) {
  if (mode === 'git') {
    const knownDrives = await resolveDrivesForPaths([git], shell);
    const data = await buildInlineItems({ git, gitBase }, stateStore, {
      knownDrives,
      remoteTimeoutMs: REMOTE_PROBE_TIMEOUT_MS,
      directoryTimeoutMs: REMOTE_ACTION_TIMEOUT_MS,
    });
    return {
      content: [{ type: 'text', text: `已重新读取 git 改动（共 ${data.items.length} 项）` }],
      structuredContent: {
        mode: 'git',
        sourceDir: data.sourceDir,
        items: data.items,
        git: data.git,
        totalCount: data.totalCount,
        ...(data.truncated ? { truncated: true } : {}),
        ...(data.omittedCount > 0 ? { omittedCount: data.omittedCount } : {}),
      },
    };
  }
  if (mode === 'artifacts') {
    const recent = await collectInlineArtifactItems({ forceRefresh: true, limit: 30 });
    return {
      content: [{ type: 'text', text: `已重新扫描最近产出（共 ${recent.items.length} 项）` }],
      structuredContent: {
        mode: 'artifacts',
        sourceDir: recent.brainDir,
        items: recent.items,
      },
    };
  }
  if (typeof directory === 'string' && directory.trim()) {
    const knownDrives = await resolveDrivesForPaths([directory], shell);
    const { dirPath } = await resolveExplicitPath(directory, {
      knownDrives,
      remoteTimeoutMs: REMOTE_ACTION_TIMEOUT_MS,
      bypassRemoteCache: true,
    });
    const { listing, items, omittedCount } = await readInlineDirectory(dirPath, stateStore, {
      knownDrives,
      remoteTimeoutMs: REMOTE_ACTION_TIMEOUT_MS,
      bypassRemoteCache: true,
    });
    const truncText = omittedCount > 0 ? `（共 ${listing.totalCount} 项，已截断省略 ${omittedCount} 项）` : '';
    return {
      content: [{ type: 'text', text: `已重新扫描目录（共 ${items.length} 项）${truncText}` }],
      structuredContent: {
        mode: 'directory',
        sourceDir: listing.currentPath,
        items,
        ...(listing.truncated ? { truncated: true, totalCount: listing.totalCount } : {}),
        ...(omittedCount > 0 ? { omittedCount } : {}),
      },
    };
  }
  const deduped = dedupePaths(paths, 200);
  const knownDrives = await resolveDrivesForPaths(deduped, shell);
  clearRemoteNegativeCache(deduped);
  const items = await mapWithConcurrency(deduped, 16, (p) => {
    const timeoutMs = getRemoteProbeTimeoutMs(p, knownDrives, REMOTE_ACTION_TIMEOUT_MS);
    return inspectFilePathAsync(p, { timeoutMs });
  });
  await annotateItemsWithGit(items, {
    base: typeof gitBase === 'string' ? gitBase.trim() : '',
    knownDrives,
    remoteTimeoutMs: REMOTE_ACTION_TIMEOUT_MS,
  });
  return {
    content: [{ type: 'text', text: `已刷新 ${items.length} 项文件信息` }],
    structuredContent: { items },
  };
}

export const INLINE_TOOLS = [
  {
    schema: {
      name: 'show_files_inline',
      title: '消息内嵌文件卡片',
      description: '在当前调用位置渲染可交互文件列表卡片（双击定位/侧栏预览/右键菜单/批量复制）。必须在同一条回复先输出完整最终汇报正文再调用，禁止空正文提前调用。',
      inputSchema: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: '绝对或相对 baseDir 的路径列表',
          },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', description: '绝对或相对 baseDir 的路径' },
                line: { type: 'integer', description: '可选起始行号，也可在路径末尾写 #L10-L25' },
                status: { type: 'string', description: 'added/modified/deleted/renamed/generated/exported 或短标签' },
                note: { type: 'string', description: '简短备注' },
              },
              required: ['path'],
            },
            description: '带状态标签和备注的富条目列表（可与 paths 混用）',
          },
          baseDir: { type: 'string', description: '解析相对路径的基准目录' },
          directory: { type: 'string', description: '未传 paths/items 时列出该目录；均不传则列出最近产出' },
          git: { type: 'string', description: '未传 paths/items 时列出该仓库或子目录的 git 改动' },
          gitBase: { type: 'string', description: '可选 git 比较基准，如 HEAD~3、main...HEAD；不传则看工作区' },
          title: { type: 'string', description: '卡片标题' },
          maxVisible: { type: 'integer', description: '折叠默认条数（默认 5）' },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: INLINE_URI } },
    },
    handler: handleShowFilesInline,
  },
  {
    schema: {
      name: 'refresh_inline_files',
      title: '刷新文件卡片',
      description: '重新读取卡片内路径的文件信息。',
      inputSchema: {
        type: 'object',
        properties: {
          paths: { type: 'array', items: { type: 'string' } },
          directory: { type: 'string' },
          mode: { type: 'string', enum: ['artifacts', 'git'] },
          git: { type: 'string' },
          gitBase: { type: 'string' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: refreshInlineFiles,
  },
  {
    schema: {
      name: 'get_git_diff',
      title: '读取 git 差异',
      description: '读取卡片内单个文件的 git 差异。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          oldPath: { type: 'string' },
          base: { type: 'string' },
        },
        required: ['path'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleGetGitDiff,
  },
];

async function handleGetGitDiff({ path: targetPath, oldPath, base } = {}, { shell } = {}) {
  try {
    const knownDrives = await resolveDrivesForPaths([targetPath, oldPath], shell);
    const diff = await readGitDiff({
      path: targetPath,
      oldPath: typeof oldPath === 'string' ? oldPath : '',
      base: typeof base === 'string' ? base.trim() : '',
      knownDrives,
      remoteTimeoutMs: REMOTE_ACTION_TIMEOUT_MS,
    });
    const added = diff.sections.reduce((sum, s) => sum + s.added, 0);
    const deleted = diff.sections.reduce((sum, s) => sum + s.deleted, 0);
    return {
      content: [{ type: 'text', text: diff.clean ? `${diff.rel} 没有 git 改动` : `${diff.rel}：+${added} -${deleted}` }],
      structuredContent: diff,
    };
  } catch (err) {
    if (err instanceof GitError) return errorResult(err.message);
    throw err;
  }
}
