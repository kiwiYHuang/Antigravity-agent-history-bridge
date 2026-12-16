import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Agent 历史接续', version: '1.2.0' }, {});

const SOURCE_NAMES = {
  claude: 'Claude Code',
  codex: 'Codex',
  workbuddy: 'WorkBuddy',
  codebuddy: 'CodeBuddy',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  pi: 'Pi',
};

const state = {
  connected: false,
  mode: 'bridge', // 'bridge' | 'viewer'
  loading: true,
  busy: '',
  error: '',
  notice: '',
  catalog: null,
  destinations: null,
  sourceFilter: '', // '' = All Agents, or source id
  groupByFolder: false,
  query: '',
  selected: new Set(),
  openGroups: {},
  groupLimits: {},
  includeMemory: true,
  importMode: 'separate', // 'separate' | 'combine'
  customMergedTitle: '',
  destinationSelection: 'auto', // 'auto' | 'outside-of-project' | '<projectId>'
  seedHistoryView: true,
  importResults: [],
  pendingBatchId: '',
  lastLauncherCmd: '',
  viewer: null,
  hostCaps: {},
};

let pollTimer = null;

const rootEl = document.getElementById('app');

const fmtNum = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });
const approxTokens = n => (Number.isFinite(n) && n > 0 ? `≈${fmtNum.format(n)} tok` : '—');
const fmtBytes = n => {
  if (!Number.isFinite(n) || n <= 0) return '';
  return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MiB` : `${Math.max(1, Math.round(n / 1024))} KiB`;
};
const fmtDate = ts => {
  if (!ts) return '';
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
};
const fmtFullTime = ts => {
  if (!ts) return '';
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  return d.toLocaleString('zh-CN', { hour12: false });
};

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sourceLabel(src) {
  const fromCat = state.catalog?.sources?.find(s => s.id === src)?.name;
  return fromCat || SOURCE_NAMES[src] || src;
}

function sourceBadgeHtml(src, countSuffix = '') {
  const safe = ['claude', 'codex', 'workbuddy', 'codebuddy', 'antigravity', 'opencode', 'pi'].includes(src)
    ? src
    : 'other';
  const short =
    src === 'claude'
      ? 'Claude'
      : src === 'codex'
        ? 'Codex'
        : src === 'workbuddy'
          ? 'WorkBuddy'
          : src === 'codebuddy'
            ? 'CodeBuddy'
            : src === 'antigravity'
              ? 'Antigravity'
              : src === 'opencode'
                ? 'OpenCode'
                : src === 'pi'
                  ? 'Pi'
                  : src;
  return `<span class="ahb-src-badge ahb-badge-${safe}">${esc(short)}${countSuffix ? ` ${esc(countSuffix)}` : ''}</span>`;
}

function folderPlacementBadgeHtml(taskOrGroup) {
  const status = taskOrGroup?.folderPlacementStatus || '';
  const pName = taskOrGroup?.resolvedProjectName || taskOrGroup?.title || taskOrGroup?.group || '';
  if (status === 'existing-project') {
    return `<span class="ahb-mini-pill ahb-pill-ok" title="本地目录存在，导入时直接归入已有项目 📁 ${esc(pName)}">✓ 归入 📁 ${esc(pName)}</span>`;
  }
  if (status === 'auto-create-project' || taskOrGroup?.folderExists) {
    return `<span class="ahb-mini-pill ahb-pill-ok" title="本地目录存在，导入时自动创建并归入项目文件夹 📁 ${esc(pName)}">✓ 按目录放 📁 ${esc(pName)}</span>`;
  }
  if (status === 'missing-folder' || taskOrGroup?.projectPath) {
    return `<span class="ahb-mini-pill ahb-pill-warn" title="原项目文件夹已不存在，导入时将放入普通 Conversations">⚠️ 目录不存在 → Conversations</span>`;
  }
  return `<span class="ahb-mini-pill" title="原记录未绑定目录，导入时放入普通 Conversations">无目录 → Conversations</span>`;
}

function renderMessageHtml(rawText, highlight = '') {
  const text = String(rawText ?? '');
  const parts = text.split(/(```[\s\S]*?```)/g);
  const needle = highlight.trim();
  const markText = s => {
    let out = esc(s);
    out = out.replace(/`([^`\n]{1,160})`/g, '<code class="ahb-icode">$1</code>');
    out = out.replace(/\*\*([^*\n]{1,160})\*\*/g, '<strong>$1</strong>');
    if (needle) {
      const safeNeedle = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      try {
        const re = new RegExp(`(${esc(safeNeedle)})`, 'gi');
        out = out.replace(re, '<mark class="ahb-hl">$1</mark>');
      } catch {
        /* ignore */
      }
    }
    return out;
  };

  return parts
    .map(part => {
      if (part.startsWith('```') && part.endsWith('```')) {
        const inner = part.slice(3, -3);
        const nl = inner.indexOf('\n');
        const lang = nl !== -1 ? inner.slice(0, nl).trim() : '';
        const code = nl !== -1 ? inner.slice(nl + 1) : inner;
        return `<pre class="ahb-pre">${lang ? `<span class="ahb-code-lang">${esc(lang)}</span>` : ''}<code>${esc(code)}</code></pre>`;
      }
      return `<div class="ahb-prose">${markText(part)}</div>`;
    })
    .join('');
}

async function callServer(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) {
    const msg = res?.structuredContent?.error || res?.content?.[0]?.text || '操作失败';
    throw new Error(msg);
  }
  return res?.structuredContent || {};
}

async function copyText(text, okNotice = '已复制到剪贴板') {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  if (okNotice) {
    state.notice = okNotice;
    render();
  }
}

function stopBatchPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startBatchPolling(batchId) {
  stopBatchPolling();
  let attempts = 0;
  pollTimer = setInterval(async () => {
    attempts++;
    if (attempts > 60 || state.pendingBatchId !== batchId) {
      stopBatchPolling();
      return;
    }
    try {
      const statusRes = await callServer('app_get_batch_status', { batchId });
      if (statusRes.status === 'completed' && Array.isArray(statusRes.results)) {
        stopBatchPolling();
        state.pendingBatchId = '';
        state.importResults = statusRes.results;
        const okCount = statusRes.results.filter(r => r.status !== 'failed').length;
        const folderSet = new Set(
          statusRes.results
            .filter(r => r.status !== 'failed')
            .map(r => (r.projectId === 'outside-of-project' ? 'Conversations' : `📁 ${r.projectName}`))
        );
        state.notice = `已完成按项目文件夹导入：共成功创建 ${okCount} 条会话（归入 ${[...folderSet].join('、')}）！`;
        try {
          const refreshed = await callServer('app_scan', { force: false });
          if (refreshed.tasks) {
            state.catalog = {
              generation: refreshed.generation,
              scannedAt: refreshed.scannedAt,
              sources: refreshed.sources || [],
              tasks: refreshed.tasks || [],
              maxBatch: refreshed.maxBatch || 500,
            };
          }
          if (refreshed.destinations) state.destinations = refreshed.destinations;
        } catch {
          /* ignore */
        }
        render();
      }
    } catch {
      /* ignore transient poll errors */
    }
  }, 1500);
}

