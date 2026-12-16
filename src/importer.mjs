import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  availableTitle,
  buildBootstrapPrompt,
  normalizedTitle,
  titleKey,
} from './migration.mjs';
import {
  checkDirectoryExists,
  cleanFsPath,
  ensureAntigravityProject,
  getProjectsConfigDir,
  readRegisteredProjects,
  resolveGitRootIfSubdir,
} from './projects.mjs';

export function getLsConnection(env = process.env) {
  const address = env.ANTIGRAVITY_LS_ADDRESS || '';
  const token = env.ANTIGRAVITY_CSRF_TOKEN || '';
  if (!address || !token) return null;
  return { address, token };
}

export async function callConversationService(method, body, conn = getLsConnection()) {
  if (!conn) {
    const err = new Error('ls-connection-unavailable');
    err.code = 'ls-connection-unavailable';
    throw err;
  }
  const res = await fetch(`http://${conn.address}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': conn.token,
    },
    body: JSON.stringify(body || {}),
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    throw new Error(data?.message || data?.error || `HTTP ${res.status}`);
  }
  return data;
}

export async function listAllActiveConversations(conn = getLsConnection()) {
  if (!conn) return [];
  const all = [];
  let pageToken = '';
  for (let page = 0; page < 5; page++) {
    const data = await callConversationService(
      'ListConversations',
      {
        pageSize: 100,
        includeArchived: false,
        ...(pageToken ? { pageToken } : {}),
      },
      conn
    );
    const batch = Array.isArray(data?.conversations) ? data.conversations : [];
    all.push(...batch);
    pageToken = data?.nextPageToken || '';
    if (!pageToken || !batch.length) break;
  }
  return all;
}

export async function saveImportBatch(dataDir, batchId, payload) {
  const dir = join(dataDir, 'batches');
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${batchId}.json`);
  await writeFile(file, JSON.stringify(payload, null, 2), 'utf8');
  return file;
}

export async function loadImportBatch(dataDir, batchId) {
  if (!/^[0-9a-f-]{16,64}$/i.test(String(batchId || ''))) {
    throw new Error('Invalid batch_id');
  }
  const file = join(dataDir, 'batches', `${batchId}.json`);
  const raw = await readFile(file, 'utf8');
  return JSON.parse(raw);
}

export async function executeImportBatch(
  batch,
  {
    dataDir = '',
    projectsDir = getProjectsConfigDir(),
    conn = getLsConnection(),
  } = {}
) {
  if (!conn) {
    const err = new Error('ls-connection-unavailable');
    err.code = 'ls-connection-unavailable';
    throw err;
  }

  const registered = await readRegisteredProjects(projectsDir);
  const activeConvs = await listAllActiveConversations(conn);
  const titlesByProject = new Map();
  const getTitleSet = pid => {
    const key = pid || 'outside-of-project';
    if (!titlesByProject.has(key)) titlesByProject.set(key, new Set());
    return titlesByProject.get(key);
  };

  for (const c of activeConvs) {
    const pid = c?.metadata?.projectId || 'outside-of-project';
    const t = c?.annotations?.title || c?.state?.summary || '';
    if (t) getTitleSet(pid).add(titleKey(t));
  }

  const targetMode = batch.targetMode || 'auto';
  const overridePid = batch.overrideProjectId || '';
  const seedHistoryView = batch.seedHistoryView !== false;
  const results = [];

  for (const item of batch.items || []) {
    try {
      if (!item.messageCount) {
        results.push({
          id: item.id,
          sourceIds: item.sourceIds,
          title: item.title,
          status: 'failed',
          reason: 'empty-transcript',
        });
        continue;
      }

      let targetProjectId = '';
      let projectName = 'Conversations';
      let placementReason = 'outside-of-project';
      let createdProject = false;
      let folderExists = false;
      const candidateFolder = cleanFsPath(item.resolvedFolderPath || item.rawProjectPath || '');

      if (targetMode === 'override' && overridePid) {
        if (overridePid === 'outside-of-project') {
          targetProjectId = '';
          projectName = 'Conversations';
          placementReason = 'manual-outside';
        } else {
          targetProjectId = overridePid;
          projectName = registered.byId.get(overridePid)?.name || overridePid.slice(0, 8);
          placementReason = 'manual-project';
        }
      } else {
        // Default 'auto': place into project folder if and only if folder exists on disk!
        if (candidateFolder) {
          const check = await checkDirectoryExists(candidateFolder);
          folderExists = check.exists === true || (check.exists === null && item.folderExists === true);
        }

        if (candidateFolder && folderExists) {
          const effectiveFolder =
            item.resolvedFolderPath ||
            (await resolveGitRootIfSubdir(candidateFolder, registered.byPathKey)) ||
            candidateFolder;
          const ensured = await ensureAntigravityProject(effectiveFolder, {
            projectsDir,
            registered,
            preferredName: item.resolvedProjectName || item.group || '',
          });
          targetProjectId = ensured.projectId;
          projectName = ensured.projectName;
          createdProject = ensured.created;
          placementReason = ensured.created ? 'auto-created-project' : 'matched-project';
        } else {
          targetProjectId = '';
          projectName = 'Conversations';
          placementReason = candidateFolder ? 'folder-missing-fallback' : 'no-folder-fallback';
        }
      }

      const projTitles = getTitleSet(targetProjectId || 'outside-of-project');
      let finalTitle = normalizedTitle(item.title);
      if (projTitles.has(titleKey(finalTitle))) {
        finalTitle = availableTitle(`${item.sourceName}-${finalTitle}`, k => projTitles.has(k));
      }
      projTitles.add(titleKey(finalTitle));

      const seedPrompt = seedHistoryView
        ? buildBootstrapPrompt({
            snapshotId: item.snapshotId,
            title: finalTitle,
            sourceName: item.sourceName,
            group: item.group,
            messageCount: item.messageCount,
          })
        : '';

      const createBody = {
        title: finalTitle,
        tags: [
          'history-bridge',
          item.source,
          ...(item.group ? [item.group] : []),
          ...(item.snapshotId ? [`snapshot:${item.snapshotId}`] : []),
        ],
        model: 'flash',
        ...(targetProjectId ? { projectId: targetProjectId } : {}),
        ...(seedPrompt ? { prompt: [{ text: seedPrompt }] } : {}),
      };

      const created = await callConversationService('CreateConversation', createBody, conn);
      const convId = created?.conversation?.id || '';

      results.push({
        id: item.id,
        sourceIds: item.sourceIds,
        title: finalTitle,
        snapshotId: item.snapshotId,
        conversationId: convId,
        projectId: targetProjectId || 'outside-of-project',
        projectName,
        folderPath: candidateFolder,
        folderExists,
        createdProject,
        placementReason,
        status: batch.combine && (item.sourceIds?.length || 0) > 1 ? 'merged' : 'imported',
        truncated: Boolean(item.truncated),
      });
    } catch (err) {
      results.push({
        id: item.id,
        sourceIds: item.sourceIds,
        title: item.title,
        status: 'failed',
        reason: err?.message || 'import-failed',
      });
    }
  }

  const updatedBatch = {
    ...batch,
    status: 'completed',
    completedAt: new Date().toISOString(),
    results,
  };

  if (dataDir && batch.batchId) {
    await saveImportBatch(dataDir, batch.batchId, updatedBatch);
  }

  return updatedBatch;
}
