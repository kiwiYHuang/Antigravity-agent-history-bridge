import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { scanHistory, readHistory } from './scanner.mjs';
import {
  buildBootstrapPrompt,
  formatContextMarkdown,
  importId,
  normalizedTitle,
  prepareTranscript,
} from './migration.mjs';
import {
  annotateTasksWithFolderStatus,
  cleanFsPath,
  getProjectsConfigDir,
  inspectFolderPlacement,
  readRegisteredProjects,
} from './projects.mjs';
import {
  executeImportBatch,
  getLsConnection,
  listAllActiveConversations,
  loadImportBatch,
  saveImportBatch,
} from './importer.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = {};
  for (const arg of argv) {
    if (arg.startsWith('--data_dir=')) out.dataDir = arg.slice('--data_dir='.length);
    else if (arg.startsWith('--html=')) out.htmlPath = arg.slice('--html='.length);
    else if (arg.startsWith('--import-batch=')) out.importBatchId = arg.slice('--import-batch='.length);
    else if (arg.startsWith('--batch=')) out.importBatchId = arg.slice('--batch='.length);
    else if (arg.startsWith('--projects_dir=')) out.projectsDir = arg.slice('--projects_dir='.length);
  }
  return out;
}

const cliArgs = parseArgs(process.argv.slice(2));
const PLUGIN_ROOT = process.env.PLUGIN_ROOT || resolve(__dirname, '..');
const DATA_DIR = cliArgs.dataDir || process.env.PLUGIN_DATA || join(PLUGIN_ROOT, '.data');
const PROJECTS_DIR = cliArgs.projectsDir || getProjectsConfigDir();
const APP_HTML_PATH = cliArgs.htmlPath || process.env.AHB_APP_HTML || join(PLUGIN_ROOT, 'dist', 'app.html');
const APP_URI = 'ui://agent-history-bridge/app.html';
const MAX_BATCH = 500;
const MAX_EXPORT_BYTES = 24 * 1024 * 1024;

function publicTask(task) {
  const {
    id,
    nativeId,
    source,
    title,
    subtitle,
    group,
    projectPath,
    groupKey,
    folderGroupKey,
    worktree,
    cwd,
    gitBranch,
    archived,
    hasMemory,
    memoryFileCount,
    updatedAt,
    bytes,
    tokens,
    messageCount,
    truncated,
    folderExists,
    folderPlacementStatus,
    resolvedFolderPath,
    resolvedProjectName,
    matchedProjectId,
  } = task;
  const effectivePath = projectPath || cwd || '';
  return {
    id,
    nativeId,
    source,
    title,
    subtitle,
    group,
    projectPath: effectivePath,
    groupKey: groupKey || JSON.stringify(['source-cwd', source, effectivePath || group || '']),
    folderGroupKey: folderGroupKey || `project:${effectivePath || group || 'no-workspace'}`,
    worktree,
    cwd,
    gitBranch,
    archived,
    hasMemory,
    memoryFileCount,
    updatedAt,
    bytes,
    tokens,
    messageCount,
    truncated,
    folderExists: Boolean(folderExists),
    folderPlacementStatus: folderPlacementStatus || (effectivePath ? 'missing-folder' : 'no-folder'),
    resolvedFolderPath: resolvedFolderPath || effectivePath,
    resolvedProjectName: resolvedProjectName || '',
    matchedProjectId: matchedProjectId || '',
  };
}

let catalog = null;
let scanningPromise = null;
const transcriptCache = new Map();

function cacheTranscript(id, detail) {
  transcriptCache.delete(id);
  transcriptCache.set(id, { at: Date.now(), detail });
  if (transcriptCache.size > 24) {
    const oldest = transcriptCache.keys().next().value;
    transcriptCache.delete(oldest);
  }
}

async function getTaskDetail(task, force = false) {
  const hit = !force && transcriptCache.get(task.id);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.detail;
  const detail = await readHistory(task);
  cacheTranscript(task.id, detail);
  return detail;
}

async function ensureCatalog(force = false, includeSubagents = false) {
  if (!catalog || force || catalog.includeSubagents !== includeSubagents) {
    if (!scanningPromise) {
      scanningPromise = (async () => {
        const { sources, tasks } = await scanHistory({ includeSubagents });
        await annotateTasksWithFolderStatus(tasks, PROJECTS_DIR);
        const byId = new Map(tasks.map(t => [t.id, t]));
        const sourceNames = new Map(sources.map(s => [s.id, s.name]));
        const response = {
          generation: randomUUID(),
          scannedAt: new Date().toISOString(),
          sources,
          tasks: tasks.map(publicTask),
          maxBatch: MAX_BATCH,
        };
        catalog = { response, byId, tasks, sourceNames, includeSubagents };
      })().finally(() => {
        scanningPromise = null;
      });
    }
    await scanningPromise;
  } else {
    await annotateTasksWithFolderStatus(catalog.tasks, PROJECTS_DIR);
    catalog.response = {
      ...catalog.response,
      tasks: catalog.tasks.map(publicTask),
    };
  }
  return catalog;
}