async function doScan(force = false) {
  if (state.busy) return;
  state.busy = 'scan';
  state.error = '';
  state.notice = '';
  render();
  try {
    const data = await callServer('app_scan', { force });
    state.catalog = {
      generation: data.generation,
      scannedAt: data.scannedAt,
      sources: data.sources || [],
      tasks: data.tasks || [],
      maxBatch: data.maxBatch || 500,
    };
    if (state.sourceFilter && !state.catalog.sources.some(s => s.id === state.sourceFilter && s.count > 0)) {
      state.sourceFilter = '';
    }
    if (data.destinations) {
      state.destinations = data.destinations;
    }
    const validIds = new Set(state.catalog.tasks.map(t => t.id));
    state.selected = new Set([...state.selected].filter(id => validIds.has(id)));
  } catch (err) {
    state.error = err.message || '扫描失败';
  } finally {
    state.busy = '';
    state.loading = false;
    render();
  }
}

async function openViewerForTask(taskId, { offset, search = '', keepTab = false } = {}) {
  const prevTab = keepTab && state.viewer ? state.viewer.tab : 'chat';
  const prevSiblings = state.viewer?.siblings || null;
  const snapshotId = !taskId && state.viewer?.snapshotId ? state.viewer.snapshotId : '';

  state.viewer = {
    ...(state.viewer || {}),
    loading: true,
    error: '',
    search,
    tab: prevTab,
  };
  render();

  try {
    const res = await callServer('app_get_transcript', {
      ...(snapshotId ? { snapshotId } : { generation: state.catalog?.generation, id: taskId }),
      ...(offset !== undefined ? { offset } : {}),
      limit: 80,
      search,
    });
    const siblings =
      prevSiblings ||
      (state.catalog?.tasks && res.task?.folderGroupKey
        ? state.catalog.tasks.filter(t => t.folderGroupKey === res.task.folderGroupKey).slice(0, 40)
        : []);
    state.viewer = {
      loading: false,
      error: '',
      snapshotId: res.snapshotId || '',
      task: res.task,
      sourceName: res.sourceName || sourceLabel(res.task?.source),
      truncated: Boolean(res.truncated),
      page: res.page,
      search,
      tab: prevTab,
      memoryIndex: res.memoryIndex || '',
      memoryDocs: res.memoryDocs || [],
      activeMemDoc: res.memoryDocs?.[0]?.name || '',
      siblings,
    };
  } catch (err) {
    state.viewer = {
      ...(state.viewer || {}),
      loading: false,
      error: err.message || '读取对话失败',
    };
  }
  render();
  const body = document.getElementById('ahb-chat-scroll');
  if (body && offset === undefined && !search) {
    body.scrollTop = body.scrollHeight;
  } else if (body) {
    body.scrollTop = 0;
  }
}

async function doAttachContext(ids) {
  if (!ids.length || state.busy) return;
  if (!state.hostCaps?.updateModelContext) {
    state.error = '当前全局视图未绑定具体对话；请在具体对话右侧面板「+ → Agent 历史接续」或内联卡片中附加。';
    render();
    return;
  }
  state.busy = 'attach';
  state.error = '';
  state.notice = '';
  render();
  try {
    const prepared = await callServer('app_prepare_transfer', {
      generation: state.catalog?.generation,
      ids,
      includeMemory: state.includeMemory,
      combine: state.importMode === 'combine' && ids.length > 1,
      customTitle: state.customMergedTitle,
    });
    const blocks = (prepared.items || []).map(item => ({
      type: 'text',
      text: item.contextMarkdown,
      _meta: {
        'com.google.antigravity/ui': {
          label: `${item.sourceName}: ${item.title} (${item.messageCount} 条)`,
        },
      },
    }));
    await app.updateModelContext({ content: blocks });
    state.notice = `已将 ${blocks.length} 份历史上下文附加到当前对话输入框（发送下一条消息时自动携带）。`;
  } catch (err) {
    state.error = err.message || '附加失败';
  } finally {
    state.busy = '';
    render();
  }
}

async function doShowInCurrentChat(taskId) {
  if (!taskId || state.busy) return;
  if (!state.hostCaps?.message) {
    state.error = '当前全局视图没有关联对话；请在对话内或右侧面板中使用。';
    render();
    return;
  }
  state.busy = 'send';
  state.error = '';
  render();
  try {
    const prepared = await callServer('app_prepare_transfer', {
      generation: state.catalog?.generation,
      ids: [taskId],
      includeMemory: state.includeMemory,
    });
    const item = prepared.items?.[0];
    if (!item) throw new Error('未能生成历史快照');
    await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: item.bootstrapPrompt }],
    });
    state.notice = `已发送到当前对话，正在对话内渲染《${item.title}》的历史记录。`;
  } catch (err) {
    state.error = err.message || '发送失败';
  } finally {
    state.busy = '';
    render();
  }
}

