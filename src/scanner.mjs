import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';

const execFileAsync = promisify(execFile);

const MAX_REGULAR_FILE = 16 * 1024 * 1024 * 1024; // 16 GiB ceiling (bounded slices read)
const SCAN_FULL_THRESHOLD = 10 * 1024 * 1024;     // <= 10 MiB parsed completely on scan
const SCAN_HEAD_BYTES = 384 * 1024;               // 384 KiB head slice for metadata / opening user msg
const SCAN_TAIL_BYTES = 8 * 1024 * 1024;          // 8 MiB tail slice on catalog scan
const READ_FULL_THRESHOLD = 48 * 1024 * 1024;     // <= 48 MiB parsed completely on detail read
const READ_TAIL_BYTES = 40 * 1024 * 1024;         // 40 MiB tail slice on detail read
const MAX_ACCUM_BYTES = 8 * 1024 * 1024;          // keep up to 8 MiB of clean message text per session
const MAX_ACCUM_MESSAGES = 4000;
const MAX_SINGLE_MSG_BYTES = 512 * 1024;
const MAX_TASKS_PER_SOURCE = 600;

const CONTENT_TYPES = new Set(['text', 'Text', 'input_text', 'output_text']);

function extractTextAndTools(content) {
  if (typeof content === 'string') return { text: content, tools: [] };
  if (!Array.isArray(content)) return { text: '', tools: [] };
  const parts = [];
  const tools = [];
  for (const b of content) {
    if (typeof b === 'string') {
      parts.push(b);
    } else if (b && typeof b === 'object') {
      if (CONTENT_TYPES.has(b.type) && typeof b.text === 'string') {
        parts.push(b.text);
      } else if (b.type === 'tool_use' && typeof b.name === 'string') {
        if (!tools.includes(b.name) && tools.length < 12) tools.push(b.name);
      }
    }
  }
  return { text: parts.filter(Boolean).join('\n'), tools };
}

const isChatRole = role => role === 'user' || role === 'assistant';
const safeJson = raw => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};
const toStamp = x => {
  if (typeof x === 'number') return x < 1e11 ? x * 1000 : x;
  if (typeof x === 'string' && x) {
    const n = Number(x);
    if (Number.isFinite(n) && n > 0) return n < 1e11 ? n * 1000 : n;
    return Date.parse(x);
  }
  return NaN;
};
const collapse = (v, max = 140) =>
  typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, max) : '';
const displayPath = p => (typeof p === 'string' && p.length > 0 && p.length < 2048 ? p : '');
const directoryName = p => p?.replace(/[/\\]+$/, '').split(/[/\\]/).pop() || '';
const rowId = (agent, id) => `${agent}-${createHash('sha256').update(String(id)).digest('hex').slice(0, 40)}`;
const track = v => (typeof v === 'string' && v && v.length <= 2048 ? v : '');
const dataDir = (v, fallback) => (typeof v === 'string' && isAbsolute(v) ? v : fallback);

function decodeClaudeFolderGroup(groupFolder) {
  if (!groupFolder) return '';
  const base = groupFolder.split('--claude-worktrees-')[0];
  const segments = base.split('-').filter(Boolean);
  return segments.at(-1) || groupFolder;
}

function normalizePathSlashes(p) {
  if (!p) return '';
  const isWin = /^[a-z]:[\\/]|^\\\\/i.test(p);
  const pathMod = isWin ? win32 : posix;
  const norm = pathMod.normalize(p);
  const rootLen = pathMod.parse(norm).root.length;
  return norm.length > rootLen && norm.endsWith(pathMod.sep) ? norm.slice(0, -1) : norm;
}

function parseRawProjectLocation(cwd, fallbackGroup) {
  const cleanCwd = normalizePathSlashes(cwd);
  if (cleanCwd) {
    const claudeWt = cleanCwd.match(/^(.*)[/\\]\.claude[/\\]worktrees[/\\]([^/\\]+)(?:[/\\].*)?$/);
    if (claudeWt) {
      const projectPath = normalizePathSlashes(claudeWt[1]);
      return {
        projectPath,
        group: directoryName(projectPath) || fallbackGroup || '未命名项目',
        worktree: claudeWt[2],
      };
    }
    const codexWt = cleanCwd.match(/[/\\]\.codex[/\\]worktrees[/\\]([^/\\]+)[/\\]([^/\\]+)(?:[/\\].*)?$/);
    if (codexWt) {
      return {
        projectPath: '',
        group: codexWt[2],
        worktree: codexWt[1],
      };
    }
    return {
      projectPath: cleanCwd,
      group: directoryName(cleanCwd) || fallbackGroup || '未命名项目',
      worktree: '',
    };
  }
  return {
    projectPath: '',
    group: fallbackGroup || '',
    worktree: '',
  };
}