async function listAntigravityDestinations() {
  const registered = await readRegisteredProjects(PROJECTS_DIR);
  const registeredProjects = registered.projects.map(p => ({
    id: p.id,
    name: p.name,
    primaryPath: p.primaryPath,
    label: p.primaryPath ? `📁 ${p.name} (${p.primaryPath})` : `📁 ${p.name}`,
  }));

  const conn = getLsConnection();
  if (!conn) {
    return {
      directImportAvailable: false,
      currentProjectId: process.env.ANTIGRAVITY_PROJECT_ID || '',
      registeredProjects,
      projects: registeredProjects,
      conversations: [],
    };
  }

  try {
    const convs = await listAllActiveConversations(conn);
    const countsByPid = new Map();
    const cleanConvs = [];
    for (const c of convs) {
      const pid = c?.metadata?.projectId || 'outside-of-project';
      const title = c?.annotations?.title || c?.state?.summary || c?.id || 'Untitled';
      cleanConvs.push({
        id: c.id,
        projectId: pid,
        title: String(title).slice(0, 100),
        updateTime: c?.state?.updateTime || c?.metadata?.createTime || '',
      });
      countsByPid.set(pid, (countsByPid.get(pid) || 0) + 1);
    }

    const projects = registeredProjects.map(p => ({
      ...p,
      count: countsByPid.get(p.id) || 0,
      label: p.primaryPath
        ? `📁 ${p.name} (${countsByPid.get(p.id) || 0} 条 · ${p.primaryPath})`
        : `📁 ${p.name} (${countsByPid.get(p.id) || 0} 条)`,
    }));

    return {
      directImportAvailable: true,
      currentProjectId: process.env.ANTIGRAVITY_PROJECT_ID || '',
      registeredProjects,
      projects,
      conversations: cleanConvs,
    };
  } catch (err) {
    return {
      directImportAvailable: false,
      error: err.message,
      currentProjectId: process.env.ANTIGRAVITY_PROJECT_ID || '',
      registeredProjects,
      projects: registeredProjects,
      conversations: [],
    };
  }
}