async function doImportToSidebar(ids) {
  if (!ids.length || state.busy) return;
  const combine = state.importMode === 'combine' && ids.length > 1;
  const isAuto = !state.destinationSelection || state.destinationSelection === 'auto';
  const targetMode = isAuto ? 'auto' : 'override';
  const overrideProjectId = isAuto ? '' : state.destinationSelection;

  state.busy = 'import';
  state.error = '';
  state.notice = '';
  state.importResults = [];
  state.lastLauncherCmd = '';
  stopBatchPolling();
  render();

  try {
    if (state.destinations?.directImportAvailable) {
      const res = await callServer('app_import_conversations', {
        generation: state.catalog?.generation,
        ids,
        targetMode,
        overrideProjectId,
        combine,
        customTitle: state.customMergedTitle,
        includeMemory: state.includeMemory,
        seedHistoryView: state.seedHistoryView,
      });
      state.importResults = res.items || [];
      let okCount = 0;
      const folderSet = new Set();
      for (const r of state.importResults) {
        if (r.status === 'imported' || r.status === 'merged') {
          okCount++;
          folderSet.add(r.projectId === 'outside-of-project' ? 'Conversations' : `📁 ${r.projectName}`);
          for (const sid of r.sourceIds || [r.id]) state.selected.delete(sid);
        }
      }
      state.notice = `成功按项目文件夹导入 ${okCount} 条会话（归入 ${[...folderSet].join('、') || '左侧任务栏'}）！`;
      return;
    }

    const prepared = await callServer('app_prepare_import_batch', {
      generation: state.catalog?.generation,
      ids,
      targetMode,
      overrideProjectId,
      combine,
      customTitle: state.customMergedTitle,
      includeMemory: state.includeMemory,
      seedHistoryView: state.seedHistoryView,
    });

    state.pendingBatchId = prepared.batchId;
    state.lastLauncherCmd = prepared.launcherCommand || '';
    state.importResults = (prepared.items || []).map(it => {
      const targetDesc =
        targetMode === 'override'
          ? overrideProjectId === 'outside-of-project'
            ? 'Conversations'
            : `指定项目`
          : it.folderExists
            ? `📁 ${it.resolvedProjectName || it.group}`
            : 'Conversations（原目录不存在）';
      return {
        id: it.id,
        title: it.title,
        projectName: targetDesc,
        status: 'queued',
      };
    });

    if (state.hostCaps?.message) {
      const msgRes = await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: prepared.agentPrompt }],
      });
      if (msgRes?.isError) {
        await copyText(prepared.agentPrompt, '');
        state.notice =
          '已准备好按项目文件夹归类的导入批次并复制了执行指令；宿主未允许自动发送消息，请在当前对话输入框粘贴发送即可完成归类导入。';
      } else {
        for (const it of prepared.items || []) {
          for (const sid of it.sourceIds || [it.id]) state.selected.delete(sid);
        }
        state.notice = `已提交按项目文件夹批量导入批次（共 ${(prepared.items || []).length} 条），正在当前对话自动执行建项与原标题归类…`;
        startBatchPolling(prepared.batchId);
      }
      return;
    }

    // Global full-page sidebar view (no active conversation bound)
    await copyText(prepared.agentPrompt, '');
    startBatchPolling(prepared.batchId);
    state.notice = `已生成按项目文件夹归类的导入批次（共 ${(prepared.items || []).length} 条）并已复制导入指令！由于当前为全局独立页（未关联对话），请切到任意对话直接粘贴发送（或在对话右上角「+ → Agent 历史接续」中点击导入）即可自动按项目文件夹归类。`;
  } catch (err) {
    state.error = err.message || '导入失败';
  } finally {
    state.busy = '';
    render();
  }
}

async function doExportJson(ids) {
  if (!ids.length || state.busy) return;
  state.busy = 'export';
  state.error = '';
  state.notice = '';
  render();
  try {
    const res = await callServer('app_export_json', {
      generation: state.catalog?.generation,
      ids,
    });
    let downloadedViaHost = false;
    if (state.hostCaps?.downloadFile && res.jsonText) {
      try {
        const dl = await app.downloadFile({
          contents: [
            {
              type: 'resource',
              resource: {
                uri: `file:///${res.fileName || 'agent-history.json'}`,
                mimeType: 'application/json',
                text: res.jsonText,
              },
            },
          ],
        });
        downloadedViaHost = !dl?.isError;
      } catch {
        /* fallback */
      }
    }
    state.notice = downloadedViaHost
      ? `已导出 ${res.count} 条会话 JSON（副本同时保存在 ${res.filePath}）。`
      : `已导出 ${res.count} 条会话 JSON 至本机：${res.filePath}`;
  } catch (err) {
    state.error = err.message || '导出失败';
  } finally {
    state.busy = '';
    render();
  }
}

function activeGroupKeyFor(task) {
  return state.groupByFolder
    ? task.folderGroupKey || `project:${task.projectPath || task.group || 'no-workspace'}`
    : task.groupKey || JSON.stringify(['source-cwd', task.source, task.projectPath || task.cwd || task.group || '']);
}

function buildGroups() {
  const tasks = state.catalog?.tasks || [];
  const needle = state.query.trim().toLowerCase();
  const groupMap = new Map();

  for (const t of tasks) {
    if (state.sourceFilter && t.source !== state.sourceFilter) continue;
    if (needle) {
      const hay = `${t.title} ${t.subtitle || ''} ${t.group} ${t.projectPath || ''} ${t.cwd || ''} ${t.worktree || ''} ${t.gitBranch || ''} ${sourceLabel(t.source)}`.toLowerCase();
      if (!hay.includes(needle)) continue;
    }
    const key = activeGroupKeyFor(t);
    if (!groupMap.has(key)) {
      groupMap.set(key, {
        key,
        source: t.source,
        title: t.group || '未记录工作区',
        projectPath: t.resolvedFolderPath || t.projectPath || t.cwd || '',
        folderExists: Boolean(t.folderExists),
        folderPlacementStatus: t.folderPlacementStatus || '',
        resolvedProjectName: t.resolvedProjectName || t.group || '',
        sourceCounts: {},
        latestAt: 0,
        tasks: [],
      });
    }
    const g = groupMap.get(key);
    g.sourceCounts[t.source] = (g.sourceCounts[t.source] || 0) + 1;
    g.latestAt = Math.max(g.latestAt, t.updatedAt || 0);
    g.tasks.push(t);
  }

  return [...groupMap.values()].sort((a, b) => b.latestAt - a.latestAt);
}