function computeGroupKeys(tasks) {
  const nameToCanonicalPaths = new Map();
  for (const t of tasks) {
    if (t.projectPath && t.group) {
      const key = t.group.normalize('NFC').toLowerCase();
      if (!nameToCanonicalPaths.has(key)) nameToCanonicalPaths.set(key, new Map());
      const counts = nameToCanonicalPaths.get(key);
      counts.set(t.projectPath, (counts.get(t.projectPath) || 0) + 1);
    }
  }

  const bestPathForName = new Map();
  for (const [key, counts] of nameToCanonicalPaths.entries()) {
    let best = '';
    let bestCount = -1;
    for (const [p, c] of counts.entries()) {
      if (c > bestCount) {
        best = p;
        bestCount = c;
      }
    }
    if (best) bestPathForName.set(key, best);
  }

  for (const t of tasks) {
    const nameKey = (t.group || '').normalize('NFC').toLowerCase();
    if (!t.projectPath && nameKey && bestPathForName.has(nameKey)) {
      t.projectPath = bestPathForName.get(nameKey);
    }
    const pathKey = t.projectPath
      ? /^[a-z]:/i.test(t.projectPath)
        ? t.projectPath.toLowerCase()
        : t.projectPath
      : `name:${nameKey || 'no-workspace'}`;
    if (t.projectPath) {
      t.group = directoryName(t.projectPath) || t.group;
    }
    // Original dsh-agent-history-bridge per-source + workspace group key
    t.groupKey = JSON.stringify(['source-cwd', t.source, pathKey]);
    // Cross-agent merged folder group key
    t.folderGroupKey = `project:${pathKey}`;
  }
}

function cleanUserText(value, source) {
  if (!value) return '';
  let stripped = value
    .replace(/<external_codex_apps_open_page>[\s\S]*?<\/external_codex_apps_open_page>/gi, '')
    .trim();
  if (!stripped) return '';

  if (source === 'workbuddy' || source === 'codebuddy') {
    const uq = stripped.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/i);
    if (uq) return uq[1].trim();
    if (/Do not create a new automation for any trigger time/i.test(stripped)) {
      const marker = /(?:User query|用户请求|使用者請求)\s*[:：]\s*([\s\S]+)/i.exec(stripped);
      if (marker) return marker[1].trim();
    }
  }
  const agReq = stripped.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (agReq) return agReq[1].trim();

  if (/^This session is being continued from a previous conversation/i.test(stripped)) {
    return stripped.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '').trim();
  }
  if (
    /^\s*(?:# AGENTS\.md instructions for|<environment_context>|<system-reminder>|<local-command-(?:caveat|stdout)>|<command-name>|<permissions instructions>|<user_terminal_|<task-notification>)/i.test(
      stripped
    )
  ) {
    return '';
  }
  return stripped;
}

function createAccumulator(source, { maxBytes = MAX_ACCUM_BYTES, maxMessages = MAX_ACCUM_MESSAGES } = {}) {
  const messages = [];
  let bytes = 0;
  let dropped = false;

  function push(role, content, ts = 0) {
    if (!isChatRole(role)) return;
    const { text: rawText, tools } = extractTextAndTools(content);
    let value = role === 'user' ? cleanUserText(rawText, source) : rawText.trim();
    if (!value) return;
    let size = Buffer.byteLength(value);
    if (size > MAX_SINGLE_MSG_BYTES) {
      const b = Buffer.from(value);
      let i = b.length - MAX_SINGLE_MSG_BYTES;
      while (i < b.length && (b[i] & 0xc0) === 0x80) i++;
      value = '…[单条超长已截取尾部]\n' + b.subarray(i).toString('utf8');
      size = Buffer.byteLength(value);
      dropped = true;
    }
    const prev = messages.at(-1);
    if (prev && prev.role === role && prev.text === value) return;
    messages.push({
      role,
      text: value,
      size,
      ...(Number.isFinite(ts) && ts > 0 ? { ts: Math.trunc(ts) } : {}),
      ...(tools.length ? { tools } : {}),
    });
    bytes += size;
    while (bytes > maxBytes || messages.length > maxMessages) {
      const removed = messages.shift();
      bytes -= removed.size;
      dropped = true;
    }
  }

  return {
    push,
    result(extraTruncated = false) {
      return {
        messages: messages.map(({ role, text, ts, tools }) => ({
          role,
          text,
          ...(ts ? { ts } : {}),
          ...(tools ? { tools } : {}),
        })),
        bytes,
        truncated: dropped || extraTruncated,
      };
    },
  };
}

async function dirExists(p) {
  return (await lstat(p).catch(() => undefined))?.isDirectory() === true;
}

async function safeFile(root, file, max = MAX_REGULAR_FILE) {
  const rel = relative(root, file);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  const st = await lstat(file).catch(() => undefined);
  if (!st?.isFile() || st.isSymbolicLink() || st.size > max) return undefined;
  const canonical = await realpath(file).catch(() => undefined);
  const norm = s => (process.platform === 'win32' ? s.toLowerCase() : s);
  if (!canonical || norm(canonical) !== norm(resolve(file))) return undefined;
  return st;
}