async function saveSnapshot(snapshotId, payload) {
  const dir = join(DATA_DIR, 'snapshots');
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${snapshotId}.json`);
  await writeFile(file, JSON.stringify(payload), 'utf8');
  return file;
}

async function loadSnapshot(snapshotId) {
  if (!/^[0-9a-f-]{16,64}$/i.test(String(snapshotId || ''))) {
    throw new Error('Invalid snapshot_id');
  }
  const file = join(DATA_DIR, 'snapshots', `${snapshotId}.json`);
  const raw = await readFile(file, 'utf8');
  return JSON.parse(raw);
}

function paginateMessages(messages, { offset, limit = 80, search = '' } = {}) {
  let filtered = messages.map((m, index) => ({ ...m, index: index + 1 }));
  const needle = String(search || '').trim().toLowerCase();
  if (needle) {
    filtered = filtered.filter(m => m.text.toLowerCase().includes(needle));
  }
  const total = filtered.length;
  const pageSize = Math.max(1, Math.min(250, Number(limit) || 80));
  const resolvedOffset =
    offset === undefined || offset === null || offset < 0
      ? Math.max(0, total - pageSize)
      : Math.min(total, Math.max(0, Number(offset) || 0));
  const slice = filtered.slice(resolvedOffset, resolvedOffset + pageSize);
  return {
    totalMessages: messages.length,
    matchedMessages: total,
    offset: resolvedOffset,
    limit: pageSize,
    hasEarlier: resolvedOffset > 0,
    hasLater: resolvedOffset + slice.length < total,
    messages: slice,
  };
}

function findMatchingTask(cat, { session_id, query, source }) {
  if (session_id) {
    const exact =
      cat.byId.get(session_id) ||
      cat.tasks.find(
        t => t.nativeId === session_id || t.id.startsWith(session_id) || t.nativeId.startsWith(session_id)
      );
    if (exact) return exact;
  }
  const q = String(query || '').trim().toLowerCase();
  const pool = source ? cat.tasks.filter(t => t.source === source) : cat.tasks;
  if (!q) return pool[0] || null;
  return (
    pool.find(t => t.title.toLowerCase() === q) ||
    pool.find(t => t.title.toLowerCase().includes(q)) ||
    pool.find(t => `${t.group} ${t.projectPath} ${t.cwd} ${t.subtitle}`.toLowerCase().includes(q)) ||
    null
  );
}

async function buildTransferItems(cat, ids, { includeMemory = true, combine = false, customTitle = '' } = {}) {
  const validTasks = ids.map(id => cat.byId.get(id)).filter(Boolean);
  if (!validTasks.length) return [];

  const registered = await readRegisteredProjects(PROJECTS_DIR);

  if (combine && validTasks.length > 1) {
    const combinedMessages = [];
    const combinedMemDocs = [];
    const seenMemNames = new Set();
    const sourceSet = new Set();
    let anyTruncated = false;

    const ordered = [...validTasks].sort((a, b) => a.updatedAt - b.updatedAt);
    const placements = [];
    for (const task of ordered) {
      const detail = await getTaskDetail(task);
      const sName = cat.sourceNames.get(task.source) || task.source;
      sourceSet.add(sName);
      anyTruncated ||= Boolean(detail.truncated);
      placements.push(await inspectFolderPlacement(task.projectPath || task.cwd || '', registered));
      combinedMessages.push({
        role: 'user',
        text: `--- 【合并历史分段：${sName} · ${task.title} (${new Date(task.updatedAt).toLocaleString('zh-CN', { hour12: false })})】 ---`,
        ts: task.updatedAt,
      });
      combinedMessages.push(...detail.messages);
      if (includeMemory && detail.memoryDocs?.length) {
        for (const doc of detail.memoryDocs) {
          if (!seenMemNames.has(doc.name)) {
            seenMemNames.add(doc.name);
            combinedMemDocs.push(doc);
          }
        }
      }
    }

    const latest = ordered.at(-1);
    const chosenPlacement =
      [...placements].reverse().find(p => p.folderExists === true) ||
      placements.at(-1) ||
      (await inspectFolderPlacement('', registered));

    const mergedTitle = normalizedTitle(customTitle || `${latest.group || latest.title} (合并 ${ordered.length} 条历史)`);
    const sourceName = [...sourceSet].join(' + ');
    const snapshotId = importId('merged-snapshot', ordered.map(t => `${t.id}:${t.updatedAt}`).join('|'));
    const syntheticTask = {
      ...publicTask(latest),
      id: `merged-${snapshotId}`,
      title: mergedTitle,
      messageCount: combinedMessages.length,
      truncated: anyTruncated,
      folderExists: chosenPlacement.folderExists === true,
      folderPlacementStatus: chosenPlacement.status,
      resolvedFolderPath: chosenPlacement.folderPath,
      resolvedProjectName: chosenPlacement.projectName,
      matchedProjectId: chosenPlacement.projectId,
    };

    await saveSnapshot(snapshotId, {
      snapshotId,
      savedAt: new Date().toISOString(),
      sourceName,
      task: syntheticTask,
      truncated: anyTruncated,
      memoryIndex: '',
      memoryDocs: combinedMemDocs,
      messages: combinedMessages,
    });

    return [
      {
        id: syntheticTask.id,
        sourceIds: ordered.map(t => t.id),
        snapshotId,
        title: mergedTitle,
        source: latest.source,
        sourceName,
        group: latest.group,
        rawProjectPath: cleanFsPath(latest.projectPath || latest.cwd || ''),
        resolvedFolderPath: chosenPlacement.folderPath,
        folderExists: chosenPlacement.folderExists === true,
        folderPlacementStatus: chosenPlacement.status,
        resolvedProjectName: chosenPlacement.projectName,
        matchedProjectId: chosenPlacement.projectId,
        messageCount: combinedMessages.length,
        truncated: anyTruncated,
        contextMarkdown: formatContextMarkdown({
          task: syntheticTask,
          sourceName,
          messages: combinedMessages,
          truncated: anyTruncated,
          memoryDocs: combinedMemDocs,
        }),
        bootstrapPrompt: buildBootstrapPrompt({
          snapshotId,
          title: mergedTitle,
          sourceName,
          group: latest.group,
          messageCount: combinedMessages.length,
        }),
      },
    ];
  }

  const items = [];
  for (const task of validTasks) {
    const detail = await getTaskDetail(task);
    const sourceName = cat.sourceNames.get(task.source) || task.source;
    const placement = await inspectFolderPlacement(task.projectPath || task.cwd || '', registered);
    const pub = {
      ...publicTask(task),
      folderExists: placement.folderExists === true,
      folderPlacementStatus: placement.status,
      resolvedFolderPath: placement.folderPath,
      resolvedProjectName: placement.projectName,
      matchedProjectId: placement.projectId,
    };
    const snapshotId = importId('snapshot', `${task.id}:${task.updatedAt}:${detail.messages.length}`);
    const memoryDocs = includeMemory ? detail.memoryDocs || [] : [];
    await saveSnapshot(snapshotId, {
      snapshotId,
      savedAt: new Date().toISOString(),
      sourceName,
      task: pub,
      truncated: detail.truncated,
      memoryIndex: detail.memoryIndex || '',
      memoryDocs,
      messages: detail.messages,
    });
    items.push({
      id: pub.id,
      sourceIds: [pub.id],
      snapshotId,
      title: pub.title,
      source: pub.source,
      sourceName,
      group: pub.group,
      rawProjectPath: cleanFsPath(pub.projectPath || pub.cwd || ''),
      resolvedFolderPath: placement.folderPath,
      folderExists: placement.folderExists === true,
      folderPlacementStatus: placement.status,
      resolvedProjectName: placement.projectName,
      matchedProjectId: placement.projectId,
      messageCount: detail.messages.length,
      truncated: detail.truncated,
      contextMarkdown: formatContextMarkdown({
        task: pub,
        sourceName,
        messages: detail.messages,
        truncated: detail.truncated,
        memoryDocs,
      }),
      bootstrapPrompt: buildBootstrapPrompt({
        snapshotId,
        title: pub.title,
        sourceName,
        group: pub.group,
        messageCount: detail.messages.length,
      }),
    });
  }
  return items;
}

function buildBatchCommandAndPrompt(batch) {
  const launcherPath = join(PLUGIN_ROOT, 'bin', 'launcher.cjs');
  const nodeExe = process.execPath || 'node';
  const launcherCommand = `"${nodeExe}" "${launcherPath}" --import-batch="${batch.batchId}" --data_dir="${DATA_DIR}"`;

  const folderGroups = new Map();
  let fallbackCount = 0;
  for (const it of batch.items) {
    if (batch.targetMode === 'override' && batch.overrideProjectId) {
      const k = batch.overrideProjectId;
      folderGroups.set(k, (folderGroups.get(k) || 0) + 1);
    } else if (it.folderExists && it.resolvedFolderPath) {
      const label = it.resolvedProjectName || it.group || it.resolvedFolderPath;
      folderGroups.set(`📁 ${label}`, (folderGroups.get(`📁 ${label}`) || 0) + 1);
    } else {
      fallbackCount++;
    }
  }
  const destPreview = [
    ...[...folderGroups.entries()].map(([k, n]) => `${k} (${n}条)`),
    ...(fallbackCount ? [`普通 Conversations（原目录不存在, ${fallbackCount}条）`] : []),
  ].join('、');

  const agentPrompt = [
    `请立即通过 \`run_command\` 执行「Agent 历史接续」按项目文件夹批量导入（批次 ID: \`${batch.batchId}\`，共 ${batch.items.length} 条会话；目标归类：${destPreview || '自动按项目目录'}）：`,
    '```bash',
    launcherCommand,
    '```',
    '该命令会自动将原文件夹仍存在的会话归入对应 Antigravity 项目文件夹（必要时自动注册项目文件夹）并保留原始会话标题，仅在原文件夹已不存在时放入普通 Conversations。执行完成后请按项目文件夹简要汇报导入结果。',
  ].join('\n');

  return { launcherCommand, agentPrompt };
}