function renderGroupSection(g, defaultOpen = false) {
  const checkedCount = g.tasks.filter(t => state.selected.has(t.id)).length;
  const allChecked = checkedCount === g.tasks.length && g.tasks.length > 0;
  const someChecked = checkedCount > 0 && checkedCount < g.tasks.length;
  const expanded = state.openGroups[g.key] ?? defaultOpen;
  const limit = state.groupLimits[g.key] || 50;
  const shownTasks = g.tasks.slice(0, limit);

  const sourceCountBadges = state.groupByFolder
    ? Object.entries(g.sourceCounts)
        .map(([src, cnt]) => sourceBadgeHtml(src, String(cnt)))
        .join('')
    : `<span class="ahb-mini-pill">${esc(sourceLabel(g.source))}</span>`;

  return `
    <div class="ahb-group">
      <div class="ahb-group-bar">
        <label class="ahb-check-wrap" title="勾选此工作区下的所有匹配任务">
          <input
            type="checkbox"
            data-act="toggle-group"
            data-gkey="${esc(g.key)}"
            ${allChecked ? 'checked' : ''}
            data-indeterminate="${someChecked ? '1' : '0'}"
            ${state.busy ? 'disabled' : ''}
          />
        </label>
        <button type="button" class="ahb-group-toggle" data-act="expand-group" data-gkey="${esc(g.key)}" data-open="${expanded ? '1' : '0'}">
          <span class="ahb-chevron ${expanded ? 'open' : ''}">▸</span>
          <div class="ahb-group-info">
            <div class="ahb-group-titleline">
              <strong>📁 ${esc(g.title)}</strong>
              ${sourceCountBadges}
              ${folderPlacementBadgeHtml(g)}
            </div>
            ${g.projectPath ? `<span class="ahb-muted ahb-mono ahb-ellipsis">${esc(g.projectPath)}</span>` : ''}
          </div>
          <span class="ahb-group-count">${checkedCount ? `${checkedCount}/` : ''}${g.tasks.length}</span>
        </button>
      </div>

      ${
        expanded
          ? `<div class="ahb-task-list">
              ${shownTasks
                .map(t => {
                  const picked = state.selected.has(t.id);
                  const isViewing = state.viewer?.task?.id === t.id;
                  const metaBits = [
                    fmtDate(t.updatedAt),
                    `${t.messageCount} 条消息`,
                    fmtBytes(t.bytes),
                    approxTokens(t.tokens),
                    t.truncated ? '已截短' : '',
                  ].filter(Boolean);
                  return `
                    <div class="ahb-task-row ${picked ? 'picked' : ''} ${isViewing ? 'viewing' : ''}">
                      <label class="ahb-check-wrap">
                        <input
                          type="checkbox"
                          data-act="toggle-task"
                          data-id="${esc(t.id)}"
                          ${picked ? 'checked' : ''}
                          ${state.busy ? 'disabled' : ''}
                        />
                      </label>
                      <div class="ahb-task-main" data-act="open-viewer" data-id="${esc(t.id)}" role="button" tabindex="0">
                        <div class="ahb-task-titleline">
                          ${state.groupByFolder ? sourceBadgeHtml(t.source) : ''}
                          <strong class="ahb-ellipsis" title="${esc(t.title)}">${esc(t.title)}</strong>
                          ${t.hasMemory ? `<span class="ahb-mini-pill" title="包含 ${t.memoryFileCount} 份项目记忆">🧠 记忆 ${t.memoryFileCount}</span>` : ''}
                          ${t.worktree ? `<span class="ahb-mini-pill">🌿 ${esc(t.worktree)}</span>` : ''}
                          ${t.gitBranch ? `<span class="ahb-mini-pill">⎇ ${esc(t.gitBranch)}</span>` : ''}
                          ${t.archived ? `<span class="ahb-mini-pill">已归档</span>` : ''}
                        </div>
                        <div class="ahb-muted ahb-small ahb-ellipsis">
                          ${esc(metaBits.join(' · '))}${t.subtitle ? ` — ${esc(t.subtitle)}` : ''}
                        </div>
                      </div>
                      <button type="button" class="ahb-btn ahb-btn-sm ${isViewing ? 'ahb-btn-primary' : ''}" data-act="open-viewer" data-id="${esc(t.id)}">
                        ${isViewing ? '收起预览' : '预览对话'}
                      </button>
                    </div>
                  `;
                })
                .join('')}
              ${
                g.tasks.length > limit
                  ? `<div class="ahb-more-bar">
                      <button type="button" class="ahb-btn ahb-btn-sm" data-act="more-group" data-gkey="${esc(g.key)}">
                        显示更多任务（剩余 ${g.tasks.length - limit} 条）
                      </button>
                    </div>`
                  : ''
              }
            </div>`
          : ''
      }
    </div>
  `;
}

