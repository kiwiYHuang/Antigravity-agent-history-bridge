import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { scanHistory, readHistory } from '../src/scanner.mjs';
import { saveImportBatch } from '../src/importer.mjs';
import {
  ensureAntigravityProject,
  inspectFolderPlacement,
  readRegisteredProjects,
} from '../src/projects.mjs';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');

test('scanner detects synthetic multi-agent local histories and reads transcripts', async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), 'ahb-home-'));
  try {
    // 1. Claude Code fixture + custom-title.json + memory
    const claudeProj = join(fakeHome, '.claude', 'projects', '-Users-demo-myapp');
    await mkdir(join(claudeProj, 'sess-1'), { recursive: true });
    await mkdir(join(claudeProj, 'memory'), { recursive: true });
    await writeFile(join(claudeProj, 'sess-1', 'custom-title.json'), JSON.stringify({ customTitle: 'My Claude Task' }));
    await writeFile(join(claudeProj, 'memory', 'MEMORY.md'), '- Project note 1\n');
    await writeFile(
      join(claudeProj, 'sess-1.jsonl'),
      [
        JSON.stringify({ type: 'user', sessionId: 'sess-1', cwd: '/Users/demo/myapp', timestamp: '2026-12-10T10:00:00Z', message: { role: 'user', content: 'Hello from Claude' } }),
        JSON.stringify({ type: 'assistant', sessionId: 'sess-1', cwd: '/Users/demo/myapp', timestamp: '2026-12-10T10:01:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Reply from Claude' }] } }),
      ].join('\n')
    );

    // 2. Codex fixture
    const codexDir = join(fakeHome, '.codex', 'sessions', '2026', '12', '10');
    await mkdir(codexDir, { recursive: true });
    await writeFile(
      join(codexDir, 'rollout-2026-12-10T10-00-00-01a11111-2222-3333-4444-555555555555.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: '2026-12-10T11:00:00Z', payload: { id: '01a11111-2222-3333-4444-555555555555', cwd: '/Users/demo/myapp' } }),
        JSON.stringify({ type: 'event_msg', timestamp: '2026-12-10T11:00:01Z', payload: { type: 'user_message', message: 'Hello from Codex' } }),
        JSON.stringify({ type: 'event_msg', timestamp: '2026-12-10T11:00:05Z', payload: { type: 'agent_message', message: 'Reply from Codex' } }),
      ].join('\n')
    );

    // 3. Pi v2 tree fixture
    const piDir = join(fakeHome, '.pi', 'agent', 'sessions');
    await mkdir(piDir, { recursive: true });
    await writeFile(
      join(piDir, 'pi-1.jsonl'),
      [
        JSON.stringify({ type: 'session', version: 2, id: 'pi-1', cwd: '/Users/demo/pi-proj' }),
        JSON.stringify({ type: 'session_info', name: 'Pi Session' }),
        JSON.stringify({ type: 'message', id: 'm1', parentId: '', message: { role: 'user', content: 'Hi Pi' } }),
        JSON.stringify({ type: 'message', id: 'm2', parentId: 'm1', message: { role: 'assistant', content: 'Hi from Pi' } }),
      ].join('\n')
    );

    // 4. Antigravity plaintext transcript fixture
    const agLogs = join(fakeHome, '.gemini', 'antigravity', 'brain', 'conv-123', '.system_generated', 'logs');
    await mkdir(agLogs, { recursive: true });
    await writeFile(
      join(agLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-10T12:00:00Z', content: '<USER_REQUEST>\nHello AGY\n</USER_REQUEST>' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-10T12:00:05Z', content: 'Hello from AGY' }),
      ].join('\n')
    );

    const res = await scanHistory({ home: fakeHome, env: {} });
    assert.equal(res.tasks.length, 4);
    const claudeTask = res.tasks.find(t => t.source === 'claude');
    const codexTask = res.tasks.find(t => t.source === 'codex');
    assert.equal(claudeTask.title, 'My Claude Task');
    assert.equal(claudeTask.hasMemory, true);
    assert.equal(claudeTask.folderGroupKey, codexTask.folderGroupKey, 'Same folder shares folderGroupKey');
    assert.notEqual(claudeTask.groupKey, codexTask.groupKey, 'Per-agent groupKey stays separate');

    const detail = await readHistory(claudeTask);
    assert.equal(detail.messages.length, 2);
    assert.equal(detail.memoryDocs.length, 1);
  } finally {
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test('folder-aware project placement matches existing projects, creates projects for existing folders, and falls back to outside-of-project only when folder is missing', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'ahb-proj-'));
  try {
    const projectsDir = join(sandbox, 'projects');
    const dataDir = join(sandbox, 'data');
    const existingRepo = join(sandbox, 'repos', 'demo-existing-app');
    const newRepo = join(sandbox, 'repos', 'demo-git-repo');
    const newRepoSubdir = join(newRepo, 'packages', 'client');
    const deletedRepo = join(sandbox, 'repos', 'demo-deleted-app');

    await mkdir(projectsDir, { recursive: true });
    await mkdir(existingRepo, { recursive: true });
    await mkdir(join(newRepo, '.git'), { recursive: true });
    await mkdir(newRepoSubdir, { recursive: true });

    // Pre-register demo-existing-app project
    const existingPid = '11111111-2222-4333-8444-555555555555';
    await writeFile(
      join(projectsDir, `${existingPid}.json`),
      JSON.stringify({
        id: existingPid,
        name: 'demo-existing-app',
        projectResources: { resources: [{ folderUri: pathToFileURL(existingRepo).href }] },
        permissionGrants: { v2Migrated: true },
        settings: {},
        isWorkspaceOnly: false,
      })
    );

    const reg = await readRegisteredProjects(projectsDir);
    const pExisting = await inspectFolderPlacement(existingRepo, reg);
    assert.equal(pExisting.status, 'existing-project');
    assert.equal(pExisting.projectId, existingPid);
    assert.equal(pExisting.folderExists, true);

    const pGitSub = await inspectFolderPlacement(newRepoSubdir, reg);
    assert.equal(pGitSub.status, 'auto-create-project');
    assert.equal(pGitSub.folderPath, newRepo, 'Subdirectory inside git repo snaps to git root');
    assert.equal(pGitSub.projectName, 'demo-git-repo');
    assert.equal(pGitSub.folderExists, true);

    const pMissing = await inspectFolderPlacement(deletedRepo, reg);
    assert.equal(pMissing.status, 'missing-folder');
    assert.equal(pMissing.folderExists, false);
    assert.equal(pMissing.projectId, '');

    // Mock ConversationService HTTP server to test full --import-batch CLI flow
    const createdConvs = [];
    const httpServer = createServer(async (req, res) => {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

      if (req.url === '/product.v1.ConversationService/ListConversations') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversations: [] }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        const record = {
          id: `conv-${createdConvs.length + 1}`,
          body,
        };
        createdConvs.push(record);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            conversation: {
              id: record.id,
              metadata: { projectId: body.projectId || 'outside-of-project' },
              annotations: { title: body.title },
            },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise(resolveListen => httpServer.listen(0, '127.0.0.1', resolveListen));
    const port = httpServer.address().port;

    try {
      const batchId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      await saveImportBatch(dataDir, batchId, {
        batchId,
        targetMode: 'auto',
        seedHistoryView: false,
        items: [
          {
            id: 't1',
            sourceIds: ['t1'],
            snapshotId: '11111111-1111-8111-a111-111111111111',
            title: 'Sprint1 Auth Refactor',
            source: 'claude',
            sourceName: 'Claude Code',
            group: 'demo-existing-app',
            rawProjectPath: existingRepo,
            resolvedFolderPath: existingRepo,
            folderExists: true,
            resolvedProjectName: 'demo-existing-app',
            messageCount: 42,
          },
          {
            id: 't2',
            sourceIds: ['t2'],
            snapshotId: '22222222-2222-8222-a222-222222222222',
            title: 'Feature Planning',
            source: 'claude',
            sourceName: 'Claude Code',
            group: 'demo-git-repo',
            rawProjectPath: newRepo,
            resolvedFolderPath: newRepo,
            folderExists: true,
            resolvedProjectName: 'demo-git-repo',
            messageCount: 100,
          },
          {
            id: 't3',
            sourceIds: ['t3'],
            snapshotId: '33333333-3333-8333-a333-333333333333',
            title: 'Feature Planning',
            source: 'codex',
            sourceName: 'Codex',
            group: 'demo-git-repo',
            rawProjectPath: newRepo,
            resolvedFolderPath: newRepo,
            folderExists: true,
            resolvedProjectName: 'demo-git-repo',
            messageCount: 55,
          },
          {
            id: 't4',
            sourceIds: ['t4'],
            snapshotId: '44444444-4444-8444-a444-444444444444',
            title: 'Legacy Bug Investigation',
            source: 'claude',
            sourceName: 'Claude Code',
            group: 'demo-deleted-app',
            rawProjectPath: deletedRepo,
            resolvedFolderPath: deletedRepo,
            folderExists: false,
            resolvedProjectName: '',
            messageCount: 18,
          },
        ],
      });

      const { stdout } = await execFileAsync(
        process.execPath,
        [
          join(rootDir, 'bin', 'launcher.cjs'),
          `--import-batch=${batchId}`,
          `--data_dir=${dataDir}`,
          `--projects_dir=${projectsDir}`,
        ],
        {
          env: {
            ...process.env,
            ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
            ANTIGRAVITY_CSRF_TOKEN: 'test-token',
          },
        }
      );

      const summary = JSON.parse(stdout);
      assert.equal(summary.imported, 4);
      assert.equal(createdConvs.length, 4);

      // 1) Matched existing demo-existing-app project
      assert.equal(createdConvs[0].body.projectId, existingPid);
      assert.equal(createdConvs[0].body.title, 'Sprint1 Auth Refactor');

      // 2) Auto-created demo-git-repo project and reused same projectId for both sessions
      const newRepoPid = createdConvs[1].body.projectId;
      assert.ok(newRepoPid && newRepoPid !== existingPid);
      assert.equal(createdConvs[1].body.title, 'Feature Planning');
      assert.equal(createdConvs[2].body.projectId, newRepoPid, 'Second task reuses newly created projectId');
      assert.equal(createdConvs[2].body.title, 'Codex-Feature Planning', 'Duplicate title in same project gets agent prefix');

      // Verify project JSON file was written cleanly
      const projFiles = await readdir(projectsDir);
      assert.equal(projFiles.length, 2);
      const newRepoJson = JSON.parse(await readFile(join(projectsDir, `${newRepoPid}.json`), 'utf8'));
      assert.equal(newRepoJson.name, 'demo-git-repo');

      // 3) Deleted folder fell back to outside-of-project (no projectId) while keeping real title
      assert.equal(createdConvs[3].body.projectId, undefined);
      assert.equal(createdConvs[3].body.title, 'Legacy Bug Investigation');
    } finally {
      await new Promise(resolveClose => httpServer.close(resolveClose));
    }
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test('cross-platform launcher.cjs starts MCP server and serves UI + tools over stdio', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ahb-data-'));
  try {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(rootDir, 'bin', 'launcher.cjs'), `--data_dir=${dataDir}`],
    });
    const client = new Client({ name: 'ahb-test-client', version: '1.2.0' }, { capabilities: {} });
    await client.connect(transport);

    const { tools } = await client.listTools();
    assert.equal(tools.length, 11);
    const openTool = tools.find(t => t.name === 'open_history_bridge');
    assert.equal(openTool._meta?.ui?.resourceUri, 'ui://agent-history-bridge/app.html');

    const { resources } = await client.listResources();
    assert.equal(resources[0].mimeType, 'text/html;profile=mcp-app');

    const htmlRes = await client.readResource({ uri: 'ui://agent-history-bridge/app.html' });
    assert.ok(htmlRes.contents[0].text.includes('Agent 历史接续'));

    await client.close();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
