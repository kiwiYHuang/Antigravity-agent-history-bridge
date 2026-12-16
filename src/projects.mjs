import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, parse, posix, resolve, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function getProjectsConfigDir(customDir = '') {
  return customDir || process.env.AHB_PROJECTS_DIR || join(homedir(), '.gemini', 'config', 'projects');
}

export function cleanFsPath(p) {
  if (!p || typeof p !== 'string') return '';
  const trimmed = p.trim();
  if (!trimmed) return '';
  const isWin = /^[a-z]:[\\/]|^\\\\/i.test(trimmed);
  const mod = isWin ? win32 : posix;
  const norm = mod.normalize(trimmed);
  const rootLen = mod.parse(norm).root.length;
  return norm.length > rootLen && norm.endsWith(mod.sep) ? norm.slice(0, -1) : norm;
}

export function pathCompareKey(p) {
  const clean = cleanFsPath(p);
  if (!clean) return '';
  const isCaseInsensitive = process.platform === 'darwin' || process.platform === 'win32' || /^[a-z]:[\\/]/i.test(clean);
  const nfc = clean.normalize('NFC');
  return isCaseInsensitive ? nfc.toLowerCase() : nfc;
}

export function uriToFsPath(uri) {
  if (!uri || typeof uri !== 'string') return '';
  if (!uri.startsWith('file://')) return cleanFsPath(uri);
  try {
    return cleanFsPath(fileURLToPath(uri));
  } catch {
    try {
      const stripped = uri.replace(/^file:\/\//i, '');
      const decoded = decodeURIComponent(stripped);
      return cleanFsPath(/^[\\/][a-z]:[\\/]/i.test(decoded) ? decoded.slice(1) : decoded);
    } catch {
      return '';
    }
  }
}

export function fsPathToUri(fsPath) {
  const clean = cleanFsPath(resolve(fsPath));
  const href = pathToFileURL(clean).href;
  return href.endsWith('/') && clean.length > parse(clean).root.length ? href.slice(0, -1) : href;
}

export async function checkDirectoryExists(dirPath) {
  const clean = cleanFsPath(dirPath);
  if (!clean) return { exists: false, reason: 'empty' };
  try {
    const st = await stat(clean);
    return st.isDirectory() ? { exists: true, reason: 'ok' } : { exists: false, reason: 'not-directory' };
  } catch (err) {
    const code = err?.code || 'ERR';
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EINVAL' || code === 'ENAMETOOLONG') {
      return { exists: false, reason: code };
    }
    if (code === 'EPERM' || code === 'EACCES') {
      return { exists: null, reason: code };
    }
    return { exists: false, reason: code };
  }
}

async function hasGitMarker(dirPath) {
  try {
    await stat(join(dirPath, '.git'));
    return true;
  } catch {
    return false;
  }
}

export async function readRegisteredProjects(projectsDir = getProjectsConfigDir()) {
  const projects = [];
  const byId = new Map();
  const byPathKey = new Map();

  let entries = [];
  try {
    entries = await readdir(projectsDir, { withFileTypes: true });
  } catch {
    return { projectsDir, projects, byId, byPathKey };
  }

  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const filePath = join(projectsDir, ent.name);
    try {
      const raw = await readFile(filePath, 'utf8');
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object') continue;
      if (data?.sidecar?.sidecarId) continue;

      const id = String(data.id || ent.name.slice(0, -5)).trim();
      if (!id) continue;

      const resources = Array.isArray(data?.projectResources?.resources) ? data.projectResources.resources : [];
      const folderPaths = resources
        .map(r => uriToFsPath(r?.folderUri || ''))
        .filter(Boolean);

      const primaryPath = folderPaths[0] || '';
      const name = String(data.name || (primaryPath ? basename(primaryPath) : id)).trim();
      const record = {
        id,
        name,
        folderPaths,
        primaryPath,
        filePath,
      };
      projects.push(record);
      byId.set(id, record);
      for (const fp of folderPaths) {
        const key = pathCompareKey(fp);
        if (key && !byPathKey.has(key)) {
          byPathKey.set(key, record);
        }
      }
    } catch {
      /* ignore malformed project file */
    }
  }

  projects.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  return { projectsDir, projects, byId, byPathKey };
}

export async function resolveGitRootIfSubdir(rawDirPath, registeredByPathKey = new Map()) {
  const clean = cleanFsPath(rawDirPath);
  if (!clean) return '';
  if (registeredByPathKey.has(pathCompareKey(clean))) return clean;
  if (await hasGitMarker(clean)) return clean;

  const homeKey = pathCompareKey(homedir());
  let cur = clean;
  for (let depth = 0; depth < 6; depth++) {
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    const parentKey = pathCompareKey(parent);
    if (!parentKey || parentKey === homeKey) break;
    const rootLen = parse(parent).root.length;
    if (parent.length <= rootLen) break;

    if (registeredByPathKey.has(parentKey) && (await hasGitMarker(parent))) {
      return parent;
    }
    if (await hasGitMarker(parent)) {
      return parent;
    }
    cur = parent;
  }
  return clean;
}