function renderViewerPanel({ standalone = false } = {}) {
  const v = state.viewer;
  if (!v) return '';
  const task = v.task || {};
  const page = v.page || { messages: [], totalMessages: 0, matchedMessages: 0, offset: 0, limit: 80 };
  const startNum = page.matchedMessages ? page.offset + 1 : 0;
  const endNum = page.offset + (page.messages?.length || 0);
  const hasCapsMessage = Boolean(state.hostCaps?.message);
  const hasCapsContext = Boolean(state.hostCaps?.updateModelContext);

  const siblingOptions =
    v.siblings && v.siblings.length > 1
      ? `<select id="ahb-viewer-sibling" class="ahb-select-sm" title="切换同一项目下的其他 Agent 会话">
          ${v.siblings
            .map(
              s =>
                `<option value="${esc(s.id)}" ${s.id === task.id ? 'selected' : ''}>[${esc(sourceLabel(s.source))}] ${esc(s.title)} (${s.messageCount}条)</option>`
            )
            .join('')}
        </select>`
      : '';

  const memDocs = v.memoryDocs || [];
  const activeDocObj = memDocs.find(d => d.name === v.activeMemDoc) || memDocs[0];

  return `
    <section class="ahb-viewer ${standalone ? 'ahb-viewer-standalone' : 'ahb-viewer-drawer'}">
      <header class="ahb-viewer-head">
        <div class="ahb-viewer-titlewrap">
          <div class="ahb-viewer-topline">
            ${sourceBadgeHtml(task.source || 'claude')}
            ${task.group ? `<span class="ahb-chip">📁 ${esc(task.group)}</span>` : ''}
            ${task.worktree ? `<span class="ahb-chip">🌿 ${esc(task.worktree)}</span>` : ''}
            ${task.gitBranch ? `<span class="ahb-chip">⎇ ${esc(task.gitBranch)}</span>` : ''}
            <span class="ahb-muted">${page.totalMessages} 条可读消息${v.truncated ? ' · 超长日志已取近期区段' : ''}</span>
          </div>
          <h2 class="ahb-viewer-h2">${esc(task.title || '对话预览')}</h2>
          ${task.projectPath || task.cwd ? `<div class="ahb-muted ahb-mono">${esc(task.projectPath || task.cwd)}</div>` : ''}
        </div>
        <div class="ahb-viewer-headactions">
          ${siblingOptions}
          ${standalone ? `<button type="button" class="ahb-btn" data-act="switch-to-bridge">打开完整工作台</button>` : `<button type="button" class="ahb-btn" data-act="close-viewer">关闭预览 ✕</button>`}
        </div>
      </header>

      <div class="ahb-viewer-toolbar">
        <div class="ahb-seg">
          <button type="button" class="ahb-seg-btn ${v.tab !== 'memory' ? 'active' : ''}" data-act="viewer-tab" data-tab="chat">
            💬 对话历史 (${page.totalMessages})
          </button>
          ${
            memDocs.length || v.memoryIndex
              ? `<button type="button" class="ahb-seg-btn ${v.tab === 'memory' ? 'active' : ''}" data-act="viewer-tab" data-tab="memory">
                  🧠 项目记忆 (${memDocs.length || 1})
                </button>`
              : ''
          }
        </div>

        ${
          v.tab !== 'memory'
            ? `<form id="ahb-viewer-search-form" class="ahb-search-inline">
                <input type="search" id="ahb-viewer-search" placeholder="在此对话中搜索关键词…" value="${esc(v.search || '')}" />
                <button type="submit" class="ahb-btn ahb-btn-sm">搜索</button>
                ${v.search ? `<button type="button" class="ahb-btn ahb-btn-sm" data-act="viewer-clear-search">清除</button>` : ''}
              </form>`
            : ''
        }

        <div class="ahb-viewer-quick">
          ${task.id && hasCapsContext ? `<button type="button" class="ahb-btn ahb-btn-sm" data-act="attach-one" data-id="${esc(task.id)}">📎 附加到当前对话</button>` : ''}
          ${task.id && hasCapsMessage && !standalone ? `<button type="button" class="ahb-btn ahb-btn-sm" data-act="show-in-chat" data-id="${esc(task.id)}">💬 发送到对话展示</button>` : ''}
          <button type="button" class="ahb-btn ahb-btn-sm" data-act="copy-page">复制当前页</button>
        </div>
      </div>

      ${
        v.loading
          ? `<div class="ahb-empty">正在读取对话记录…</div>`
          : v.error
            ? `<div class="ahb-empty ahb-err">${esc(v.error)}</div>`
            : v.tab === 'memory'
              ? `<div class="ahb-mem-layout">
                  ${
                    memDocs.length
                      ? `<aside class="ahb-mem-nav">
                          ${memDocs
                            .map(
                              d =>
                                `<button type="button" class="ahb-mem-item ${(activeDocObj?.name || '') === d.name ? 'active' : ''}" data-act="pick-mem" data-name="${esc(d.name)}">${esc(d.name)}</button>`
                            )
                            .join('')}
                        </aside>
                        <div class="ahb-mem-body">
                          <div class="ahb-mem-bar">
                            <strong>${esc(activeDocObj?.name || '')}</strong>
                            <button type="button" class="ahb-btn ahb-btn-sm" data-act="copy-mem">复制此记忆文档</button>
                          </div>
                          <pre class="ahb-mem-pre">${esc(activeDocObj?.content || '')}</pre>
                        </div>`
                      : `<div class="ahb-mem-body"><pre class="ahb-mem-pre">${esc(v.memoryIndex || '无项目记忆内容')}</pre></div>`
                  }
                </div>`
              : `
                <div class="ahb-pager">
                  <span class="ahb-muted">
                    ${
                      page.matchedMessages
                        ? `显示第 <strong>${startNum}–${endNum}</strong> 条 / ${v.search ? `匹配 ${page.matchedMessages} 条（总 ${page.totalMessages} 条）` : `共 ${page.totalMessages} 条`}`
                        : '没有匹配的消息'
                    }
                  </span>
                  <div class="ahb-pager-btns">
                    <button type="button" class="ahb-btn ahb-btn-sm" data-act="page-first" ${!page.hasEarlier ? 'disabled' : ''}>⏮ 最早</button>
                    <button type="button" class="ahb-btn ahb-btn-sm" data-act="page-prev" ${!page.hasEarlier ? 'disabled' : ''}>◀ 更早 80 条</button>
                    <button type="button" class="ahb-btn ahb-btn-sm" data-act="page-next" ${!page.hasLater ? 'disabled' : ''}>更晚 80 条 ▶</button>
                    <button type="button" class="ahb-btn ahb-btn-sm" data-act="page-last" ${!page.hasLater ? 'disabled' : ''}>最新 ⏭</button>
                  </div>
                </div>
                <div id="ahb-chat-scroll" class="ahb-chat-list">
                  ${
                    page.messages?.length
                      ? page.messages
                          .map(m => {
                            const isUser = m.role === 'user';
                            const who = isUser ? '使用者 (User)' : v.sourceName || sourceLabel(task.source);
                            return `
                              <article class="ahb-bubble ${isUser ? 'ahb-bubble-user' : 'ahb-bubble-agent'}">
                                <header class="ahb-bubble-meta">
                                  <span class="ahb-bubble-who">${isUser ? '🧑 ' : '🤖 '}${esc(who)}</span>
                                  <span class="ahb-bubble-idx">#${m.index}</span>
                                  ${m.ts ? `<time class="ahb-muted">${esc(fmtFullTime(m.ts))}</time>` : ''}
                                  ${
                                    m.tools?.length
                                      ? `<span class="ahb-tools-row">${m.tools.map(tl => `<span class="ahb-tool-pill">${esc(tl)}</span>`).join('')}</span>`
                                      : ''
                                  }
                                  <button type="button" class="ahb-copy-msg" data-act="copy-msg" data-idx="${m.index}" title="复制此条消息">复制</button>
                                </header>
                                <div class="ahb-bubble-body">${renderMessageHtml(m.text, v.search || '')}</div>
                              </article>
                            `;
                          })
                          .join('')
                      : `<div class="ahb-empty">暂无可显示的对话文字</div>`
                  }
                </div>
              `
      }
    </section>
  `;
}