async function filesUnder(root, depth, matches, maxFile = MAX_REGULAR_FILE) {
  if (!(await dirExists(root))) return [];
  let canonicalRoot;
  try {
    canonicalRoot = await realpath(root);
  } catch {
    return [];
  }
  let visited = 0;
  const found = [];
  async function visit(p, level) {
    if (visited >= 15000) return;
    let dir;
    try {
      dir = await readdir(p, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of dir) {
      if (++visited > 15000) return;
      if (entry.isSymbolicLink()) continue;
      const next = join(p, entry.name);
      if (entry.isDirectory() && level > 0) {
        if (/^(?:node_modules|\.git|subagents|tool-results|chunks|workflows|memory|images)$/i.test(entry.name)) {
          continue;
        }
        await visit(next, level - 1);
      } else if (entry.isFile() && matches(entry.name, next)) {
        const st = await safeFile(canonicalRoot, next, maxFile);
        if (st) found.push({ root: canonicalRoot, file: next, st });
      }
    }
  }
  await visit(canonicalRoot, depth);
  return found;
}

async function resolveBin(candidates) {
  const whichCmd = process.platform === 'win32' ? 'where' : 'which';
  for (const c of candidates) {
    if (isAbsolute(c)) {
      const st = await lstat(c).catch(() => undefined);
      if (st?.isFile()) return c;
    } else {
      try {
        const { stdout } = await execFileAsync(whichCmd, [c], { timeout: 2000 });
        const first = stdout.split(/\r?\n/)[0]?.trim();
        if (first) return first;
      } catch {
        /* ignore */
      }
    }
  }
  return undefined;
}

let cachedNodeSqlite;
async function getNodeSqlite() {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite;
  try {
    const mod = await import('node:sqlite');
    cachedNodeSqlite = mod?.DatabaseSync ? mod : null;
  } catch {
    cachedNodeSqlite = null;
  }
  return cachedNodeSqlite;
}

let cachedPythonBin;
async function getPythonBin() {
  if (cachedPythonBin !== undefined) return cachedPythonBin;
  cachedPythonBin =
    (await resolveBin(['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3', 'python3', 'python'])) ||
    null;
  return cachedPythonBin;
}

let cachedZstdBin;
async function getZstdBin() {
  if (cachedZstdBin !== undefined) return cachedZstdBin;
  cachedZstdBin =
    (await resolveBin(['/opt/homebrew/bin/zstd', '/usr/local/bin/zstd', '/usr/bin/zstd', 'zstd', 'zstd.exe'])) || null;
  return cachedZstdBin;
}

/**
 * Portable read-only SQLite query helper:
 * 1) Uses built-in `node:sqlite` on Node >= 22.5 (zero external dependencies on Windows/macOS/Linux).
 * 2) Falls back to Python's standard-library `sqlite3` (`mode=ro`) on Node 18..22.4.
 */
async function querySqliteReadOnly(dbPath, { nodeRunner, pyScript, pyArgs = [] }) {
  const nodeSqlite = await getNodeSqlite();
  if (nodeSqlite && nodeRunner) {
    try {
      const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;');
        return nodeRunner(db);
      } finally {
        db.close();
      }
    } catch {
      /* fallback to python */
    }
  }

  const py = await getPythonBin();
  if (!py || !pyScript) return null;
  const wrapper = `
import sqlite3, json, sys, pathlib
db_path = sys.argv[1]
uri = pathlib.Path(db_path).resolve().as_uri() + "?mode=ro"
con = sqlite3.connect(uri, uri=True, timeout=3.0)
con.row_factory = sqlite3.Row
con.execute("PRAGMA query_only = ON;")
try:
${pyScript
  .split('\n')
  .map(l => '    ' + l)
  .join('\n')}
finally:
    con.close()
`;
  try {
    const { stdout } = await execFileAsync(py, ['-I', '-c', wrapper, dbPath, ...pyArgs], {
      timeout: 8000,
      maxBuffer: 24 * 1024 * 1024,
    });
    return safeJson(stdout);
  } catch {
    return null;
  }
}

async function* streamLinesFromReadable(readable, { maxDecodedBytes = Infinity, discardFirst = false } = {}) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let decodedBytes = 0;
  let discard = discardFirst;
  const lineLimit = 6 * 1024 * 1024;
  for await (const chunk of readable) {
    decodedBytes += chunk.length;
    if (decodedBytes > maxDecodedBytes) return;
    const text = decoder.write(chunk);
    let from = 0;
    for (let i; (i = text.indexOf('\n', from)) !== -1; from = i + 1) {
      const pieceLen = i - from;
      if (!discard && buffer.length + pieceLen <= lineLimit) {
        yield buffer + text.slice(from, i);
      }
      discard = false;
      buffer = '';
    }
    if (!discard) {
      if (buffer.length + (text.length - from) <= lineLimit) {
        buffer += text.slice(from);
      } else {
        discard = true;
        buffer = '';
      }
    }
  }
  const last = buffer + decoder.end();
  if (!discard && last) yield last;
}

async function* streamLinesFromRange(filePath, startByte, endByte, discardFirstPartialLine) {
  if (endByte <= startByte) return;
  const stream = createReadStream(filePath, { start: startByte, end: endByte - 1 });
  try {
    yield* streamLinesFromReadable(stream, { discardFirst: discardFirstPartialLine });
  } finally {
    stream.destroy();
  }
}

async function* streamZstdLines(filePath, maxDecodedBytes) {
  if (typeof zlib.createZstdDecompress === 'function') {
    const fileStream = createReadStream(filePath);
    const decomp = zlib.createZstdDecompress();
    fileStream.on('error', err => decomp.destroy(err));
    fileStream.pipe(decomp);
    try {
      yield* streamLinesFromReadable(decomp, { maxDecodedBytes });
    } finally {
      decomp.destroy();
      fileStream.destroy();
    }
    return;
  }

  const zstd = await getZstdBin();
  if (!zstd) throw new Error('zstd-unavailable');
  const child = spawn(zstd, ['-dc', '--', filePath], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    yield* streamLinesFromReadable(child.stdout, { maxDecodedBytes });
  } finally {
    if (!child.killed) child.kill('SIGTERM');
  }
}

async function resolveClaudeMemoryDir(projectDir) {
  const direct = join(projectDir, 'memory');
  if (await dirExists(direct)) return direct;
  const dirName = basename(projectDir);
  if (dirName.includes('--claude-worktrees-')) {
    const baseName = dirName.split('--claude-worktrees-')[0];
    const parentMem = join(dirname(projectDir), baseName, 'memory');
    if (await dirExists(parentMem)) return parentMem;
  }
  return null;
}

