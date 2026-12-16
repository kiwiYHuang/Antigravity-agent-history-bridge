import { execFile } from 'node:child_process';
import { cp, mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');

const pkg = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8'));
const version = pkg.version || '1.1.0';
const releaseDir = join(rootDir, 'release');
const stageRoot = join(releaseDir, '_stage');
const pluginStage = join(stageRoot, 'agent-history-bridge');

await rm(stageRoot, { recursive: true, force: true });
await mkdir(pluginStage, { recursive: true });

const runtimeItems = [
  'plugin.json',
  'mcp_config.json',
  'README.md',
  'LICENSE',
  'install.sh',
  'install.ps1',
  'assets',
  'bin',
  'dist',
  'skills',
];

for (const item of runtimeItems) {
  await cp(join(rootDir, item), join(pluginStage, item), { recursive: true });
}

const zipName = `agent-history-bridge-v${version}.zip`;
const zipPath = join(releaseDir, zipName);
await rm(zipPath, { force: true });

await execFileAsync('zip', ['-r', '-q', zipPath, 'agent-history-bridge'], { cwd: stageRoot });
await rm(stageRoot, { recursive: true, force: true });

console.log(`Packaged portable plugin archive: ${zipPath}`);