function renderBridgeMode() {
  const cat = state.catalog;
  const tasks = cat?.tasks || [];
  const activeSources = (cat?.sources || []).filter(s => s.count > 0);
  const groups = buildGroups();
  const byId = new Map(tasks.map(t => [t.id, t]));
  const selectedTasks = [...state.selected].map(id => byId.get(id)).filter(Boolean);
  const totalSelectedTokens = selectedTasks.reduce((s, t) => s + (t.tokens || 0), 0);
  const maxBatch = cat?.maxBatch ?? 500;
  const overBatch = selectedTasks.length > maxBatch;

  const directOk = Boolean(state.destinations?.directImportAvailable);
  const hasCapsMessage = Boolean(state.hostCaps?.message);
  const hasCapsContext = Boolean(state.hostCaps?.updateModelContext);
  const registeredProjects = state.destinations?.projects || state.destinations?.registeredProjects || [];

  let groupListHtml = '';
  if (state.loading) {
    groupListHtml = `<div class="ahb-empty">正在扫描本机已安装的各 Agent 对话历史…</div>`;
  } else if (!groups.length) {
    groupListHtml = `<div class="ahb-empty">${tasks.length ? '当前筛选条件下没有符合的任务' : '未在本机找到可读取的 Agent 对话历史'}</div>`;
  } else if (!state.groupByFolder && !state.sourceFilter) {
    groupListHtml = activeSources
      .map((s, sIdx) => {
        const ownGroups = groups.filter(g => g.source === s.id);
        if (!ownGroups.length) return '';
        return `
          <section class="ahb-agent-sec">
            <div class="ahb-agent-sechead">
              <div class="ahb-group-titleline">
                ${sourceBadgeHtml(s.id)}
                <strong>${esc(s.name)}</strong>
                <span class="ahb-pill-num">${s.count}</span>
                ${s.status === 'partial' ? `<span class="ahb-muted ahb-small">· 超长记录已截取可读区段</span>` : ''}
              </div>
            </div>
            ${ownGroups.map((g, gIdx) => renderGroupSection(g, sIdx === 0 && gIdx === 0)).join('')}
          </section>
        `;
      })
      .join('');
  } else {
    groupListHtml = groups.map((g, idx) => renderGroupSection(g, idx < 2)).join('');
  }

  return `
    <div class="ahb-shell">
      <header class="ahb-hero">
        <div>
          <div class="ahb-hero-eyebrow">Agent History Bridge · Antigravity v1.2</div>
          <h1 class="ahb-hero-title">Agent 历史接续</h1>
          <p class="ahb-muted">自动探测并找回本机其他 Coding Agent 的历史对话，浏览原文气泡后，自动按原项目文件夹建项归类导入 Antigravity（原目录已不存在时自动放入普通 Conversations）。</p>
        </div>
        <div class="ahb-hero-right">
          <button type="button" class="ahb-btn ahb-btn-primary" data-act="rescan" ${state.busy ? 'disabled' : ''}>
            ${state.busy === 'scan' ? '正在扫描本机历史…' : '↻ 重新扫描'}
          </button>
          ${cat?.scannedAt ? `<span class="ahb-muted ahb-small">上次扫描 · ${esc(fmtDate(cat.scannedAt))}</span>` : ''}
        </div>
      </header>

      <div class="ahb-privacy-bar ahb-muted ahb-small">
        <span>🖥️ 只读取这台电脑上已知的本地历史位置（Claude Code、Codex、WorkBuddy、CodeBuddy、Antigravity、OpenCode、Pi）。导入按原项目文件夹自动放好并保留原始标题，不会修改任何源文件。</span>
      </div>

      ${state.error ? `<div class="ahb-banner ahb-banner-err" role="alert">⚠️ ${esc(state.error)}</div>` : ''}
      ${state.notice ? `<div class="ahb-banner ahb-banner-ok" role="status">✅ ${esc(state.notice)}</div>` : ''}

      ${state.viewer ? renderViewerPanel({ standalone: false }) : ''}

      <div class="ahb-grid">
        <section class="ahb-card">
          <div class="ahb-card-head">
            <div class="ahb-head-row">
              <strong>本机历史</strong>
              <label class="ahb-opt-check ahb-small" title="开启后将不同 Agent 下相同项目文件夹的会话合并到同一分组">
                <input type="checkbox" id="ahb-opt-foldermerge" ${state.groupByFolder ? 'checked' : ''} />
                <span>相同项目文件夹合并分组</span>
              </label>
            </div>

            <nav class="ahb-tabs" aria-label="来源 Agent">
              <button type="button" class="ahb-tab ${state.sourceFilter === '' ? 'active' : ''}" data-act="filter-source" data-source="">
                所有 Agent <span class="ahb-pill-num">${tasks.length}</span>
              </button>
              ${activeSources
                .map(
                  s => `
                    <button type="button" class="ahb-tab ${state.sourceFilter === s.id ? 'active' : ''}" data-act="filter-source" data-source="${esc(s.id)}">
                      ${esc(s.name)} <span class="ahb-pill-num">${s.count}</span>
                    </button>
                  `
                )
                .join('')}
            </nav>

            <div class="ahb-muted ahb-small">这里只显示扫描到可读取本机对话的 Agent。每个工作区右侧均已标注本机目录是否存在及导入目标分组。</div>

            <input
              type="search"
              id="ahb-main-search"
              class="ahb-search"
              placeholder="搜索标题、Agent 或工作区路径（如 my-app、Claude）…"
              value="${esc(state.query)}"
            />
          </div>

          <div class="ahb-groups">${groupListHtml}</div>
        </section>

        <aside class="ahb-card ahb-sidebar">
          <div class="ahb-sidebar-head">
            <h2>待处理清单</h2>
            ${selectedTasks.length ? `<button type="button" class="ahb-btn ahb-btn-sm" data-act="clear-selected" ${state.busy ? 'disabled' : ''}>清除</button>` : ''}
          </div>
          <p class="ahb-muted ahb-small">
            ${
              selectedTasks.length
                ? `<strong>${selectedTasks.length}</strong> 项已选 · ≈${fmtNum.format(totalSelectedTokens)} tok`
                : '从左侧勾选单一任务或整个工作区。切换来源 Agent 时，这里仍会保留勾选。'
            }
          </p>

          ${
            selectedTasks.length
              ? `<div class="ahb-selected-list">
                  ${selectedTasks
                    .map(t => {
                      const targetHint = t.folderExists
                        ? `→ 📁 ${t.resolvedProjectName || t.group}`
                        : `→ ⚠️ 目录不存在 (Conversations)`;
                      return `
                        <div class="ahb-sel-item">
                          <div class="ahb-sel-text">
                            <div class="ahb-task-titleline">
                              ${sourceBadgeHtml(t.source)}
                              <strong class="ahb-ellipsis">${esc(t.title)}</strong>
                            </div>
                            <span class="ahb-muted ahb-small">${esc(targetHint)} · ${t.messageCount} 条消息</span>
                          </div>
                          <button type="button" class="ahb-icon-btn" data-act="unselect-one" data-id="${esc(t.id)}" title="从清单移除">✕</button>
                        </div>
                      `;
                    })
                    .join('')}
                </div>`
              : ''
          }

          <div class="ahb-options">
            <label class="ahb-opt-select">
              <span><strong>导入项目归类方式</strong></span>
              <select id="ahb-target-project" ${state.busy ? 'disabled' : ''}>
                <option value="auto" ${state.destinationSelection === 'auto' ? 'selected' : ''}>
                  自动按原项目文件夹放好（目录不存在时放入 Conversations）
                </option>
                ${registeredProjects
                  .map(
                    p =>
                      `<option value="${esc(p.id)}" ${p.id === state.destinationSelection ? 'selected' : ''}>统一放入已有项目：${esc(p.label)}</option>`
                  )
                  .join('')}
                <option value="outside-of-project" ${state.destinationSelection === 'outside-of-project' ? 'selected' : ''}>
                  统一放入未绑定项目（普通 Conversations）
                </option>
              </select>
            </label>

            <label class="ahb-opt-select">
              <span><strong>任务导入方式</strong></span>
              <select id="ahb-import-mode" ${state.busy ? 'disabled' : ''}>
                <option value="separate" ${state.importMode === 'separate' ? 'selected' : ''}>分别独立导入（保留原标题，同名自动加 Agent 前缀）</option>
                <option value="combine" ${state.importMode === 'combine' ? 'selected' : ''}>将所选任务合并为一条新会话副本</option>
              </select>
            </label>

            ${
              state.importMode === 'combine' && selectedTasks.length > 1
                ? `<label class="ahb-opt-select">
                    <span>合并后会话标题（可选）</span>
                    <input
                      type="text"
                      id="ahb-merged-title"
                      class="ahb-search"
                      placeholder="留空则自动按项目名生成标题"
                      value="${esc(state.customMergedTitle)}"
                    />
                  </label>`
                : ''
            }

            <label class="ahb-opt-check">
              <input type="checkbox" id="ahb-opt-seedview" ${state.seedHistoryView ? 'checked' : ''} />
              <span>导入后自动在新会话顶部渲染完整历史对话卡片</span>
            </label>

            <label class="ahb-opt-check">
              <input type="checkbox" id="ahb-opt-memory" ${state.includeMemory ? 'checked' : ''} />
              <span>同时附带项目记忆（Claude <code>memory/*.md</code>）</span>
            </label>
          </div>

          ${overBatch ? `<div class="ahb-err ahb-small">单次勾选超过上限（${maxBatch}），请分批处理。</div>` : ''}

          <div class="ahb-action-stack">
            <button
              type="button"
              class="ahb-btn ahb-btn-primary ahb-btn-block"
              data-act="import-selected"
              ${!selectedTasks.length || overBatch || state.busy ? 'disabled' : ''}
            >
              ${
                state.busy === 'import'
                  ? '正在准备并按项目文件夹导入…'
                  : directOk || hasCapsMessage
                    ? '📥 按项目文件夹导入 Antigravity'
                    : '📋 生成按文件夹导入批次并复制执行指令'
              }
            </button>

            ${
              hasCapsContext
                ? `<button
                    type="button"
                    class="ahb-btn ahb-btn-block"
                    data-act="attach-selected"
                    ${!selectedTasks.length || overBatch || state.busy ? 'disabled' : ''}
                  >
                    📎 附加到当前对话上下文
                  </button>`
                : ''
            }

            <button
              type="button"
              class="ahb-btn ahb-btn-block"
              data-act="export-selected"
              ${!selectedTasks.length || overBatch || state.busy ? 'disabled' : ''}
            >
              ${state.busy === 'export' ? '正在准备 JSON…' : '💾 导出 JSON'}
            </button>
          </div>

          <p class="ahb-muted ahb-small">
            仅搬移可读文字与记忆文档，不含工具状态、附件或原环境权限。单次上限 ${maxBatch} 项。
          </p>

          ${
            state.importResults.length
              ? `<div class="ahb-results">
                  <div class="ahb-head-row">
                    <strong>导入归类进度</strong>
                    ${
                      state.lastLauncherCmd
                        ? `<button type="button" class="ahb-btn ahb-btn-sm" data-act="copy-batch-cmd" title="复制终端一键导入命令">复制终端命令</button>`
                        : ''
                    }
                  </div>
                  ${state.importResults
                    .map(r => {
                      const icon = r.status === 'failed' ? '❌' : r.status === 'queued' ? '⏳' : '✅';
                      const destLabel =
                        r.status === 'failed'
                          ? r.reason || '失败'
                          : r.status === 'queued'
                            ? `待归入 ${r.projectName || ''}`
                            : r.projectId === 'outside-of-project'
                              ? 'Conversations (原目录不存在)'
                              : `📁 ${r.projectName || ''}`;
                      return `
                        <div class="ahb-res-row ${r.status === 'failed' ? 'ahb-err' : ''}">
                          <span class="ahb-ellipsis" title="${esc(r.title || r.id)}">${icon} ${esc(r.title || r.id)}</span>
                          <span class="ahb-muted ahb-small">${esc(destLabel)}</span>
                        </div>
                      `;
                    })
                    .join('')}
                </div>`
              : ''
          }
        </aside>
      </div>
    </div>
  `;
}