async function readClaudeExtras(filePath, { includeContent = false } = {}) {
  const dir = dirname(filePath);
  const stem = basename(filePath).replace(/\.jsonl$/i, '');
  let customTitle = '';
  const titlePath = join(dir, stem, 'custom-title.json');
  try {
    const raw = await readFile(titlePath, 'utf8');
    const parsed = safeJson(raw);
    customTitle = collapse(parsed?.customTitle || parsed?.title || '');
  } catch {
    /* optional */
  }

  let memoryIndex = '';
  let memoryFiles = [];
  let memoryDocs = [];
  const memDir = await resolveClaudeMemoryDir(dir);
  if (memDir) {
    try {
      const entries = await readdir(memDir, { withFileTypes: true });
      memoryFiles = entries
        .filter(e => e.isFile() && e.name.endsWith('.md'))
        .map(e => e.name)
        .sort();
      if (memoryFiles.includes('MEMORY.md')) {
        memoryIndex = (await readFile(join(memDir, 'MEMORY.md'), 'utf8')).slice(0, 24 * 1024);
      }
      if (includeContent) {
        for (const name of memoryFiles.slice(0, 30)) {
          try {
            const content = (await readFile(join(memDir, name), 'utf8')).slice(0, 48 * 1024);
            memoryDocs.push({ name, content });
          } catch {
            /* skip */
          }
        }
      }
    } catch {
      /* optional */
    }
  }

  return {
    customTitle,
    hasMemory: memoryFiles.length > 0,
    memoryFiles,
    memoryIndex,
    memoryDocs,
  };
}

async function parseJsonlTask(source, ref, { mode = 'scan' } = {}) {
  const st = await safeFile(ref.root, ref.file, MAX_REGULAR_FILE);
  const endSize = st?.size;
  if (!st || !endSize) throw new Error('History file is unavailable');

  const isDetail = mode === 'detail';
  const primary = createAccumulator(source, {
    maxBytes: isDetail ? MAX_ACCUM_BYTES : 1536 * 1024,
    maxMessages: isDetail ? MAX_ACCUM_MESSAGES : 1200,
  });
  const alternate = createAccumulator(source, {
    maxBytes: isDetail ? MAX_ACCUM_BYTES : 1536 * 1024,
    maxMessages: isDetail ? MAX_ACCUM_MESSAGES : 1200,
  });

  let cwd = '';
  let title = '';
  let id = '';
  let firstUser = '';
  let updatedAt = 0;
  let oversized = false;

  const isCodex = source === 'codex';
  const pi = source === 'pi' ? { version: 0, entries: new Map(), leaf: '' } : null;

  const add = (bucket, role, content, ts) => {
    if (!firstUser && role === 'user') {
      const { text: raw } = extractTextAndTools(content);
      firstUser = collapse(cleanUserText(raw, source));
    }
    bucket.push(role, content, ts);
  };

  function consumeLine(line) {
    const o = safeJson(line.replace(/^\uFEFF/, ''));
    if (!o || Array.isArray(o) || typeof o !== 'object') return;
    const t = toStamp(o.timestamp ?? o.created_at ?? o.time);
    if (Number.isFinite(t) && t > 0) updatedAt = Math.max(updatedAt, t);

    if (isCodex) {
      const p = o.payload;
      if (!p || typeof p !== 'object') return;
      if (o.type === 'session_meta') {
        cwd = displayPath(p.cwd) || cwd;
        id = track(p.id ?? p.session_id) || id;
      }
      if (o.type === 'event_msg') {
        if (p.type === 'user_message' || p.type === 'agent_message') {
          add(primary, p.type === 'user_message' ? 'user' : 'assistant', p.message, t);
        } else if (p.type === 'item_completed') {
          if (p.item?.type === 'UserMessage') add(primary, 'user', p.item.content, t);
          else if (p.item?.type === 'AgentMessage') add(primary, 'assistant', p.item.content ?? p.item.text, t);
        }
      }
      if (o.type === 'response_item' && p.type === 'message') {
        add(alternate, p.role, p.content, t);
      }
    } else if (pi) {
      if (o.type === 'session' && !pi.version) {
        const version = o.version ?? 1;
        if (![1, 2, 3].includes(version) || !track(o.id)) return;
        pi.version = version;
        id = o.id;
        cwd = displayPath(o.cwd);
      } else if (pi.version) {
        if (o.type === 'session_info') title = collapse(o.name) || title;
        const role = o.type === 'message' ? o.message?.role : undefined;
        if (pi.version === 1) add(primary, role, o.message?.content, t);
        else if (track(o.id)) {
          if (pi.entries.size >= 30000) {
            oversized = true;
            return;
          }
          const { text: extracted } = isChatRole(role) ? extractTextAndTools(o.message?.content) : { text: '' };
          pi.entries.set(o.id, { parent: track(o.parentId), role, text: extracted, ts: t });
          pi.leaf = o.id;
        }
      }
    } else if (source === 'antigravity') {
      cwd ||= displayPath(o.cwd ?? o.workspace_path);
      if (o.type === 'USER_INPUT') add(primary, 'user', o.content, t);
      else if (o.type === 'PLANNER_RESPONSE') add(primary, 'assistant', o.content, t);
    } else {
      // Claude Code, WorkBuddy, CodeBuddy
      cwd ||= displayPath(o.cwd);
      id ||= track(o.sessionId);
      if (o.type === 'custom-title' || o.type === 'ai-title') {
        title = collapse(o.customTitle ?? o.aiTitle) || title;
      }
      if (o.type === 'message' && isChatRole(o.role)) {
        const meta = o.providerData;
        if (
          !(
            source === 'workbuddy' &&
            o.role === 'user' &&
            (meta?.isMeta === true || meta?.backgroundTaskNotification === true || meta?.isCompactInternal === true)
          )
        ) {
          add(primary, o.role, o.content, t);
        }
      } else if ((o.type === 'user' || o.type === 'assistant') && !o.isSidechain && !o.isMeta && o.message?.role === o.type) {
        add(primary, o.type, o.message.content, t);
      }
    }
  }

  const compressed = ref.file.endsWith('.zst');
  const fullThreshold = isDetail ? READ_FULL_THRESHOLD : SCAN_FULL_THRESHOLD;
  const tailBytes = isDetail ? READ_TAIL_BYTES : SCAN_TAIL_BYTES;

  if (compressed) {
    const cap = isDetail ? READ_FULL_THRESHOLD : SCAN_FULL_THRESHOLD * 2;
    for await (const line of streamZstdLines(ref.file, cap)) {
      consumeLine(line);
    }
  } else if (endSize <= fullThreshold || pi) {
    const maxRead = Math.min(endSize, READ_FULL_THRESHOLD);
    if (endSize > maxRead) oversized = true;
    for await (const line of streamLinesFromRange(ref.file, 0, maxRead, false)) {
      consumeLine(line);
    }
  } else {
    oversized = true;
    const headEnd = Math.min(endSize, SCAN_HEAD_BYTES);
    for await (const line of streamLinesFromRange(ref.file, 0, headEnd, false)) {
      consumeLine(line);
    }
    const tailStart = Math.max(headEnd, endSize - tailBytes);
    for await (const line of streamLinesFromRange(ref.file, tailStart, endSize, tailStart > 0)) {
      consumeLine(line);
    }
  }

  if (pi?.version >= 2) {
    const branch = [];
    const seen = new Set();
    let cursor = pi.leaf;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const entry = pi.entries.get(cursor);
      if (!entry) break;
      branch.push(entry);
      cursor = entry.parent;
    }
    if (cursor) oversized = true;
    for (const entry of branch.reverse()) add(primary, entry.role, entry.text, entry.ts);
  }

  let claudeExtras = null;
  if (source === 'claude') {
    claudeExtras = await readClaudeExtras(ref.file, { includeContent: isDetail });
    if (claudeExtras.customTitle) title = claudeExtras.customTitle;
  }

  const partial = oversized || (source === 'antigravity' && basename(ref.file) === 'transcript.jsonl');
  let transcript = primary.result(partial);
  if (isCodex && !transcript.messages.some(m => m.role === 'user')) {
    transcript = alternate.result(partial);
  }

  return {
    ...transcript,
    nativeId: id,
    title: title || firstUser,
    firstUser,
    cwd,
    updatedAt: updatedAt || st.mtimeMs,
    fileBytes: endSize,
    ...(claudeExtras?.hasMemory
      ? {
          hasMemory: true,
          memoryFiles: claudeExtras.memoryFiles,
          memoryIndex: claudeExtras.memoryIndex,
          ...(isDetail ? { memoryDocs: claudeExtras.memoryDocs } : {}),
        }
      : {}),
  };
}