export async function inspectFolderPlacement(rawPath, registered) {
  const clean = cleanFsPath(rawPath);
  if (!clean) {
    return {
      rawPath: '',
      folderPath: '',
      folderExists: false,
      projectId: '',
      projectName: '',
      status: 'no-folder',
    };
  }

  const check = await checkDirectoryExists(clean);
  if (check.exists === false) {
    return {
      rawPath: clean,
      folderPath: clean,
      folderExists: false,
      projectId: '',
      projectName: '',
      status: 'missing-folder',
    };
  }

  if (check.exists === null) {
    const directHit = registered?.byPathKey?.get(pathCompareKey(clean));
    if (directHit) {
      return {
        rawPath: clean,
        folderPath: directHit.primaryPath || clean,
        folderExists: true,
        projectId: directHit.id,
        projectName: directHit.name,
        status: 'existing-project',
      };
    }
    return {
      rawPath: clean,
      folderPath: clean,
      folderExists: null,
      projectId: '',
      projectName: basename(clean) || 'Project',
      status: 'unknown-perm',
    };
  }

  const folderPath = await resolveGitRootIfSubdir(clean, registered?.byPathKey);
  const hit = registered?.byPathKey?.get(pathCompareKey(folderPath));
  if (hit) {
    return {
      rawPath: clean,
      folderPath,
      folderExists: true,
      projectId: hit.id,
      projectName: hit.name,
      status: 'existing-project',
    };
  }

  return {
    rawPath: clean,
    folderPath,
    folderExists: true,
    projectId: '',
    projectName: basename(folderPath) || 'Project',
    status: 'auto-create-project',
  };
}

export async function annotateTasksWithFolderStatus(tasks, projectsDir = getProjectsConfigDir()) {
  const registered = await readRegisteredProjects(projectsDir);
  const cache = new Map();

  for (const t of tasks) {
    const raw = cleanFsPath(t.projectPath || t.cwd || '');
    const key = pathCompareKey(raw);
    let placement = cache.get(key);
    if (!placement) {
      placement = await inspectFolderPlacement(raw, registered);
      cache.set(key, placement);
    }
    t.folderExists = placement.folderExists === true;
    t.folderPlacementStatus = placement.status;
    t.resolvedFolderPath = placement.folderPath;
    t.resolvedProjectName = placement.projectName;
    t.matchedProjectId = placement.projectId;
  }

  return registered;
}

export async function ensureAntigravityProject(
  folderPath,
  { projectsDir = getProjectsConfigDir(), registered = null, preferredName = '' } = {}
) {
  const clean = cleanFsPath(folderPath);
  if (!clean) throw new Error('folderPath is required to ensure Antigravity project');

  const reg = registered || (await readRegisteredProjects(projectsDir));
  const key = pathCompareKey(clean);
  const existing = reg.byPathKey.get(key);
  if (existing) {
    return {
      projectId: existing.id,
      projectName: existing.name,
      folderPath: clean,
      created: false,
    };
  }

  const baseName = String(preferredName || basename(clean) || 'Project').trim();
  const takenNames = new Set(reg.projects.map(p => p.name.normalize('NFC').toLowerCase()));
  let finalName = baseName;
  if (takenNames.has(finalName.normalize('NFC').toLowerCase())) {
    const parentLabel = basename(dirname(clean));
    const candidate = parentLabel ? `${baseName} (${parentLabel})` : `${baseName} (2)`;
    finalName = candidate;
    let suffix = 2;
    while (takenNames.has(finalName.normalize('NFC').toLowerCase())) {
      finalName = `${candidate} ${suffix++}`;
    }
  }

  const id = randomUUID();
  const filePath = join(projectsDir, `${id}.json`);
  const payload = {
    id,
    name: finalName,
    projectResources: {
      resources: [
        {
          folderUri: fsPathToUri(clean),
        },
      ],
    },
    permissionGrants: {
      v2Migrated: true,
    },
    settings: {},
    isWorkspaceOnly: false,
  };

  await mkdir(projectsDir, { recursive: true });
  await writeFile(filePath, JSON.stringify(payload, null, 2), 'utf8');

  const record = {
    id,
    name: finalName,
    folderPaths: [clean],
    primaryPath: clean,
    filePath,
  };
  reg.projects.push(record);
  reg.byId.set(id, record);
  reg.byPathKey.set(key, record);

  return {
    projectId: id,
    projectName: finalName,
    folderPath: clean,
    created: true,
  };
}