const INLINE_META = {
  ui: { resourceUri: APP_URI },
};

const PANE_AND_GLOBAL_META = {
  ui: { resourceUri: APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'global', title: 'Agent 历史接续' },
      { type: 'aux_pane', title: 'Agent 历史接续', hideFloatingComposer: true },
    ],
  },
};

const APP_ONLY_META = {
  ui: { visibility: ['app'] },
};

const TOOLS = [
  {
    name: 'open_history_bridge',
    title: 'Agent 历史接续',
    description:
      '打开「Agent 历史接续」工作台（可在左侧栏全屏、右侧辅助面板或对话内打开）：自动探测并扫描本机已安装的各类 coding agent（Claude Code、Codex、WorkBuddy、CodeBuddy、Antigravity、OpenCode、Pi）可读对话历史，支持搜索、完整对话气泡预览、按原项目文件夹自动归类导入到 Antigravity 左侧任务栏（原文件夹不存在时自动降级放入普通 Conversations）、附加到当前对话或导出 JSON。',
    inputSchema: {
      type: 'object',
      properties: {
        source: {
          type: 'string',
          description: '可选：默认筛选的来源（如 claude、codex、workbuddy、codebuddy、antigravity、opencode、pi）',
        },
        query: {
          type: 'string',
          description: '可选：默认搜索关键词（如项目名或会话标题）',
        },
      },
    },
    _meta: PANE_AND_GLOBAL_META,
  },
  {
    name: 'show_session_history',
    title: '展示历史会话对话记录',
    description:
      '在当前对话中直接内联渲染某个本机 Agent 历史会话的完整交互式对话气泡视图（User / Agent 逐轮消息、时间戳、全文搜索、向前/向后翻页、复制及上下文附加）。当用户希望查看之前的对话历史原文时调用此工具。',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '按会话标题、项目名或路径匹配（例如 "my-app"、"架构重构"）',
        },
        session_id: {
          type: 'string',
          description: '可选：精确会话 ID（扫描出的 task.id 或原始 UUID）',
        },
        source: {
          type: 'string',
          description: '可选：限定来源（claude / codex / workbuddy / codebuddy / antigravity / opencode / pi）',
        },
      },
    },
    _meta: INLINE_META,
  },
  {
    name: 'view_imported_history',
    title: '查看已导入的历史会话记录',
    description:
      '根据 snapshot_id 在对话内联渲染已导入会话的完整历史对话气泡视图，并返回结构化上下文供当前对话接续使用。',
    inputSchema: {
      type: 'object',
      properties: {
        snapshot_id: {
          type: 'string',
          description: '导入时生成的快照 ID',
        },
      },
      required: ['snapshot_id'],
    },
    _meta: INLINE_META,
  },
  {
    name: 'app_scan',
    title: 'Scan local agent histories',
    description: 'App-only tool to scan or refresh local agent conversation catalog.',
    inputSchema: {
      type: 'object',
      properties: {
        force: { type: 'boolean' },
        includeSubagents: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_get_transcript',
    title: 'Get paginated session transcript',
    description: 'App-only tool to fetch paginated messages and project memory for a session or snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        generation: { type: 'string' },
        id: { type: 'string' },
        snapshotId: { type: 'string' },
        offset: { type: 'number' },
        limit: { type: 'number' },
        search: { type: 'string' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_list_destinations',
    title: 'List Antigravity projects and conversations',
    description: 'App-only tool to query Antigravity project folders and ConversationService destinations.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_prepare_transfer',
    title: 'Prepare snapshots for transfer or context attachment',
    description: 'App-only tool to persist snapshots and build context/bootstrap payloads.',
    inputSchema: {
      type: 'object',
      properties: {
        generation: { type: 'string' },
        ids: { type: 'array', items: { type: 'string' } },
        includeMemory: { type: 'boolean' },
        combine: { type: 'boolean' },
        customTitle: { type: 'string' },
      },
      required: ['ids'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_prepare_import_batch',
    title: 'Prepare folder-aware batch import manifest',
    description: 'App-only tool to persist snapshots and prepare a folder-aware import batch.',
    inputSchema: {
      type: 'object',
      properties: {
        generation: { type: 'string' },
        ids: { type: 'array', items: { type: 'string' } },
        targetMode: { type: 'string' },
        overrideProjectId: { type: 'string' },
        combine: { type: 'boolean' },
        customTitle: { type: 'string' },
        includeMemory: { type: 'boolean' },
        seedHistoryView: { type: 'boolean' },
      },
      required: ['ids'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_get_batch_status',
    title: 'Get batch import execution status',
    description: 'App-only tool to poll status and per-folder results of an import batch.',
    inputSchema: {
      type: 'object',
      properties: {
        batchId: { type: 'string' },
      },
      required: ['batchId'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_import_conversations',
    title: 'Import selected tasks as Antigravity conversations',
    description: 'App-only tool to create conversations directly in Antigravity per project folder.',
    inputSchema: {
      type: 'object',
      properties: {
        generation: { type: 'string' },
        ids: { type: 'array', items: { type: 'string' } },
        targetMode: { type: 'string' },
        overrideProjectId: { type: 'string' },
        projectId: { type: 'string' },
        combine: { type: 'boolean' },
        customTitle: { type: 'string' },
        includeMemory: { type: 'boolean' },
        seedHistoryView: { type: 'boolean' },
      },
      required: ['ids'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_export_json',
    title: 'Export selected tasks to JSON',
    description: 'App-only tool to export selected readable histories as JSON.',
    inputSchema: {
      type: 'object',
      properties: {
        generation: { type: 'string' },
        ids: { type: 'array', items: { type: 'string' } },
      },
      required: ['ids'],
    },
    _meta: APP_ONLY_META,
  },
];

const server = new Server(
  { name: 'agent-history-bridge', version: '1.2.0' },
  { capabilities: { tools: {}, resources: {} } }
);

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: 'Agent 历史接续 UI',
      description: 'Interactive local coding-agent conversation history browser, transcript viewer, and folder-aware importer.',
      mimeType: 'text/html;profile=mcp-app',
      _meta: { ui: { prefersBorder: false } },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async req => {
  if (req.params.uri !== APP_URI) {
    throw new Error(`Unknown resource URI: ${req.params.uri}`);
  }
  const html = await readFile(APP_HTML_PATH, 'utf8');
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: html,
        _meta: { ui: { prefersBorder: false } },
      },
    ],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

server.setRequestHandler(CallToolRequestSchema, async req => {
  const { name, arguments: rawArgs } = req.params;
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};

  try {
    if (name === 'open_history_bridge') {
      const cat = await ensureCatalog(false, false);
      const destinations = await listAntigravityDestinations();
      const summaryLines = cat.response.sources
        .filter(s => s.count > 0)
        .map(s => `${s.name}: ${s.count} 条`)
        .join('，');
      return {
        content: [
          {
            type: 'text',
            text: `已打开「Agent 历史接续」工作台。当前扫描到本机可用 Agent 历史会话共 ${cat.response.tasks.length} 条（${summaryLines || '暂无可读记录'}）。导入时默认自动按原项目文件夹建项归类（文件夹不存在时放入普通 Conversations）。`,
          },
        ],
        structuredContent: {
          mode: 'bridge',
          initialSource: args.source || '',
          initialQuery: args.query || '',
          catalog: cat.response,
          destinations,
        },
      };
    }

    if (name === 'show_session_history') {
      const cat = await ensureCatalog(false, false);
      const task = findMatchingTask(cat, args);
      if (!task) {
        return {
          content: [
            {
              type: 'text',
              text: `未找到匹配的本机历史会话（query=${args.query || ''}, session_id=${args.session_id || ''}, source=${args.source || ''}）。已切换至历史浏览工作台。`,
            },
          ],
        structuredContent: {
            mode: 'bridge',
            initialSource: args.source || '',
            initialQuery: args.query || '',
            catalog: cat.response,
            destinations: await listAntigravityDestinations(),
          },
        };
      }
      const detail = await getTaskDetail(task);
      const page = paginateMessages(detail.messages, { limit: 80 });
      const sourceName = cat.sourceNames.get(task.source) || task.source;
      const recentPreview = prepareTranscript(detail.messages, { maxBytes: 24 * 1024, maxMessages: 12 });
      const textForModel = [
        `已在对话中渲染《${task.title}》的交互式历史对话卡片（来源：${sourceName}，项目：${task.group || '未分组'}，共 ${detail.messages.length} 条可读消息${detail.truncated ? '，超大文件已截取近期区段' : ''}）。`,
        `最近 ${recentPreview.messages.length} 条消息摘要：`,
        ...recentPreview.messages.map(m => `[${m.role}] ${m.text.slice(0, 600)}`),
      ].join('\n\n');

      return {
        content: [{ type: 'text', text: textForModel }],
        structuredContent: {
          mode: 'viewer',
          generation: cat.response.generation,
          sourceName,
          task: publicTask(task),
          truncated: detail.truncated,
          memoryDocs: (detail.memoryDocs || []).map(d => ({ name: d.name, size: d.content.length })),
          memoryIndex: detail.memoryIndex || '',
          page,
          siblings: cat.response.tasks
            .filter(t => t.folderGroupKey && t.folderGroupKey === task.folderGroupKey)
            .slice(0, 40),
        },
      };
    }

    if (name === 'view_imported_history') {
      const snap = await loadSnapshot(args.snapshot_id);
      const page = paginateMessages(snap.messages || [], { limit: 80 });
      const contextMd = formatContextMarkdown({
        task: snap.task,
        sourceName: snap.sourceName,
        messages: snap.messages || [],
        truncated: snap.truncated,
        memoryDocs: snap.memoryDocs || [],
      });
      return {
        content: [{ type: 'text', text: contextMd }],
        structuredContent: {
          mode: 'viewer',
          snapshotId: args.snapshot_id,
          sourceName: snap.sourceName,
          task: snap.task,
          truncated: Boolean(snap.truncated),
          memoryDocs: (snap.memoryDocs || []).map(d => ({ name: d.name, size: d.content.length })),
          memoryIndex: snap.memoryIndex || '',
          page,
        },
      };
    }

    if (name === 'app_scan') {
      const cat = await ensureCatalog(Boolean(args.force), Boolean(args.includeSubagents));
      const destinations = await listAntigravityDestinations();
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          ...cat.response,
          destinations,
        },
      };
    }

    if (name === 'app_get_transcript') {
      if (args.snapshotId) {
        const snap = await loadSnapshot(args.snapshotId);
        const page = paginateMessages(snap.messages || [], {
          offset: args.offset,
          limit: args.limit || 80,
          search: args.search || '',
        });
        return {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: {
            snapshotId: args.snapshotId,
            sourceName: snap.sourceName,
            task: snap.task,
            truncated: Boolean(snap.truncated),
            memoryIndex: snap.memoryIndex || '',
            memoryDocs: snap.memoryDocs || [],
            page,
          },
        };
      }
      const cat = await ensureCatalog(false, false);
      const task = cat.byId.get(args.id);
      if (!task) throw new Error('task-not-found');
      const detail = await getTaskDetail(task);
      const page = paginateMessages(detail.messages, {
        offset: args.offset,
        limit: args.limit || 80,
        search: args.search || '',
      });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          generation: cat.response.generation,
          sourceName: cat.sourceNames.get(task.source) || task.source,
          task: publicTask(task),
          truncated: Boolean(detail.truncated),
          memoryIndex: detail.memoryIndex || '',
          memoryDocs: (detail.memoryDocs || []).slice(0, 25),
          page,
        },
      };
    }

    if (name === 'app_list_destinations') {
      const destinations = await listAntigravityDestinations();
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: destinations,
      };
    }

    if (name === 'app_prepare_transfer') {
      const cat = await ensureCatalog(false, false);
      const ids = Array.isArray(args.ids) ? [...new Set(args.ids)] : [];
      if (!ids.length || ids.length > MAX_BATCH) throw new Error('batch-limit');
      const items = await buildTransferItems(cat, ids, {
        includeMemory: args.includeMemory !== false,
        combine: Boolean(args.combine),
        customTitle: args.customTitle || '',
      });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { items },
      };
    }

    if (name === 'app_prepare_import_batch') {
      const cat = await ensureCatalog(false, false);
      const ids = Array.isArray(args.ids) ? [...new Set(args.ids)] : [];
      if (!ids.length || ids.length > MAX_BATCH) throw new Error('batch-limit');

      const items = await buildTransferItems(cat, ids, {
        includeMemory: args.includeMemory !== false,
        combine: Boolean(args.combine),
        customTitle: args.customTitle || '',
      });

      const batchId = randomUUID();
      const targetMode = args.targetMode === 'override' ? 'override' : 'auto';
      const overrideProjectId = targetMode === 'override' ? String(args.overrideProjectId || '') : '';
      const batchItems = items.map(it => ({
        id: it.id,
        sourceIds: it.sourceIds,
        snapshotId: it.snapshotId,
        title: it.title,
        source: it.source,
        sourceName: it.sourceName,
        group: it.group,
        rawProjectPath: it.rawProjectPath,
        resolvedFolderPath: it.resolvedFolderPath,
        folderExists: it.folderExists,
        folderPlacementStatus: it.folderPlacementStatus,
        resolvedProjectName: it.resolvedProjectName,
        matchedProjectId: it.matchedProjectId,
        messageCount: it.messageCount,
        truncated: it.truncated,
      }));

      const batchPayload = {
        batchId,
        createdAt: new Date().toISOString(),
        status: 'pending',
        targetMode,
        overrideProjectId,
        combine: Boolean(args.combine),
        seedHistoryView: args.seedHistoryView !== false,
        items: batchItems,
        results: [],
      };
      await saveImportBatch(DATA_DIR, batchId, batchPayload);
      const { launcherCommand, agentPrompt } = buildBatchCommandAndPrompt(batchPayload);

      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          batchId,
          status: 'pending',
          targetMode,
          overrideProjectId,
          items: batchItems,
          launcherCommand,
          agentPrompt,
        },
      };
    }

    if (name === 'app_get_batch_status') {
      const batch = await loadImportBatch(DATA_DIR, args.batchId);
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          batchId: batch.batchId,
          status: batch.status || 'pending',
          completedAt: batch.completedAt || '',
          results: batch.results || [],
        },
      };
    }

    if (name === 'app_import_conversations') {
      const cat = await ensureCatalog(false, false);
      const ids = Array.isArray(args.ids) ? [...new Set(args.ids)] : [];
      if (!ids.length || ids.length > MAX_BATCH) throw new Error('batch-limit');
      const conn = getLsConnection();
      if (!conn) throw new Error('ls-connection-unavailable');

      const items = await buildTransferItems(cat, ids, {
        includeMemory: args.includeMemory !== false,
        combine: Boolean(args.combine),
        customTitle: args.customTitle || '',
      });

      const batchId = randomUUID();
      const legacyPid = args.projectId || '';
      const targetMode =
        args.targetMode === 'override' || (legacyPid && args.targetMode !== 'auto') ? 'override' : 'auto';
      const overrideProjectId = targetMode === 'override' ? String(args.overrideProjectId || legacyPid || '') : '';

      const batchPayload = {
        batchId,
        createdAt: new Date().toISOString(),
        status: 'pending',
        targetMode,
        overrideProjectId,
        combine: Boolean(args.combine),
        seedHistoryView: args.seedHistoryView !== false,
        items: items.map(it => ({
          id: it.id,
          sourceIds: it.sourceIds,
          snapshotId: it.snapshotId,
          title: it.title,
          source: it.source,
          sourceName: it.sourceName,
          group: it.group,
          rawProjectPath: it.rawProjectPath,
          resolvedFolderPath: it.resolvedFolderPath,
          folderExists: it.folderExists,
          folderPlacementStatus: it.folderPlacementStatus,
          resolvedProjectName: it.resolvedProjectName,
          matchedProjectId: it.matchedProjectId,
          messageCount: it.messageCount,
          truncated: it.truncated,
        })),
        results: [],
      };
      await saveImportBatch(DATA_DIR, batchId, batchPayload);
      const done = await executeImportBatch(batchPayload, {
        dataDir: DATA_DIR,
        projectsDir: PROJECTS_DIR,
        conn,
      });

      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          batchId,
          items: done.results,
        },
      };
    }

    if (name === 'app_export_json') {
      const cat = await ensureCatalog(false, false);
      const ids = Array.isArray(args.ids) ? [...new Set(args.ids)] : [];
      if (!ids.length || ids.length > MAX_BATCH) throw new Error('batch-limit');
      const exported = [];
      const failed = [];
      let size = 0;
      for (const id of ids) {
        const task = cat.byId.get(id);
        if (!task) {
          failed.push(id);
          continue;
        }
        try {
          const detail = await getTaskDetail(task);
          const item = {
            ...publicTask(task),
            messages: detail.messages,
            truncated: detail.truncated,
            ...(detail.memoryDocs?.length ? { memoryDocs: detail.memoryDocs } : {}),
          };
          size += Buffer.byteLength(JSON.stringify(item));
          if (size > MAX_EXPORT_BYTES) throw new Error('export-too-large');
          exported.push(item);
        } catch (err) {
          if (err.message === 'export-too-large') throw err;
          failed.push(task.title || id);
        }
      }
      const payload = {
        version: 1,
        format: 'dsh-agent-history-bridge',
        exportedAt: new Date().toISOString(),
        tasks: exported,
        failed,
      };
      const jsonText = JSON.stringify(payload, null, 2);
      const exportDir = join(DATA_DIR, 'exports');
      await mkdir(exportDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const fileName = `agent-history-${stamp}.json`;
      const filePath = join(exportDir, fileName);
      await writeFile(filePath, jsonText, 'utf8');
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          count: exported.length,
          failed,
          fileName,
          filePath,
          fileUri: `file://${filePath}`,
          jsonText,
        },
      };
    }

    throw new Error(`Unknown tool: ${name}`);
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: String(err?.message || err) }],
      structuredContent: { error: String(err?.message || err) },
    };
  }
});

if (cliArgs.importBatchId) {
  try {
    const batch = await loadImportBatch(DATA_DIR, cliArgs.importBatchId);
    const done = await executeImportBatch(batch, {
      dataDir: DATA_DIR,
      projectsDir: PROJECTS_DIR,
    });
    const summary = {
      batchId: done.batchId,
      total: done.results.length,
      imported: done.results.filter(r => r.status !== 'failed').length,
      failed: done.results.filter(r => r.status === 'failed').length,
      results: done.results.map(r => ({
        title: r.title,
        projectName: r.projectName,
        projectId: r.projectId,
        folderPath: r.folderPath,
        createdProject: Boolean(r.createdProject),
        placementReason: r.placementReason,
        conversationId: r.conversationId,
        status: r.status,
        reason: r.reason || '',
      })),
    };
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    process.exit(summary.failed && !summary.imported ? 1 : 0);
  } catch (err) {
    process.stderr.write(`agent-history-bridge batch import failed: ${err?.message || err}\n`);
    process.exit(1);
  }
} else {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