async function loadCodexSqliteMeta(codexHome) {
  const dbFile = join(codexHome, 'state_5.sqlite');
  if (!((await lstat(dbFile).catch(() => undefined))?.isFile() === true)) return new Map();
  const rows = await querySqliteReadOnly(dbFile, {
    nodeRunner: db =>
      db
        .prepare(
          'SELECT id, rollout_path, updated_at, source, cwd, title, name, archived, git_branch, first_user_message FROM threads'
        )
        .all(),
    pyScript: `
rows = con.execute("""
    SELECT id, rollout_path, updated_at, source, cwd, title, name, archived, git_branch, first_user_message
    FROM threads
""").fetchall()
print(json.dumps([dict(r) for r in rows]))
`,
  });
  const map = new Map();
  if (Array.isArray(rows)) {
    for (const r of rows) {
      if (r.id) map.set(r.id, r);
      if (r.rollout_path) map.set(r.rollout_path, r);
    }
  }
  return map;
}

async function loadWorkbuddyMeta(root) {
  const dbFile = join(dirname(root), 'workbuddy.db');
  if (!((await lstat(dbFile).catch(() => undefined))?.isFile() === true)) return new Map();
  const rows = await querySqliteReadOnly(dbFile, {
    nodeRunner: db => {
      const schema = new Set(
        db
          .prepare('SELECT name FROM pragma_table_info(?)')
          .all('sessions')
          .map(r => r.name)
      );
      if (!schema.has('id')) return [];
      const cols = ['id', 'cwd', 'title', 'custom_title', 'updated_at', 'last_activity_at', 'deleted_at'];
      const sel = cols.map(c => (schema.has(c) ? `substr(${c},1,2048) AS ${c}` : `NULL AS ${c}`)).join(', ');
      return db.prepare(`SELECT ${sel} FROM sessions`).all();
    },
    pyScript: `
cols = {r["name"] for r in con.execute("PRAGMA table_info(sessions)").fetchall()}
if "id" not in cols:
    print("[]")
else:
    want = ["id", "cwd", "title", "custom_title", "updated_at", "last_activity_at", "deleted_at"]
    sel = ", ".join(f"substr({c},1,2048) AS {c}" if c in cols else f"NULL AS {c}" for c in want)
    out = [dict(r) for r in con.execute(f"SELECT {sel} FROM sessions").fetchall()]
    print(json.dumps(out))
`,
  });
  const map = new Map();
  if (Array.isArray(rows)) {
    for (const r of rows) if (r.id) map.set(r.id, r);
  }
  return map;
}

