#!/usr/bin/env node
'use strict';

/**
 * Cross-platform (macOS / Windows / Linux) Node >= 18 launcher for Agent History Bridge.
 * If the default `node` in PATH is older (e.g. Node 16), automatically locates a modern
 * Node >= 18 binary from nvm / fnm / volta / asdf / Homebrew / standard install locations.
 */
var fs = require('fs');
var os = require('os');
var path = require('path');
var cp = require('child_process');
var url = require('url');

var pluginRoot = process.env.PLUGIN_ROOT || path.resolve(__dirname, '..');
process.env.PLUGIN_ROOT = pluginRoot;
var serverScript = path.join(pluginRoot, 'dist', 'server.mjs');

function getMajor(versionStr) {
  var m = /^v?(\d+)/.exec(String(versionStr || ''));
  return m ? parseInt(m[1], 10) : 0;
}

if (getMajor(process.versions.node) >= 18) {
  import(url.pathToFileURL(serverScript).href).catch(function (err) {
    process.stderr.write('agent-history-bridge failed to start: ' + (err && err.stack ? err.stack : err) + '\n');
    process.exit(1);
  });
} else {
  var nextNode = findModernNode();
  if (!nextNode) {
    process.stderr.write(
      'agent-history-bridge requires Node.js >= 18 (current PATH node is ' + process.version + ').\n'
    );
    process.exit(1);
  }
  var child = cp.spawn(nextNode, [serverScript].concat(process.argv.slice(2)), {
    stdio: 'inherit',
    env: process.env,
  });
  child.on('exit', function (code) {
    process.exit(code == null ? 1 : code);
  });
  child.on('error', function (err) {
    process.stderr.write('agent-history-bridge spawn error: ' + err.message + '\n');
    process.exit(1);
  });
}

function probeNodeMajor(binPath) {
  try {
    if (!binPath || !fs.existsSync(binPath)) return 0;
    var st = fs.statSync(binPath);
    if (!st.isFile()) return 0;
    var out = cp.execFileSync(binPath, ['-p', 'process.versions.node'], {
      timeout: 2000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return getMajor(out.trim());
  } catch (_) {
    return 0;
  }
}

function listVersionDirsDesc(dirPath, binRel) {
  try {
    if (!dirPath || !fs.existsSync(dirPath)) return [];
    return fs
      .readdirSync(dirPath)
      .sort()
      .reverse()
      .map(function (entry) {
        return path.join(dirPath, entry, binRel);
      });
  } catch (_) {
    return [];
  }
}

function findModernNode() {
  var home = os.homedir();
  var isWin = process.platform === 'win32';
  var exe = isWin ? 'node.exe' : path.join('bin', 'node');
  var candidates = [];

  if (process.env.AHB_NODE_BINARY) candidates.push(process.env.AHB_NODE_BINARY);

  // nvm (macOS/Linux & Windows)
  var nvmDir = process.env.NVM_DIR || path.join(home, '.nvm');
  candidates = candidates.concat(listVersionDirsDesc(path.join(nvmDir, 'versions', 'node'), exe));
  if (isWin && process.env.NVM_HOME) {
    candidates = candidates.concat(listVersionDirsDesc(process.env.NVM_HOME, 'node.exe'));
  }

  // Volta, fnm, asdf
  candidates.push(path.join(home, '.volta', 'bin', isWin ? 'node.exe' : 'node'));
  candidates = candidates.concat(
    listVersionDirsDesc(path.join(home, '.local', 'share', 'fnm', 'node-versions'), path.join('installation', exe))
  );
  candidates = candidates.concat(listVersionDirsDesc(path.join(home, '.asdf', 'installs', 'nodejs'), exe));

  if (isWin) {
    if (process.env.ProgramFiles) candidates.push(path.join(process.env.ProgramFiles, 'nodejs', 'node.exe'));
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe'));
    }
  } else {
    candidates.push('/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node');
  }

  var best = null;
  var bestMajor = 17;
  for (var i = 0; i < candidates.length; i++) {
    var major = probeNodeMajor(candidates[i]);
    if (major > bestMajor) {
      bestMajor = major;
      best = candidates[i];
      if (major >= 22) break;
    }
  }
  return best;
}