function render() {
  if (!rootEl) return;
  const activeId = document.activeElement?.id;
  const selStart = document.activeElement?.selectionStart;

  if (state.mode === 'viewer' && state.viewer) {
    rootEl.innerHTML = `<div class="ahb-shell ahb-shell-compact">${
      state.error ? `<div class="ahb-banner ahb-banner-err">⚠️ ${esc(state.error)}</div>` : ''
    }${
      state.notice ? `<div class="ahb-banner ahb-banner-ok">✅ ${esc(state.notice)}</div>` : ''
    }${renderViewerPanel({ standalone: true })}</div>`;
  } else {
    rootEl.innerHTML = renderBridgeMode();
  }

  rootEl.querySelectorAll('input[data-indeterminate="1"]').forEach(el => {
    el.indeterminate = true;
  });

  if (activeId) {
    const nextEl = document.getElementById(activeId);
    if (nextEl && typeof nextEl.focus === 'function') {
      nextEl.focus();
      if (typeof selStart === 'number' && typeof nextEl.setSelectionRange === 'function') {
        try {
          nextEl.setSelectionRange(selStart, selStart);
        } catch {
          /* ignore */
        }
      }
    }
  }
}

document.addEventListener('click', ev => {
  const target = ev.target.closest('[data-act]');
  if (!target) return;
  const act = target.dataset.act;

  if (act === 'rescan') {
    void doScan(true);
  } else if (act === 'filter-source') {
    state.sourceFilter = target.dataset.source || '';
    render();
  } else if (act === 'expand-group') {
    const gkey = target.dataset.gkey;
    state.openGroups[gkey] = target.dataset.open !== '1';
    render();
  } else if (act === 'more-group') {
    const gkey = target.dataset.gkey;
    state.groupLimits[gkey] = (state.groupLimits[gkey] || 50) + 60;
    render();
  } else if (act === 'open-viewer') {
    const id = target.dataset.id;
    if (!id) return;
    if (state.mode === 'bridge' && state.viewer?.task?.id === id) {
      state.viewer = null;
      render();
    } else {
      void openViewerForTask(id);
    }
  } else if (act === 'close-viewer') {
    state.viewer = null;
    render();
  } else if (act === 'switch-to-bridge') {
    state.mode = 'bridge';
    if (!state.catalog) void doScan(false);
    else render();
  } else if (act === 'viewer-tab') {
    if (state.viewer) {
      state.viewer.tab = target.dataset.tab || 'chat';
      render();
    }
  } else if (act === 'pick-mem') {
    if (state.viewer) {
      state.viewer.activeMemDoc = target.dataset.name || '';
      render();
    }
  } else if (act === 'copy-mem') {
    const docs = state.viewer?.memoryDocs || [];
    const doc = docs.find(d => d.name === state.viewer?.activeMemDoc) || docs[0];
    if (doc) void copyText(doc.content, `已复制 ${doc.name}`);
  } else if (act === 'viewer-clear-search') {
    if (state.viewer) void openViewerForTask(state.viewer.task?.id, { search: '', keepTab: true });
  } else if (act === 'page-first') {
    if (state.viewer) void openViewerForTask(state.viewer.task?.id, { offset: 0, search: state.viewer.search || '', keepTab: true });
  } else if (act === 'page-prev') {
    if (state.viewer?.page) {
      const nextOffset = Math.max(0, state.viewer.page.offset - state.viewer.page.limit);
      void openViewerForTask(state.viewer.task?.id, { offset: nextOffset, search: state.viewer.search || '', keepTab: true });
    }
  } else if (act === 'page-next') {
    if (state.viewer?.page) {
      const nextOffset = state.viewer.page.offset + state.viewer.page.limit;
      void openViewerForTask(state.viewer.task?.id, { offset: nextOffset, search: state.viewer.search || '', keepTab: true });
    }
  } else if (act === 'page-last') {
    if (state.viewer?.page) {
      const nextOffset = Math.max(0, state.viewer.page.matchedMessages - state.viewer.page.limit);
      void openViewerForTask(state.viewer.task?.id, { offset: nextOffset, search: state.viewer.search || '', keepTab: true });
    }
  } else if (act === 'copy-msg') {
    const idx = Number(target.dataset.idx);
    const msg = state.viewer?.page?.messages?.find(m => m.index === idx);
    if (msg) void copyText(msg.text, `已复制第 #${idx} 条消息`);
  } else if (act === 'copy-page') {
    const msgs = state.viewer?.page?.messages || [];
    const formatted = msgs.map(m => `[#${m.index} ${m.role === 'user' ? 'User' : 'Agent'}]\n${m.text}`).join('\n\n---\n\n');
    if (formatted) void copyText(formatted, `已复制当前页 ${msgs.length} 条消息`);
  } else if (act === 'copy-batch-cmd') {
    if (state.lastLauncherCmd) void copyText(state.lastLauncherCmd, '已复制终端批量导入命令');
  } else if (act === 'attach-one') {
    if (target.dataset.id) void doAttachContext([target.dataset.id]);
  } else if (act === 'show-in-chat') {
    if (target.dataset.id) void doShowInCurrentChat(target.dataset.id);
  } else if (act === 'clear-selected') {
    state.selected.clear();
    render();
  } else if (act === 'unselect-one') {
    state.selected.delete(target.dataset.id);
    render();
  } else if (act === 'import-selected') {
    void doImportToSidebar([...state.selected]);
  } else if (act === 'attach-selected') {
    void doAttachContext([...state.selected]);
  } else if (act === 'export-selected') {
    void doExportJson([...state.selected]);
  }
});