async function scanOpenCode(sources, tasks, home, env) {
  const defaultXdg =
    process.platform === 'win32' && env.LOCALAPPDATA ? env.LOCALAPPDATA : join(home, '.local', 'share');
  const dir = join(dataDir(env.XDG_DATA_HOME, defaultXdg), 'opencode');
  const file = dataDir(env.OPENCODE_DB, join(dir, 'opencode.db'));
  const found = (await lstat(file).catch(() => undefined))?.isFile() === true;
  let count = 0;
  let partial = false;
  if (found) {
    const rows = await querySqliteReadOnly(file, {
      nodeRunner: db => {
        const tables = new Set(
          db
            .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
            .all()
            .map(r => r.name)
        );
        const out = [];
        for (const modern of [true, false]) {
          const t = modern ? 'session_v2' : 'session';
          const mt = modern ? 'session_message' : 'message';
          const pt = modern ? 'session_part' : 'part';
          if (![t, mt, pt].every(n => tables.has(n))) continue;
          const srows = db
            .prepare(`SELECT id, title, directory, time_updated FROM ${t} ORDER BY time_updated DESC LIMIT 400`)
            .all();
          const countStmt = modern
            ? db.prepare("SELECT count(1) AS cnt FROM session_message WHERE session_id=? AND type IN ('user','assistant')")
            : db.prepare('SELECT count(1) AS cnt FROM message WHERE session_id=?');
          for (const s of srows) {
            const c = Number(countStmt.get(s.id)?.cnt || 0);
            if (c > 0) {
              out.push({
                id: s.id,
                title: s.title,
                cwd: s.directory,
                updatedAt: s.time_updated,
                modern,
                msgCount: c,
              });
            }
          }
        }
        return out;
      },
      pyScript: `
tables = {r["name"] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
out = []
for modern in (True, False):
    t = "session_v2" if modern else "session"
    mt = "session_message" if modern else "message"
    pt = "session_part" if modern else "part"
    if not {t, mt, pt}.issubset(tables):
        continue
    for s in con.execute(f"SELECT id, title, directory, time_updated FROM {t} ORDER BY time_updated DESC LIMIT 400").fetchall():
        sid = s["id"]
        if modern:
            cnt = con.execute("SELECT count(1) AS c FROM session_message WHERE session_id=? AND type IN ('user','assistant')", (sid,)).fetchone()["c"]
        else:
            cnt = con.execute("SELECT count(1) AS c FROM message WHERE session_id=?", (sid,)).fetchone()["c"]
        if cnt > 0:
            out.append({"id": sid, "title": s["title"], "cwd": s["directory"], "updatedAt": s["time_updated"], "modern": modern, "msgCount": cnt})
print(json.dumps(out))
`,
    });

    if (Array.isArray(rows)) {
      const seen = new Set();
      for (const r of rows) {
        if (!r.id || seen.has(r.id)) continue;
        seen.add(r.id);
        const ref = { root: dirname(file), file, kind: 'opencode-sqlite', modern: Boolean(r.modern), nativeId: r.id };
        const loc = parseRawProjectLocation(r.cwd, 'OpenCode');
        tasks.push({
          id: rowId('opencode', r.id),
          nativeId: r.id,
          source: 'opencode',
          title: collapse(r.title) || r.id.slice(0, 24),
          subtitle: '',
          group: loc.group || 'OpenCode',
          projectPath: loc.projectPath,
          groupKey: '',
          folderGroupKey: '',
          worktree: loc.worktree,
          cwd: displayPath(r.cwd),
          gitBranch: '',
          archived: false,
          hasMemory: false,
          memoryFileCount: 0,
          updatedAt: Math.trunc(toStamp(r.updatedAt) || Date.now()),
          bytes: 0,
          tokens: r.msgCount * 160,
          messageCount: r.msgCount,
          truncated: r.msgCount > 1500,
          _ref: ref,
        });
        count++;
      }
    } else {
      partial = true;
    }
  }
  sources.push(sourceState('opencode', 'OpenCode', count, found, partial));
}

