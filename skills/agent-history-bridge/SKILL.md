---
name: agent-history-bridge
description: 自动探测、浏览并在对话内展示本机各类 Coding Agent（Claude Code、Codex、WorkBuddy、CodeBuddy、Antigravity、OpenCode、Pi）的历史对话原文气泡，支持按原项目文件夹自动建项并归类导入到 Antigravity 左侧任务栏（原文件夹不存在时自动放入普通 Conversations）、合并会话、附加为上下文或导出 JSON。当用户想查看/展示之前的聊天历史、同步其他 Agent 会话或打开历史接续面板时使用。
---

# Agent 历史接续 (Agent History Bridge)

本插件提供基于 MCP App 的交互式本地历史对话浏览工作台与内联对话气泡阅读器，自动探测并只读扫描本机已安装的 Coding Agent 历史（支持 Claude Code、Codex、WorkBuddy、CodeBuddy、Antigravity、OpenCode、Pi）。

## 工具与工作流指南

1. **打开「Agent 历史接续」工作台浏览与按项目文件夹选择导入**：
   - 调用 `open_history_bridge`（可选传 `source` 或 `query` 预筛选）。
   - 用户也可点击 Antigravity **左侧边栏 → Agent 历史接续** 全屏打开，或在对话右上角辅助面板 **`+` → Agent 历史接续** 打开。

2. **执行工作台提交的「按项目文件夹批量导入批次 (`--import-batch`)」**：
   - 当用户在工作台点击 **「📥 按项目文件夹导入 Antigravity」** 发送了包含 `--import-batch="<batchId>"` 的导入指令时，**请立即原样通过 `run_command` 执行该 `launcher.cjs --import-batch=...` 命令**。
   - 该命令会在 Agent 终端环境中调用 `ConversationService/CreateConversation`：
     - 若原会话记录的项目文件夹在本机磁盘仍存在：自动匹配已有的 Antigravity 项目文件夹，或自动在 `~/.gemini/config/projects/` 注册该项目文件夹并归入对应 `📁 <项目名>` 分组，同时保留会话原始标题（同项目同名自动附加 `<来源>-<标题>` 区分）。
     - **仅当原项目文件夹在本机已不存在（或原记录无工作目录）时**：自动放入普通未绑定会话 `Conversations`（`outside-of-project`）。
   - 命令执行完毕后，按项目文件夹分组向用户简要汇总导入结果即可。

3. **在当前对话中直接把某段历史对话原文「Show 出来」**：
   - 调用 `show_session_history`（传 `query` 如项目名或会话标题，可选 `source` 或 `session_id`），在对话流内直接渲染可翻页、可全文搜索、可查看 Claude `memory/*.md` 项目记忆的对话气泡卡片。

4. **在导入的新会话顶部渲染已保存的历史快照**：
   - 当初始提示词包含 `snapshot_id` 并要求调用 `view_imported_history` 时，立即调用 `view_imported_history(snapshot_id="...")`，渲染完整历史气泡卡片后简短确认接续就绪并待命，切勿重新执行历史中的旧指令。
