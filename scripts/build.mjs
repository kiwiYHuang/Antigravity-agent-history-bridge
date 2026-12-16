import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const distDir = join(rootDir, 'dist');
await mkdir(distDir, { recursive: true });

// 1. Bundle standalone MCP server (zero runtime node_modules needed)
await esbuild.build({
  absWorkingDir: rootDir,
  entryPoints: ['src/server.mjs'],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'esm',
  outfile: join(distDir, 'server.mjs'),
  external: ['node:sqlite'],
  legalComments: 'none',
  banner: {
    js: "import { createRequire as __ahbCreateRequire } from 'node:module'; const require = __ahbCreateRequire(import.meta.url);",
  },
});

// 2. Bundle MCP App UI into single self-contained HTML
const uiBundle = await esbuild.build({
  absWorkingDir: rootDir,
  entryPoints: ['src/ui-entry.mjs'],
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'iife',
  minify: true,
  legalComments: 'none',
  write: false,
});

const jsCode = uiBundle.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');

const css = `
:root {
  color-scheme: light dark;
  --bg-0: var(--color-background-primary, light-dark(#f6f8fc, #11131a));
  --bg-1: var(--color-background-secondary, light-dark(#ffffff, #181b24));
  --bg-2: var(--color-background-tertiary, light-dark(#eef1f8, #212532));
  --ink-0: var(--color-text-primary, light-dark(#151824, #eef1fa));
  --ink-1: var(--color-text-secondary, light-dark(#565f77, #9da6bf));
  --line-0: var(--color-border-primary, light-dark(#dfe4f0, #2b3142));
  --line-1: var(--color-border-secondary, light-dark(#cbd3e6, #384057));
  --accent: light-dark(#3855d6, #8aa2ff);
  --accent-ink: light-dark(#ffffff, #101633);
  --accent-soft: color-mix(in srgb, var(--accent) 11%, var(--bg-1));
  --queue-accent: light-dark(#08776f, #69decf);
  --user-bubble: color-mix(in srgb, var(--accent) 10%, var(--bg-1));
  --agent-bubble: var(--bg-1);
  --err-ink: var(--color-text-danger, light-dark(#c62828, #ff7b7b));
  --ok-ink: var(--color-text-success, light-dark(#1b7e46, #6be39f));
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg-0);
  color: var(--ink-0);
  font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif);
  font-size: 13.5px;
  line-height: 1.55;
}
code, pre, .ahb-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
.ahb-shell {
  max-width: 1450px;
  margin: 0 auto;
  padding: 16px;
  display: grid;
  gap: 12px;
}
.ahb-shell-compact { padding: 8px; }
.ahb-hero {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
  flex-wrap: wrap;
  padding: 18px 20px;
  border-radius: 13px;
  border: 1px solid color-mix(in srgb, var(--accent) 24%, var(--line-0));
  background: linear-gradient(125deg, var(--accent-soft), var(--bg-1) 72%);
}
.ahb-hero-eyebrow {
  font-size: 11.5px;
  font-weight: 650;
  letter-spacing: 0.03em;
  text-transform: uppercase;
  color: var(--accent);
}
.ahb-hero-title {
  margin: 2px 0 6px;
  font-size: 23px;
  font-weight: 730;
  line-height: 1.25;
}
.ahb-hero p { margin: 0; max-width: 66ch; }
.ahb-hero-right { display: grid; justify-items: end; gap: 6px; }
.ahb-privacy-bar {
  padding: 9px 13px;
  border-radius: 9px;
  border: 1px solid var(--line-0);
  background: var(--bg-1);
}
.ahb-muted { color: var(--ink-1); }
.ahb-small { font-size: 12px; }
.ahb-err { color: var(--err-ink); }
.ahb-ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.ahb-banner {
  padding: 10px 14px;
  border-radius: 9px;
  border: 1px solid var(--line-0);
  background: var(--bg-1);
  font-size: 13px;
  overflow-wrap: anywhere;
}
.ahb-banner-err { border-color: color-mix(in srgb, var(--err-ink) 45%, var(--line-0)); color: var(--err-ink); }
.ahb-banner-ok { border-color: color-mix(in srgb, var(--ok-ink) 45%, var(--line-0)); }

.ahb-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.58fr) minmax(320px, 1fr);
  gap: 14px;
  align-items: start;
}
@media (max-width: 820px) {
  .ahb-grid { grid-template-columns: minmax(0, 1fr); }
  .ahb-hero-right { justify-items: start; }
}

.ahb-card {
  background: var(--bg-1);
  border: 1px solid var(--line-0);
  border-radius: 12px;
  overflow: hidden;
}
.ahb-card-head {
  padding: 12px 14px;
  display: grid;
  gap: 9px;
  border-bottom: 1px solid var(--line-0);
}
.ahb-head-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.ahb-tabs { display: flex; flex-wrap: wrap; gap: 6px; }
.ahb-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 11px;
  border-radius: 8px;
  border: 1px solid var(--line-0);
  background: var(--bg-0);
  color: var(--ink-0);
  font: inherit;
  cursor: pointer;
}
.ahb-tab.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 650;
}
.ahb-pill-num {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--bg-2);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}
.ahb-search, .ahb-opt-select select {
  width: 100%;
  min-height: 36px;
  padding: 6px 11px;
  border-radius: 8px;
  border: 1px solid var(--line-1);
  background: var(--bg-0);
  color: var(--ink-0);
  font: inherit;
}

.ahb-groups { max-height: 68vh; overflow: auto; }
.ahb-agent-sec { border-bottom: 2px solid var(--line-0); }
.ahb-agent-sec:last-child { border-bottom: 0; }
.ahb-agent-sechead {
  padding: 9px 14px;
  background: color-mix(in srgb, var(--accent) 6%, var(--bg-1));
  border-bottom: 1px solid var(--line-0);
}
.ahb-group { border-bottom: 1px solid var(--line-0); }
.ahb-group:last-child { border-bottom: 0; }
.ahb-group-bar {
  display: flex;
  align-items: center;
  background: var(--bg-2);
  padding: 4px 10px 4px 6px;
}
.ahb-check-wrap {
  width: 32px;
  height: 34px;
  display: grid;
  place-items: center;
  flex: none;
  cursor: pointer;
}
.ahb-check-wrap input {
  width: 16px;
  height: 16px;
  margin: 0;
  accent-color: var(--accent);
  cursor: pointer;
}
.ahb-group-toggle {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 6px;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.ahb-chevron { transition: transform 0.14s ease; display: inline-block; color: var(--ink-1); }
.ahb-chevron.open { transform: rotate(90deg); }
.ahb-group-info { flex: 1; min-width: 0; display: grid; gap: 1px; }
.ahb-group-titleline, .ahb-task-titleline {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex-wrap: wrap;
}
.ahb-group-count {
  font-size: 12px;
  color: var(--ink-1);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.ahb-src-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 5px;
  font-size: 11px;
  font-weight: 650;
  white-space: nowrap;
  flex: none;
}
.ahb-badge-claude { background: light-dark(#fff1e6, #382419); color: light-dark(#b54b14, #ffb085); }
.ahb-badge-codex { background: light-dark(#e6f9f3, #13332b); color: light-dark(#0a7558, #6de5c1); }
.ahb-badge-workbuddy { background: light-dark(#eef0ff, #22264a); color: light-dark(#3b49c4, #a7b4ff); }
.ahb-badge-codebuddy { background: light-dark(#e6f4ff, #142c44); color: light-dark(#0969b8, #7cc4ff); }
.ahb-badge-antigravity { background: light-dark(#f4ebff, #2f1d47); color: light-dark(#6f2dbd, #d1a6ff); }
.ahb-badge-opencode { background: light-dark(#fef8e1, #383014); color: light-dark(#8f6800, #ffd970); }
.ahb-badge-pi { background: light-dark(#ffeef2, #3d1b25); color: light-dark(#b32653, #ff99b8); }
.ahb-badge-other { background: var(--bg-2); color: var(--ink-1); }

.ahb-mini-pill, .ahb-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--bg-2);
  color: var(--ink-1);
  font-size: 11px;
  white-space: nowrap;
}
.ahb-pill-ok {
  background: color-mix(in srgb, var(--ok-ink) 13%, var(--bg-1));
  color: var(--ok-ink);
}
.ahb-pill-warn {
  background: light-dark(#fff6e5, #3a2b14);
  color: light-dark(#9c5700, #ffc470);
}

.ahb-task-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 12px 7px 6px;
  border-top: 1px solid var(--line-0);
}
.ahb-task-row:hover { background: color-mix(in srgb, var(--bg-2) 55%, transparent); }
.ahb-task-row.picked { background: var(--accent-soft); }
.ahb-task-row.viewing { outline: 1.5px solid var(--accent); outline-offset: -1.5px; }
.ahb-task-main { flex: 1; min-width: 0; cursor: pointer; display: grid; gap: 2px; }
.ahb-more-bar { padding: 8px 14px; border-top: 1px solid var(--line-0); }

.ahb-sidebar {
  border-color: color-mix(in srgb, var(--queue-accent) 28%, var(--line-0));
  padding: 14px;
  display: grid;
  gap: 11px;
}
.ahb-sidebar-head { display: flex; justify-content: space-between; align-items: center; }
.ahb-sidebar-head h2 { margin: 0; font-size: 15.5px; color: var(--queue-accent); }
.ahb-selected-list {
  max-height: 240px;
  overflow: auto;
  border: 1px solid var(--line-0);
  border-radius: 8px;
}
.ahb-sel-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--line-0);
}
.ahb-sel-item:last-child { border-bottom: 0; }
.ahb-sel-text { min-width: 0; flex: 1; display: grid; }
.ahb-icon-btn {
  border: 0;
  background: transparent;
  color: var(--ink-1);
  cursor: pointer;
  padding: 4px 6px;
  border-radius: 5px;
}
.ahb-icon-btn:hover { background: var(--bg-2); color: var(--ink-0); }

.ahb-options {
  display: grid;
  gap: 9px;
  padding-top: 6px;
  border-top: 1px solid var(--line-0);
}
.ahb-opt-check { display: flex; align-items: center; gap: 7px; font-size: 12.5px; cursor: pointer; }
.ahb-opt-check input { accent-color: var(--accent); }
.ahb-opt-select { display: grid; gap: 4px; font-size: 12.5px; }

.ahb-action-stack { display: grid; gap: 8px; }
.ahb-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 34px;
  padding: 5px 12px;
  border-radius: 8px;
  border: 1px solid var(--line-1);
  background: var(--bg-0);
  color: var(--ink-0);
  font: inherit;
  cursor: pointer;
  white-space: nowrap;
}
.ahb-btn:hover:not(:disabled) { background: var(--bg-2); }
.ahb-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.ahb-btn-sm { min-height: 28px; padding: 3px 9px; font-size: 12px; }
.ahb-btn-block { width: 100%; }
.ahb-btn-primary {
  background: var(--accent);
  color: var(--accent-ink);
  border-color: var(--accent);
  font-weight: 650;
}
.ahb-btn-primary:hover:not(:disabled) { background: color-mix(in srgb, var(--accent) 88%, #000); }

.ahb-results {
  display: grid;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--line-0);
  font-size: 12.5px;
}
.ahb-res-row { display: flex; justify-content: space-between; gap: 8px; }

.ahb-viewer {
  background: var(--bg-1);
  border: 1.5px solid color-mix(in srgb, var(--accent) 38%, var(--line-0));
  border-radius: 12px;
  overflow: hidden;
  display: grid;
}
.ahb-viewer-head {
  padding: 12px 16px;
  background: linear-gradient(90deg, var(--accent-soft), transparent 85%);
  border-bottom: 1px solid var(--line-0);
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
}
.ahb-viewer-topline { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: 4px; }
.ahb-viewer-h2 { margin: 0; font-size: 16.5px; font-weight: 700; }
.ahb-viewer-headactions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ahb-select-sm {
  max-width: 280px;
  height: 30px;
  padding: 2px 8px;
  border-radius: 7px;
  border: 1px solid var(--line-1);
  background: var(--bg-0);
  color: var(--ink-0);
  font-size: 12px;
}
.ahb-viewer-toolbar {
  padding: 8px 14px;
  border-bottom: 1px solid var(--line-0);
  background: var(--bg-2);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.ahb-seg {
  display: inline-flex;
  border: 1px solid var(--line-1);
  border-radius: 8px;
  overflow: hidden;
  background: var(--bg-0);
}
.ahb-seg-btn {
  border: 0;
  background: transparent;
  color: var(--ink-1);
  padding: 5px 11px;
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
}
.ahb-seg-btn.active { background: var(--accent); color: var(--accent-ink); font-weight: 650; }
.ahb-search-inline { display: flex; align-items: center; gap: 6px; flex: 1; min-width: 200px; max-width: 380px; }
.ahb-search-inline input {
  flex: 1;
  height: 29px;
  padding: 3px 9px;
  border-radius: 7px;
  border: 1px solid var(--line-1);
  background: var(--bg-0);
  color: var(--ink-0);
  font: inherit;
  font-size: 12.5px;
}
.ahb-viewer-quick { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ahb-pager {
  padding: 7px 14px;
  border-bottom: 1px solid var(--line-0);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12.5px;
}
.ahb-pager-btns { display: flex; gap: 5px; flex-wrap: wrap; }
.ahb-chat-list {
  max-height: 500px;
  overflow: auto;
  padding: 14px;
  display: grid;
  gap: 12px;
  background: var(--bg-0);
}
.ahb-viewer-standalone .ahb-chat-list { max-height: 540px; }
.ahb-bubble {
  padding: 10px 14px;
  border-radius: 11px;
  border: 1px solid var(--line-0);
  background: var(--agent-bubble);
  display: grid;
  gap: 6px;
}
.ahb-bubble-user {
  background: var(--user-bubble);
  border-color: color-mix(in srgb, var(--accent) 30%, var(--line-0));
  margin-left: min(36px, 5%);
}
.ahb-bubble-agent { margin-right: min(36px, 5%); }
.ahb-bubble-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; }
.ahb-bubble-who { font-weight: 700; }
.ahb-bubble-idx {
  font-family: ui-monospace, monospace;
  font-size: 11px;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--bg-2);
  color: var(--ink-1);
}
.ahb-tools-row { display: inline-flex; gap: 4px; flex-wrap: wrap; }
.ahb-tool-pill { font-size: 10.5px; padding: 0 5px; border-radius: 4px; border: 1px solid var(--line-0); color: var(--ink-1); }
.ahb-copy-msg {
  margin-left: auto;
  border: 0;
  background: transparent;
  color: var(--ink-1);
  font-size: 11.5px;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 4px;
}
.ahb-copy-msg:hover { background: var(--bg-2); color: var(--ink-0); }
.ahb-bubble-body { overflow-wrap: anywhere; font-size: 13.5px; }
.ahb-prose { white-space: pre-wrap; }
.ahb-icode { padding: 1px 5px; border-radius: 4px; background: var(--bg-2); font-size: 0.92em; }
.ahb-pre {
  margin: 6px 0;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--bg-2);
  border: 1px solid var(--line-0);
  overflow-x: auto;
  font-size: 12.2px;
}
.ahb-code-lang { display: block; font-size: 10.5px; color: var(--ink-1); margin-bottom: 4px; text-transform: uppercase; }
.ahb-hl { background: #ffd54f; color: #111; padding: 0 2px; border-radius: 2px; }
.ahb-mem-layout { display: grid; grid-template-columns: 220px minmax(0, 1fr); max-height: 480px; }
@media (max-width: 640px) { .ahb-mem-layout { grid-template-columns: 1fr; } }
.ahb-mem-nav { border-right: 1px solid var(--line-0); overflow: auto; background: var(--bg-2); padding: 6px; display: grid; gap: 3px; align-content: start; }
.ahb-mem-item {
  border: 0;
  background: transparent;
  color: var(--ink-0);
  text-align: left;
  padding: 6px 8px;
  border-radius: 6px;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ahb-mem-item.active { background: var(--accent); color: var(--accent-ink); font-weight: 600; }
.ahb-mem-body { overflow: auto; padding: 12px 16px; background: var(--bg-0); }
.ahb-mem-bar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
.ahb-mem-pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12.5px; line-height: 1.55; }
.ahb-empty { padding: 28px 16px; text-align: center; color: var(--ink-1); }
`;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Agent 历史接续</title>
  <style>${css}</style>
</head>
<body>
  <div id="app"></div>
  <script>${jsCode}</script>
</body>
</html>`;

await writeFile(join(distDir, 'app.html'), html, 'utf8');
console.log('Built dist/server.mjs and dist/app.html successfully! HTML bytes:', Buffer.byteLength(html));