async function readOpenCodeDetail(ref) {
  const rows = await querySqliteReadOnly(ref.file, {
    nodeRunner: db => {
      const msql = ref.modern
        ? "SELECT id, type AS role, substr(data,1,262144) AS data FROM session_message WHERE session_id=? AND type IN ('user','assistant') ORDER BY seq DESC LIMIT 1500"
        : 'SELECT id, NULL AS role, substr(data,1,262144) AS data FROM message WHERE session_id=? ORDER BY time_created DESC, id DESC LIMIT 1500';
      const psql = ref.modern
        ? "SELECT substr(data,1,32768) AS data FROM session_part WHERE message_id=? AND session_id=? AND type='text' ORDER BY ordinal LIMIT 120"
        : 'SELECT substr(data,1,32768) AS data FROM part WHERE message_id=? AND session_id=? ORDER BY id LIMIT 120';
      const mrows = db.prepare(msql).all(ref.nativeId);
      const pStmt = db.prepare(psql);
      const msgs = [];
      for (const r of mrows.reverse()) {
        const d = safeJson(r.data);
        if (!d) continue;
        const role = r.role || d.role;
        if (!isChatRole(role)) continue;
        let { text: txt } = extractTextAndTools(d.text ?? d.content);
        if (!txt) {
          const prows = pStmt.all(r.id, ref.nativeId);
          txt = prows
            .map(p => safeJson(p.data))
            .filter(p => p?.type === 'text' && !p.synthetic && !p.ignored && p.text)
            .map(p => extractTextAndTools(p.text).text)
            .filter(Boolean)
            .join('\n');
        }
        if (txt && txt.trim()) msgs.push({ role, text: txt.trim() });
      }
      return { messages: msgs, truncated: mrows.length >= 1500 };
    },
    pyScript: `
sid = sys.argv[2]
modern = sys.argv[3] == "1"
if modern:
    mrows = con.execute("SELECT id, type AS role, substr(data,1,262144) AS data FROM session_message WHERE session_id=? AND type IN ('user','assistant') ORDER BY seq DESC LIMIT 1500", (sid,)).fetchall()
else:
    mrows = con.execute("SELECT id, NULL AS role, substr(data,1,262144) AS data FROM message WHERE session_id=? ORDER BY time_created DESC, id DESC LIMIT 1500", (sid,)).fetchall()
msgs = []
for r in reversed(mrows):
    try:
        d = json.loads(r["data"])
    except Exception:
        continue
    role = r["role"] or d.get("role")
    if role not in ("user", "assistant"):
        continue
    txt = d.get("text") or d.get("content") or ""
    if isinstance(txt, list):
        txt = "\\n".join(b.get("text","") for b in txt if isinstance(b, dict) and b.get("text"))
    if not txt:
        if modern:
            prows = con.execute("SELECT substr(data,1,32768) AS data FROM session_part WHERE message_id=? AND session_id=? AND type='text' ORDER BY ordinal LIMIT 120", (r["id"], sid)).fetchall()
        else:
            prows = con.execute("SELECT substr(data,1,32768) AS data FROM part WHERE message_id=? AND session_id=? ORDER BY id LIMIT 120", (r["id"], sid)).fetchall()
        parts = []
        for p in prows:
            try:
                pd = json.loads(p["data"])
                if pd.get("type") == "text" and not pd.get("synthetic") and not pd.get("ignored") and pd.get("text"):
                    parts.append(str(pd["text"]))
            except Exception:
                pass
        txt = "\\n".join(parts)
    if isinstance(txt, str) and txt.strip():
        msgs.append({"role": role, "text": txt.strip()})
print(json.dumps({"messages": msgs, "truncated": len(mrows) >= 1500}))
`,
    pyArgs: [ref.nativeId, ref.modern ? '1' : '0'],
  });
  if (!rows) throw new Error('History database is unavailable');
  return rows;
}

function sourceState(id, name, count, found, partial) {
  const status = count ? (partial ? 'partial' : 'ready') : found ? 'unsupported' : 'not-found';
  return { id, name, count, status };
}

function estimateTokens(messages) {
  return messages.reduce(
    (sum, m) => sum + Math.ceil(m.text.length / 4) + Math.ceil(Buffer.byteLength(m.text) / 12),
    0
  );
}

function buildPublicSummary(source, nativeId, parsed, ref, extra = {}) {
  const { title, firstUser, cwd, updatedAt, fileBytes, bytes, messages, truncated, hasMemory, memoryFiles } = parsed;
  const fallbackGroup =
    source === 'claude' ? decodeClaudeFolderGroup(ref.group) : source === 'antigravity' ? '' : ref.group || '';
  const loc = parseRawProjectLocation(cwd, fallbackGroup);
  return {
    id: rowId(source, nativeId),
    nativeId,
    source,
    title: title || firstUser || nativeId.slice(0, 24),
    subtitle: firstUser && firstUser !== title ? firstUser : '',
    group: loc.group,
    projectPath: loc.projectPath,
    groupKey: '',
    folderGroupKey: '',
    worktree: loc.worktree,
    cwd,
    gitBranch: extra.gitBranch || '',
    archived: Boolean(extra.archived),
    hasMemory: Boolean(hasMemory),
    memoryFileCount: memoryFiles?.length || 0,
    updatedAt: Math.trunc(updatedAt),
    bytes: fileBytes ?? bytes,
    tokens: estimateTokens(messages),
    messageCount: messages.length,
    truncated: Boolean(truncated),
    _ref: ref,
  };
}