document.addEventListener('change', ev => {
  const el = ev.target;
  if (el.matches('input[data-act="toggle-task"]')) {
    const id = el.dataset.id;
    if (el.checked) state.selected.add(id);
    else state.selected.delete(id);
    render();
  } else if (el.matches('input[data-act="toggle-group"]')) {
    const gkey = el.dataset.gkey;
    const group = buildGroups().find(g => g.key === gkey);
    if (group) {
      for (const t of group.tasks) {
        if (el.checked) state.selected.add(t.id);
        else state.selected.delete(t.id);
      }
      render();
    }
  } else if (el.id === 'ahb-opt-foldermerge') {
    state.groupByFolder = el.checked;
    render();
  } else if (el.id === 'ahb-import-mode') {
    state.importMode = el.value;
    render();
  } else if (el.id === 'ahb-opt-memory') {
    state.includeMemory = el.checked;
  } else if (el.id === 'ahb-opt-seedview') {
    state.seedHistoryView = el.checked;
  } else if (el.id === 'ahb-target-project') {
    state.destinationSelection = el.value || 'auto';
  } else if (el.id === 'ahb-viewer-sibling') {
    if (el.value) void openViewerForTask(el.value);
  }
});

document.addEventListener('input', ev => {
  const el = ev.target;
  if (el.id === 'ahb-main-search') {
    state.query = el.value;
    render();
  } else if (el.id === 'ahb-merged-title') {
    state.customMergedTitle = el.value;
  }
});

document.addEventListener('submit', ev => {
  if (ev.target.id === 'ahb-viewer-search-form') {
    ev.preventDefault();
    const input = document.getElementById('ahb-viewer-search');
    if (state.viewer) {
      void openViewerForTask(state.viewer.task?.id, {
        offset: 0,
        search: input?.value || '',
        keepTab: true,
      });
    }
  }
});

function syncHostTheme(ctx) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

app.ontoolinput = ({ arguments: args }) => {
  if (args?.source) state.sourceFilter = args.source;
  if (args?.query) state.query = args.query;
  state.loading = true;
  render();
};

app.ontoolresult = result => {
  const data = result?.structuredContent;
  state.loading = false;
  if (!data) {
    void doScan(false);
    return;
  }
  if (data.mode === 'viewer') {
    state.mode = 'viewer';
    state.viewer = {
      loading: false,
      error: '',
      snapshotId: data.snapshotId || '',
      task: data.task,
      sourceName: data.sourceName || sourceLabel(data.task?.source),
      truncated: Boolean(data.truncated),
      page: data.page,
      search: '',
      tab: 'chat',
      memoryIndex: data.memoryIndex || '',
      memoryDocs: [],
      activeMemDoc: '',
      siblings: data.siblings || [],
    };
    render();
    if (data.task?.hasMemory || (data.memoryDocs && data.memoryDocs.length)) {
      callServer('app_get_transcript', {
        ...(data.snapshotId ? { snapshotId: data.snapshotId } : { generation: data.generation, id: data.task?.id }),
        offset: data.page?.offset,
        limit: data.page?.limit || 80,
      })
        .then(full => {
          if (state.viewer && full.memoryDocs) {
            state.viewer.memoryDocs = full.memoryDocs;
            state.viewer.activeMemDoc = full.memoryDocs[0]?.name || '';
            render();
          }
        })
        .catch(() => {});
    }
    return;
  }

  state.mode = 'bridge';
  if (data.initialSource) state.sourceFilter = data.initialSource;
  if (data.initialQuery) state.query = data.initialQuery;
  if (data.catalog) state.catalog = data.catalog;
  if (data.destinations) {
    state.destinations = data.destinations;
  }
  render();
};

app.onhostcontextchanged = ctx => {
  syncHostTheme(ctx);
};

render();

app
  .connect()
  .then(() => {
    state.connected = true;
    state.hostCaps = app.getHostCapabilities() || {};
    syncHostTheme(app.getHostContext());
    render();
  })
  .catch(err => {
    state.loading = false;
    state.error = `连接宿主失败: ${err?.message || err}`;
    render();
  });
