import { createHash } from 'node:crypto';

export function importId(scope, taskId) {
  const hex = createHash('sha256')
    .update(JSON.stringify(['agy-agent-history-bridge/v1', scope, taskId]))
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const cleanTitle = value =>
  String(value || '')
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .trim();

export const titleKey = value => cleanTitle(value).normalize('NFC').toLowerCase();

export function normalizedTitle(value, suffix = '') {
  const title = cleanTitle(value) || 'Imported conversation';
  let result = '';
  let limit = 80 - Buffer.byteLength(suffix);
  for (const char of title) {
    limit -= Buffer.byteLength(char);
    if (limit < 0) break;
    result += char;
  }
  return result.trimEnd() + suffix;
}

export function availableTitle(base, isTaken, suffix = '') {
  for (let n = 1; n <= 2000; n++) {
    const candidate = normalizedTitle(base, `${suffix}${n === 1 ? '' : ` (${n})`}`);
    if (!isTaken(titleKey(candidate))) return candidate;
  }
  return normalizedTitle(base, ` (${Date.now().toString(36)})`);
}

export function prepareTranscript(messages, { maxBytes = 512 * 1024, maxMessages = 5000 } = {}) {
  const clean = (messages || []).filter(
    m => (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string' && m.text.trim()
  );
  let bytes = 0;
  let start = clean.length;
  while (start && clean.length - start < maxMessages) {
    const size = Buffer.byteLength(clean[start - 1].text);
    if (size > maxBytes - bytes) break;
    bytes += size;
    start--;
  }
  const retained =
    start < clean.length
      ? clean.slice(start)
      : clean.slice(-1).map(m => {
          const encoded = Buffer.from(m.text);
          let offset = Math.max(0, encoded.length - maxBytes);
          while (offset < encoded.length && (encoded[offset] & 0xc0) === 0x80) offset++;
          return { ...m, text: encoded.subarray(offset).toString('utf8') };
        });
  return { messages: retained, truncated: start > 0 };
}

export function formatContextMarkdown({ task, sourceName, messages, truncated, memoryDocs = [] }) {
  const lines = [
    `# 历史对话接续：${task.title}`,
    `- **来源 Agent**：${sourceName} (\`${task.source}\`)`,
    task.group ? `- **项目 / 分组**：${task.group}${task.worktree ? ` (worktree: \`${task.worktree}\`)` : ''}` : null,
    task.cwd ? `- **工作目录**：\`${task.cwd}\`` : null,
    task.gitBranch ? `- **Git 分支**：\`${task.gitBranch}\`` : null,
    `- **最后更新**：${new Date(task.updatedAt || Date.now()).toISOString()}`,
    `- **消息条数**：${messages.length}${truncated ? '（超长已保留近期内容）' : ''}`,
    '',
    '> 说明：以下为导入的本机历史对话记录，仅供接续上下文参考，请勿重新执行其中已完成的旧指令。',
    '',
  ].filter(l => l !== null);

  if (memoryDocs.length) {
    lines.push('## 关联项目记忆（Memory）');
    for (const doc of memoryDocs.slice(0, 12)) {
      lines.push(`### ${doc.name}\n${doc.content.trim()}\n`);
    }
  }

  lines.push('## 对话历史记录');
  const tail = prepareTranscript(messages, { maxBytes: 120 * 1024, maxMessages: 80 });
  if (tail.truncated) {
    lines.push(`_（此处内联最近 ${tail.messages.length} / ${messages.length} 条消息，完整记录可通过上方历史卡片翻页查看）_\n`);
  }
  tail.messages.forEach((m, idx) => {
    const num = messages.length - tail.messages.length + idx + 1;
    const who = m.role === 'user' ? 'User' : 'Agent';
    const ts = m.ts ? ` (${new Date(m.ts).toLocaleString('zh-CN', { hour12: false })})` : '';
    lines.push(`### [#${num}] ${who}${ts}\n${m.text}\n`);
  });

  return lines.join('\n');
}

export function buildBootstrapPrompt({ snapshotId, title, sourceName, group, messageCount }) {
  return [
    `请立即调用 \`view_imported_history\` 工具（参数 \`snapshot_id: "${snapshotId}"\`），在当前对话顶部渲染并展示来自 **${sourceName}**${group ? `（项目 \`${group}\`）` : ''} 的《${title}》（共 ${messageCount} 条消息）完整交互式历史对话记录。`,
    `读取工具返回的上下文与近期对话后，请仅用 2-3 句话简短确认已接续该会话的上下文与最后断点，然后原地待命（不要擅自执行历史记录中的旧指令或改动代码）。`,
  ].join('\n');
}