export async function scanHistory({ home = homedir(), env = process.env, includeSubagents = false } = {}) {
  const claude = dataDir(env.CLAUDE_CONFIG_DIR, join(home, '.claude'));
  const codex = dataDir(env.CODEX_HOME, join(home, '.codex'));
  const wb = ['.workbuddy', '.workbuddy-ai'].map(n => join(home, n, 'projects'));
  const cb = [
    join(dataDir(env.CODEBUDDY_CONFIG_DIR, join(home, '.codebuddy')), 'projects'),
    join(home, '.codebuddycn', 'projects'),
  ];
  const cbDetected = [
    join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'CodeBuddy CN'),
    join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'CodeBuddy'),
  ];
  const agNames = ['antigravity', 'antigravity-ide', 'antigravity-cli'];
  const ag = agNames.map(n => join(home, '.gemini', n, 'brain'));

  const codexMeta = await loadCodexSqliteMeta(codex);
  const sources = [];
  const tasks = [];

  const configured = [
    ['claude', 'Claude Code', [join(claude, 'projects')], 1, n => /\.jsonl$/i.test(n), []],
    [
      'codex',
      'Codex',
      [join(codex, 'sessions'), join(codex, 'archived_sessions')],
      3,
      n => /^rollout-.*\.jsonl(?:\.zst)?$/i.test(n),
      [],
    ],
    [
      'workbuddy',
      'WorkBuddy',
      wb,
      1,
      n => /\.(?:jsonl|ndjson)$/i.test(n) && !/\.file-rollback\.ndjson$/i.test(n),
      [],
    ],
    ['codebuddy', 'CodeBuddy', cb, 1, n => /\.(?:jsonl|ndjson)$/i.test(n), cbDetected],
    [
      'antigravity',
      'Antigravity',
      ag,
      3,
      (n, f) =>
        /^transcript(?:_full)?\.jsonl$/.test(n) &&
        basename(dirname(f)) === 'logs' &&
        basename(dirname(dirname(f))) === '.system_generated',
      agNames.map(n => join(home, '.gemini', n)),
    ],
    [
      'pi',
      'Pi',
      [join(dataDir(env.PI_CODING_AGENT_DIR, join(home, '.pi', 'agent')), 'sessions')],
      1,
      n => /\.jsonl$/i.test(n),
      [],
    ],
  ];

  for (const [source, name, roots, depth, matches, detectedRoots] of configured) {
    const batches = await Promise.all(roots.map(root => filesUnder(root, depth, matches, MAX_REGULAR_FILE)));
    let candidates = batches.flat();
    const wbMeta =
      source === 'workbuddy'
        ? new Map(await Promise.all(roots.map(async root => [root, await loadWorkbuddyMeta(root)])))
        : null;

    if (source === 'antigravity') {
      const preferred = new Map();
      for (const entry of candidates) {
        const key = dirname(entry.file);
        if (!preferred.has(key) || basename(entry.file) === 'transcript_full.jsonl') preferred.set(key, entry);
      }
      candidates = [...preferred.values()];
    }

    candidates.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
    const found =
      candidates.length > 0 || (await Promise.all([...roots, ...detectedRoots].map(dirExists))).some(Boolean);

    let count = 0;
    let partial = false;
    const seen = new Set();

    for (const { root, file } of candidates) {
      if (count >= MAX_TASKS_PER_SOURCE) {
        partial = true;
        break;
      }
      const rel = relative(root, file).split(sep);
      const stem = basename(file).replace(/\.(?:jsonl(?:\.zst)?|ndjson)$/i, '');

      const wbRow = wbMeta?.get(root)?.get(stem);
      if (wbRow?.deleted_at && wbRow.deleted_at !== '0') continue;

      let codexRow = null;
      if (source === 'codex') {
        const uuidMatch = stem.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
        codexRow = codexMeta.get(file) || (uuidMatch ? codexMeta.get(uuidMatch[1]) : null);
        if (!includeSubagents && codexRow?.source && /"subagent"|"guardian"/i.test(String(codexRow.source))) {
          continue;
        }
      }

      const ref = { root, file, group: rel.length >= 2 ? rel[0] : '' };
      let parsed;
      try {
        parsed = await parseJsonlTask(source, ref, { mode: 'scan' });
      } catch {
        partial = true;
        continue;
      }

      if (!parsed.messages.length) continue;

      const nativeId =
        (wbRow ? stem : codexRow?.id || parsed.nativeId) || (source === 'antigravity' ? rel[0] : stem);
      if (seen.has(nativeId)) continue;
      seen.add(nativeId);

      if (wbRow) {
        parsed.title = collapse(wbRow.custom_title) || collapse(wbRow.title) || parsed.title;
        parsed.cwd = displayPath(wbRow.cwd) || parsed.cwd;
        parsed.updatedAt = Math.max(
          parsed.updatedAt,
          ...[wbRow.last_activity_at, wbRow.updated_at].map(v => toStamp(v) || 0)
        );
      }

      const extra = {};
      if (codexRow) {
        parsed.title = collapse(codexRow.name) || collapse(codexRow.title) || parsed.title;
        parsed.cwd = displayPath(codexRow.cwd) || parsed.cwd;
        parsed.updatedAt = Math.max(parsed.updatedAt, toStamp(codexRow.updated_at) || 0);
        extra.gitBranch = collapse(codexRow.git_branch || '', 80);
        extra.archived = Boolean(codexRow.archived) || file.includes(`${sep}archived_sessions${sep}`);
      }

      if (parsed.truncated) partial = true;
      tasks.push(buildPublicSummary(source, nativeId, parsed, ref, extra));
      count++;
    }

    sources.push(sourceState(source, name, count, found, partial));
  }

  await scanOpenCode(sources, tasks, home, env);
  computeGroupKeys(tasks);
  tasks.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  return { sources, tasks };
}

export async function readHistory(task) {
  const ref = task._ref;
  if (!ref) throw new Error('Task reference missing');
  if (ref.kind === 'opencode-sqlite') {
    const res = await readOpenCodeDetail(ref);
    return { ...res, memoryIndex: '', memoryDocs: [] };
  }
  const parsed = await parseJsonlTask(task.source, ref, { mode: 'detail' });
  return {
    messages: parsed.messages,
    truncated: Boolean(parsed.truncated),
    memoryIndex: parsed.memoryIndex || '',
    memoryDocs: parsed.memoryDocs || [],
  };
}
