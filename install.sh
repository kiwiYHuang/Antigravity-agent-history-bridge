#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST_ROOT="${ANTIGRAVITY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}"
DEST_DIR="${DEST_ROOT}/agent-history-bridge"

mkdir -p "${DEST_DIR}"

for item in plugin.json mcp_config.json README.md LICENSE assets bin dist skills; do
  if [[ -e "${SRC_DIR}/${item}" ]]; then
    rm -rf "${DEST_DIR:?}/${item}"
    cp -R "${SRC_DIR}/${item}" "${DEST_DIR}/${item}"
  fi
done

chmod +x "${DEST_DIR}/bin/launcher.cjs" 2>/dev/null || true

echo "✅ Installed Agent History Bridge to: ${DEST_DIR}"
echo "   Antigravity discovers plugins automatically. Open 'Agent 历史接续' from the left sidebar or '+' side pane menu."
