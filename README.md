# Antigravity Agent History Bridge（Agent 历史接续）

> **Bring your local coding-agent chat histories into Google Antigravity.**  
> 自动探测并扫描本机已安装的各类 Coding Agent 对话历史，提供交互式对话气泡回放、项目记忆阅读、**按原项目文件夹自动建项归类导入**、会话合并、上下文附加与 JSON 导出。

基于 Google Antigravity 原生 **Plugin + MCP App** 架构打造，灵感源自 [`kiwiYHuang/dsh-agent-history-bridge`](https://github.com/kiwiYHuang/dsh-agent-history-bridge)。预置单文件构建产物，**macOS / Windows / Linux 开箱即用，安装无需执行 `npm install`**。

---

## 核心功能一览

### 1. 自动探测本机多款 Coding Agent
- 启动后只读扫描本机已知历史路径，**自动隐藏未安装或无记录的来源**，按来源 Agent 与工作区目录分层展示。
- 支持 **「相同项目文件夹合并分组」** 视图开关，自动归并 `.claude/worktrees/*` 与 `.codex/worktrees/*/<repo>`，把同一项目在 Claude Code、Codex 等不同工具里的对话收拢在一起对比。
- 切换来源标签时，右侧 **「待处理清单」** 始终保留跨来源勾选，方便一次性打包迁移。

### 2. 完整对话气泡阅读器 & 项目记忆查看
- 点击任一任务的 **「预览对话」**，或在聊天中让 Agent 调用 `show_session_history`，即可直接在对话内渲染交互式历史气泡卡片：
  - 逐轮展示 User / Agent 原文气泡、消息序号、精确时间戳、工具调用标签与代码块高亮；
  - 支持对话内全文关键词检索、高亮定位、前后翻页查看数千条长历史、单条或整页一键复制；
  - 自动读取并分页展示 Claude Code 的项目记忆文档（`memory/*.md`）。

### 3. 按原项目文件夹自动归位导入（核心特性）
- 默认采用 **「自动按原项目文件夹放好」** 策略，导入前实时检测每条会话对应的本机目录状态并在界面标注：
  - **`✓ 归入 📁 <项目名>`**：原目录仍存在且 Antigravity 已有对应项目，直接归入该项目文件夹下；
  - **`✓ 按目录放 📁 <项目名>`**：原目录仍存在但尚未建项，自动在 `~/.gemini/config/projects/` 注册该项目文件夹并归入左侧 **Projects** 分组（Git 仓库子目录自动还原到仓库根目录）；
  - **`⚠️ 目录不存在 → Conversations`**：**仅当原项目文件夹已被删除/不存在（或原记录无工作区）时**，自动降级放入普通 **`Conversations`**，不会创建无效空项目。
- **保留真实会话标题**：通过 `ConversationService` 写入原始会话标题；同一项目内若出现同名会话，自动加 `<来源 Agent>-` 前缀或 `(2)` 编号区分，不会变成泛化的自动摘要标题。
- **独立导入 / 合并导入双模式**：支持分别独立创建会话，也支持将多条跨 Agent 历史按时间顺序合并为一条接续会话，并可选在新会话顶部自动渲染历史对话气泡卡片。

### 4. 上下文附加 & JSON 导出
- **📎 附加到当前对话上下文**：通过 MCP App `updateModelContext` 将选中的历史对话与项目记忆作为上下文胶囊挂到输入框，发送下一条消息时自动携带。
- **💾 导出 JSON**：一键导出兼容 `dsh-agent-history-bridge` v1 格式的标准 JSON 文件，方便备份或二次迁移。

---

## 支持的本地 Agent 来源

| 来源 Agent | 默认读取路径与格式说明 |
|---|---|
| **Claude Code** | `~/.claude/projects`（支持 `CLAUDE_CONFIG_DIR`）；支持超大 `.jsonl` 头尾流式解析、`<session-id>/custom-title.json` 自定义标题与 `memory/*.md` 项目记忆 |
| **Codex** | `~/.codex/sessions` 与 `archived_sessions` 下的 `rollout-*.jsonl` / `.jsonl.zst`（支持 `CODEX_HOME` 与 `zstd` 解压），只读读取 `state_5.sqlite` 线程标题与分支 |
| **WorkBuddy** | `~/.workbuddy/projects` 与 `~/.workbuddy-ai/projects` 对话逐字稿，只读读取 `workbuddy.db` 原生标题与删除状态 |
| **CodeBuddy** | `~/.codebuddy/projects`、`~/.codebuddycn/projects` 及 Windows `%APPDATA%\CodeBuddy`（支持 `CODEBUDDY_CONFIG_DIR`） |
| **Antigravity** | `~/.gemini/{antigravity,antigravity-ide,antigravity-cli}/brain/*/.system_generated/logs/transcript{,_full}.jsonl` 明文日志 |
| **OpenCode** | `~/.local/share/opencode/opencode.db` / Windows `%LOCALAPPDATA%\opencode\opencode.db`（支持 `XDG_DATA_HOME`、`OPENCODE_DB`） |
| **Pi** | `~/.pi/agent/sessions` JSONL v1–v3（树状分支自动追踪最新活跃路径） |

---

## 快速安装

> **前置要求**：本机已安装 **Node.js ≥ 18**。内建跨平台启动器 `bin/launcher.cjs` 会自动在 `PATH`、`nvm`、`fnm`、`volta`、`asdf`、Homebrew 或 Windows 默认安装目录中寻找高版本 Node，无需手动切默认版本。

### 方式一：Git 一键克隆安装（推荐）

**macOS / Linux：**
```bash
git clone https://github.com/kiwiYHuang/Antigravity-agent-history-bridge.git ~/.gemini/config/plugins/agent-history-bridge
```

**Windows (PowerShell)：**
```powershell
git clone https://github.com/kiwiYHuang/Antigravity-agent-history-bridge.git "$env:USERPROFILE\.gemini\config\plugins\agent-history-bridge"
```

*(若本机已安装 Antigravity CLI `agy`，也可先克隆到本地后执行 `agy plugin install ./Antigravity-agent-history-bridge`。)*

### 方式二：下载便携 ZIP 包安装（免 Git / 免编译）

从本仓库 [`release/agent-history-bridge-v1.2.0.zip`](release/agent-history-bridge-v1.2.0.zip) 下载压缩包并解压：
- **macOS / Linux**：进入解压后的 `agent-history-bridge` 目录执行 `bash install.sh`（或直接把整个目录放到 `~/.gemini/config/plugins/`）；
- **Windows (PowerShell)**：进入解压后的目录执行 `.\install.ps1`（或直接放到 `%USERPROFILE%\.gemini\config\plugins\`）。

### 方式三：项目仓库级共享

将插件目录放入团队代码仓库的 `.agents/plugins/agent-history-bridge/`，团队成员在 Antigravity 打开该仓库时即可自动发现。

---

## 使用方式

安装后 Antigravity 会自动发现插件，提供三种入口：

1. **右侧辅助面板（推荐，支持一键按项目文件夹批量导入）**：在任意对话右上角点击 **`+` → `Agent 历史接续`** 打开工作台，勾选任务后点击 **「📥 按项目文件夹导入 Antigravity」**。
2. **左侧边栏全屏工作台**：在 Antigravity 左侧栏打开 **`Agent 历史接续`** 全屏浏览、搜索、预览对话气泡或导出 JSON。
3. **在对话中直接唤起**：
   - 说「打开 Agent 历史接续面板」→ 调用 `open_history_bridge`；
   - 说「把 `<项目名/标题>` 之前在 Claude Code 的对话历史展示出来」→ 调用 `show_session_history` 直接在聊天流内渲染可翻页对话气泡。

---

## 隐私与安全说明

- **100% 本地只读扫描**：仅在用户本机读取上述已知路径，无任何外部网络上报、无遥测、不启动来源 Agent、不修改任何源历史文件。
- **仅迁移可读文本与记忆**：不迁移原 Agent 的工具执行状态、二进制附件或敏感环境凭据。
- **使用官方公开通道**：通过 Antigravity MCP App 协议与 `ConversationService` 标准本地接口完成导入与归类，不读取也不修改 `~/.gemini/config/config.json`。
- **请勿提交个人数据**：`.gitignore` 已忽略 `.data/`、快照、导出 JSON 与临时数据库；二次开发时请勿将真实聊天记录提交至公开仓库。

---

## 二次开发与构建

```bash
npm install
npm run build     # 使用 esbuild 构建零依赖单文件 dist/server.mjs 与 dist/app.html
npm test          # 运行多 Agent 扫描、项目文件夹归类与 MCP stdio 集成测试
npm run package   # 生成可分发的 release/agent-history-bridge-v<version>.zip
```

## License

MIT © [kiwiYHuang](https://github.com/kiwiYHuang). See [LICENSE](LICENSE).
