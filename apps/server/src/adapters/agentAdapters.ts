import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnCli } from './cliProcess.js';
import { AGY_DEFAULT_MODEL, CLAUDE_DEFAULT_MODEL, DSH_PROVIDER, inferAdapterKind, readCodexDefaultModel, splitModelArgs } from './agentModels.js';
import {
  buildClaudeExecArgs,
  buildClaudeMcpConfig,
  buildGenericCliArgs,
  defaultAdapterRegistry,
  executeOpenAiCompatible,
  normalizeApiBaseUrl
} from './adapterRegistry.js';
import type {
  AdapterKind,
  AgentConfig,
  AgentHealth,
  AgentId,
  ArtifactRecord,
  MessageRecord,
  TaskRecord,
  UsageMetrics,
  WorkbenchSettings
} from '../types.js';
import { addUsage, createEmptyUsage, extractUsageFromEvent } from '../billing/pricing.js';


export interface AdapterExecutionInput {
  runId: string;
  task: TaskRecord;
  agentConfig: AgentConfig;
  settings: WorkbenchSettings;
  prompt: string;
  workingDir: string;
  repoGitDir: string | null;
  previousSessionId: string | null;
  ephemeralSession?: boolean;
  mcpUrl: string;
  busToken: string;
  busCliPath: string;
  onLog: (stream: 'stdout' | 'stderr' | 'tool' | 'assistant' | 'system', text: string) => void;
  onSessionId: (sessionId: string) => void;
  onUsage?: (usage: UsageMetrics, durationMs: number) => void;
}

export interface AdapterExecutionResult {
  exitCode: number;
  summary: string;
  sessionId: string | null;
  modelUsed: string | null;
  usage: UsageMetrics;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
}

export function resolveBinary(configuredPath: string, agentId: AgentId, adapterKind?: AdapterKind): string | null {
  const kind = inferAdapterKind(agentId, adapterKind);
  if (kind === 'openai_compatible') return null;
  if (!configuredPath) return null;
  if (fs.statSync(configuredPath, { throwIfNoEntry: false })?.isFile()) {
    return path.resolve(configuredPath);
  }
  // An explicit location must not silently launch another installation.
  if (path.isAbsolute(configuredPath) || /[\\/]/.test(configuredPath)) return null;

  const pathEnv = (process.env.PATH ?? '').split(path.delimiter);
  const names = process.platform === 'win32'
    ? [configuredPath, `${configuredPath}.exe`, `${configuredPath}.cmd`, `${configuredPath}.bat`]
    : [configuredPath];
  for (const dir of pathEnv) {
    if (!dir) continue;
    for (const name of names) {
      if (!name) continue;
      const full = path.join(dir, name);
      if (fs.statSync(full, { throwIfNoEntry: false })?.isFile()) return full;
    }
  }
  const defaultCommand = defaultAdapterRegistry.get(kind).defaultCommand;
  if (!defaultCommand || configuredPath.toLowerCase().replace(/\.(exe|cmd|bat)$/i, '') !== defaultCommand) return null;

  // Common Windows fallback locations
  const candidates: string[] = [];
  const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  const appData = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming');

  if (kind === 'antigravity') {
    candidates.push(
      path.join(localAppData, 'agy', 'bin', 'agy.exe'),
      path.join(localAppData, 'Programs', 'agy', 'agy.exe')
    );
  } else if (kind === 'codex') {
    candidates.push(path.join(appData, 'npm', 'codex.cmd'));
  } else if (kind === 'deepseek') {
    const dshBinEnv = process.env.GCDWORK_DSH_BIN ?? process.env.AIWORK_DSH_BIN;
    if (dshBinEnv) {
      candidates.push(dshBinEnv);
    }
    candidates.push(
      path.join(localAppData, 'Programs', 'deepseek-harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
      path.join(localAppData, 'deepseekharness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
    );
  } else if (kind === 'claude_code') {
    const claudeBinEnv = process.env.GCDWORK_CLAUDE_BIN ?? process.env.AIWORK_CLAUDE_BIN;
    if (claudeBinEnv) {
      candidates.push(claudeBinEnv);
    }
    candidates.push(
      path.join(appData, 'npm', 'claude.cmd'),
      path.join(os.homedir(), '.local', 'bin', 'claude.exe'),
      path.join(localAppData, 'Programs', 'claude', 'claude.exe')
    );
  }

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  return null;
}

function resolveGitCommonDirSync(workingDir: string, explicitRepoGitDir: string | null): string | null {
  if (explicitRepoGitDir && fs.statSync(explicitRepoGitDir, { throwIfNoEntry: false })?.isDirectory()) {
    return explicitRepoGitDir;
  }
  const dotGit = path.join(workingDir, '.git');
  const st = fs.statSync(dotGit, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isDirectory()) return dotGit;
  if (st.isFile()) {
    try {
      const content = fs.readFileSync(dotGit, 'utf8');
      const match = content.match(/^gitdir:\s*(.+)$/m);
      if (match?.[1]) {
        const linkedDir = path.resolve(workingDir, match[1].trim());
        const commonMarker = path.join(linkedDir, 'commondir');
        if (fs.existsSync(commonMarker)) {
          const relCommon = fs.readFileSync(commonMarker, 'utf8').trim();
          return path.resolve(linkedDir, relCommon);
        }
        return linkedDir;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function ensureAntigravityMcpConfig(
  workingDir: string,
  mcpUrl: string,
  repoGitDir: string | null,
  busCliPath: string,
  ephemeralSession = false
): () => void {
  const agentsDir = path.join(workingDir, '.agents');
  const configPath = path.join(agentsDir, 'mcp_config.json');
  const hadDirBefore = fs.existsSync(agentsDir);
  const hadConfigBefore = fs.existsSync(configPath);
  const previousContent = hadConfigBefore ? fs.readFileSync(configPath, 'utf8') : null;

  fs.mkdirSync(agentsDir, { recursive: true });

  let config: Record<string, unknown> = {};
  if (previousContent !== null) {
    try {
      config = JSON.parse(previousContent) as Record<string, unknown>;
    } catch {
      config = {};
    }
  }
  const { 'aiwork-bus': _legacyBus, ...existingServers } = (config.mcpServers ?? {}) as Record<string, unknown>;
  void _legacyBus;
  config.mcpServers = {
    ...existingServers,
    'gcdwork-bus': {
      command: process.execPath,
      args: [path.join(path.dirname(busCliPath), 'gcdwork-mcp-stdio.mjs'), mcpUrl]
    }
  };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

  // Keep auto-injected MCP config out of git diff via .git/info/exclude
  const effectiveGitDir = resolveGitCommonDirSync(workingDir, repoGitDir);
  if (effectiveGitDir) {
    const excludeFile = path.join(effectiveGitDir, 'info', 'exclude');
    try {
      fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
      const current = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
      if (!current.includes('.agents/mcp_config.json')) {
        fs.appendFileSync(excludeFile, `\n# gcdwork auto-injected MCP bus config\n.agents/mcp_config.json\n`, 'utf8');
      }
    } catch {
      // Non-fatal
    }
  }

  if (!ephemeralSession) return () => {};
  return () => {
    try {
      if (hadConfigBefore && previousContent !== null) {
        fs.writeFileSync(configPath, previousContent, 'utf8');
      } else if (fs.existsSync(configPath)) {
        fs.unlinkSync(configPath);
      }
      if (!hadDirBefore && fs.existsSync(agentsDir)) {
        fs.rmdirSync(agentsDir);
      }
    } catch {
      // Best-effort cleanup if directory is no longer empty or locked
    }
  };
}

export function buildCodexExecArgs(params: {
  workingDir: string;
  repoGitDir: string | null;
  mcpUrl: string;
  model: string | null;
  extraArgs: string[];
  previousSessionId: string | null;
}): string[] {
  const args = [
    'exec',
    '--cd',
    params.workingDir,
    '--sandbox',
    'workspace-write'
  ];
  if (params.repoGitDir) {
    args.push('--add-dir', params.repoGitDir);
  }
  if (params.previousSessionId) {
    args.push('resume');
  }
  args.push(
    '--json',
    '--skip-git-repo-check',
    '-c',
    `mcp_servers.gcdwork.url=${params.mcpUrl}`,
    '-c',
    'mcp_servers.gcdwork.bearer_token_env_var=GCDWORK_BUS_TOKEN',
    '-c',
    'mcp_servers.gcdwork.default_tools_approval_mode=approve'
  );
  if (params.model) {
    args.push('--model', params.model);
  }
  args.push(...params.extraArgs);
  if (params.previousSessionId) {
    args.push(params.previousSessionId);
  }
  args.push('-'); // read prompt cleanly from stdin
  return args;
}

export function buildDeepSeekRunPatch(params: {
  mcpStdioPath: string;
  mcpUrl: string;
  busToken: string;
  workingDir: string;
  model: string | null;
}): unknown[] {
  const patch: unknown[] = [
    {
      insert: [
        {
          id: 'gcdwork-mcp-bus',
          name: '@deepseek-ai/dsh-mcp-client',
          config: {
            transport: 'stdio',
            serverName: 'gcdwork-bus',
            command: process.execPath,
            args: [params.mcpStdioPath, params.mcpUrl],
            env: {
              GCDWORK_BUS_TOKEN: params.busToken,
              GCDWORK_MCP_URL: params.mcpUrl
            },
            cwd: params.workingDir,
            toolCallTimeoutMs: 30_000,
            failOnStartupError: false
          }
        }
      ]
    }
  ];
  if (params.model) {
    patch.push({ id: 'agent-default-model', config: { provider: DSH_PROVIDER, model: params.model } });
  }
  return patch;
}

export interface ClassifiedStreamEvent {
  stream: 'stdout' | 'stderr' | 'tool' | 'assistant' | 'system';
  text: string;
  assistantText?: string;
  resultStatus?: 'ok' | 'error';
  scheduleExit?: boolean;
  skipLog?: boolean;
}

export function classifyAgentJsonEvent(
  obj: Record<string, unknown>,
  rawLine: string,
  previousAssistantText: string
): ClassifiedStreamEvent {
  const eventType = String(obj.type ?? obj.event ?? '');

  // Claude Code stream-json result: {"type":"result","subtype":"success","is_error":false,"result":"...","session_id":"..."}
  if (eventType === 'result' && (typeof obj.result === 'string' || typeof obj.is_error === 'boolean')) {
    const isErr = Boolean(obj.is_error) || obj.subtype === 'error_during_execution';
    const text = typeof obj.result === 'string' ? obj.result : '';
    if (isErr) {
      const errText = text || rawLine.slice(0, 600);
      return { stream: 'stderr', text: `[claude error] ${errText}`, assistantText: errText, resultStatus: 'error', scheduleExit: true };
    }
    return {
      stream: 'assistant',
      text,
      assistantText: text || undefined,
      resultStatus: 'ok',
      scheduleExit: true,
      skipLog: !text || text === previousAssistantText
    };
  }

  // Claude Code stream-json assistant/user message blocks
  if (eventType === 'assistant' && obj.message && typeof obj.message === 'object') {
    const msg = obj.message as Record<string, unknown>;
    if (Array.isArray(msg.content)) {
      const textParts: string[] = [];
      const toolParts: string[] = [];
      for (const block of msg.content as Array<Record<string, unknown>>) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          textParts.push(block.text);
        } else if (block?.type === 'tool_use') {
          const name = String(block.name ?? 'tool');
          const inp = block.input !== undefined ? JSON.stringify(block.input).slice(0, 400) : '';
          toolParts.push(inp ? `[tool_use] ${name} ${inp}` : `[tool_use] ${name}`);
        }
      }
      if (textParts.length > 0) {
        const combined = textParts.join('\n');
        return { stream: 'assistant', text: combined, assistantText: combined };
      }
      if (toolParts.length > 0) {
        return { stream: 'tool', text: toolParts.join('\n') };
      }
    }
  }

  if (eventType === 'user' && obj.message && typeof obj.message === 'object') {
    const msg = obj.message as Record<string, unknown>;
    if (Array.isArray(msg.content)) {
      const results = (msg.content as Array<Record<string, unknown>>)
        .filter((b) => b?.type === 'tool_result')
        .map((b) => {
          const body = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '');
          return `[tool_result] ${body.slice(0, 500)}`;
        });
      if (results.length > 0) {
        return { stream: 'tool', text: results.join('\n') };
      }
    }
  }

  if (eventType === 'result' && obj.result && typeof obj.result === 'object') {
    const r = obj.result as Record<string, unknown>;
    const failed = (typeof r.error === 'string' && r.error) || (typeof r.status === 'string' && r.status !== 'SUCCESS');
    if (failed) {
      const errText = typeof r.error === 'string' && r.error ? r.error : `Antigravity 结束状态：${r.status}`;
      return { stream: 'stderr', text: `[agy result error] ${errText}`, assistantText: errText, resultStatus: 'error', scheduleExit: true };
    }
    const resp = typeof r.response === 'string' && r.response ? r.response : '';
    return {
      stream: 'assistant',
      text: resp,
      assistantText: resp || undefined,
      resultStatus: 'ok',
      scheduleExit: true,
      skipLog: !resp
    };
  }

  if (eventType === 'final') {
    if (obj.reason && typeof obj.reason === 'object') {
      const reason = obj.reason as Record<string, unknown>;
      if (reason.kind === 'error' && reason.error && typeof reason.error === 'object') {
        const errMsg = String((reason.error as Record<string, unknown>).message ?? rawLine);
        return { stream: 'stderr', text: `[dsh error] ${errMsg}`, assistantText: errMsg, resultStatus: 'error' };
      }
    }
    if (typeof obj.text === 'string' && obj.text) {
      return {
        stream: 'assistant',
        text: obj.text,
        assistantText: obj.text,
        skipLog: obj.text === previousAssistantText
      };
    }
  }

  if (eventType === 'session') {
    const sid = String(obj.sessionId ?? obj.session_id ?? '');
    return { stream: 'system', text: sid ? `[session] ${sid}` : rawLine.slice(0, 300) };
  }

  if (eventType === 'status' && typeof obj.phase === 'string') {
    const phase = obj.phase;
    if (phase === 'turn_start') return { stream: 'stdout', text: `[turn ${String(obj.turn ?? 1)} start]` };
    if (phase === 'step_start') return { stream: 'stdout', text: `[step ${String(obj.step ?? '')}]` };
    if (phase === 'step_end') {
      const usage = obj.usage && typeof obj.usage === 'object' ? (obj.usage as Record<string, unknown>) : null;
      const total = usage && typeof usage.totalTokens === 'number' ? ` | ${usage.totalTokens} tok` : '';
      return { stream: 'stdout', text: `[step ${String(obj.step ?? '')} done${total}]` };
    }
    if (phase === 'turn_end') return { stream: 'stdout', text: `[turn ${String(obj.turn ?? 1)} end]` };
  }

  if (eventType === 'thinking' && typeof obj.text === 'string') {
    const trimmed = obj.text.trim();
    return { stream: 'stdout', text: trimmed ? `[thinking] ${trimmed.slice(0, 1200)}` : '', skipLog: !trimmed };
  }

  if (eventType === 'tool_call') {
    const toolName = String(obj.tool ?? obj.name ?? 'tool');
    const inputText = obj.input !== undefined ? JSON.stringify(obj.input).slice(0, 500) : '';
    return { stream: 'tool', text: inputText ? `[tool_call] ${toolName} ${inputText}` : `[tool_call] ${toolName}` };
  }

  if (eventType === 'tool_result') {
    const status = String(obj.status ?? 'completed');
    const resultBody = typeof obj.result === 'string' ? obj.result : JSON.stringify(obj.result ?? '');
    return { stream: 'tool', text: `[tool_result:${status}] ${resultBody.slice(0, 600)}` };
  }

  if (eventType === 'text' && typeof obj.text === 'string') {
    return { stream: 'assistant', text: obj.text, assistantText: obj.text };
  }

  if (eventType === 'error' && typeof obj.message === 'string') {
    return { stream: 'stderr', text: obj.message, assistantText: obj.message };
  }

  if (eventType === 'turn.completed') {
    return { stream: 'stdout', text: rawLine.slice(0, 600), resultStatus: 'ok', scheduleExit: true };
  }

  if (eventType === 'turn.failed' && obj.error && typeof obj.error === 'object') {
    const errMsg = String((obj.error as Record<string, unknown>).message ?? rawLine);
    return { stream: 'stderr', text: `[turn.failed] ${errMsg}`, assistantText: errMsg, resultStatus: 'error' };
  }

  if (eventType === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
    const su = obj.step_update as Record<string, unknown>;
    if (su.step_type === 'agent_response' && su.state === 'ACTIVE' && typeof su.text_delta === 'string') {
      return { stream: 'stdout', text: '', skipLog: true };
    }
    if (su.step_type === 'tool') {
      const toolName = String(su.tool_name ?? 'tool');
      const state = String(su.state ?? '');
      if (state === 'ACTIVE') return { stream: 'tool', text: `[agy tool] ${toolName} ...` };
      const dur = typeof su.duration_seconds === 'number' ? ` (${su.duration_seconds.toFixed(1)}s)` : '';
      return { stream: 'tool', text: `[agy tool done] ${toolName}${dur}` };
    }
  }

  if (eventType === 'item.completed' && obj.item && typeof obj.item === 'object') {
    const item = obj.item as Record<string, unknown>;
    if (item.type === 'agent_message' && typeof item.text === 'string') {
      return { stream: 'assistant', text: item.text, assistantText: item.text };
    }
    if (item.type === 'error' && typeof item.message === 'string') {
      return { stream: 'stderr', text: item.message };
    }
    if (item.type === 'command_execution' || item.type === 'mcp_tool_call') {
      return { stream: 'tool', text: `[${String(item.type)}] ${JSON.stringify(item).slice(0, 500)}` };
    }
  }

  if (typeof obj.text === 'string') {
    return { stream: 'assistant', text: obj.text, assistantText: obj.text };
  }
  if (typeof obj.content === 'string') {
    return { stream: 'assistant', text: obj.content, assistantText: obj.content };
  }
  if (typeof obj.result === 'string') {
    return { stream: 'assistant', text: obj.result, assistantText: obj.result };
  }
  if (eventType.includes('tool')) {
    return { stream: 'tool', text: rawLine.slice(0, 600) };
  }
  return { stream: 'stdout', text: rawLine.slice(0, 600) };
}

export function buildAgentPrompt(params: {
  task: TaskRecord;
  agentId: AgentId;
  instruction: string;
  recentMessages: MessageRecord[];
  artifacts: ArtifactRecord[];
  mcpUrl: string;
  busCliPath: string;
  verifyCommand?: string | null;
  systemPrompt?: string | null;
  resumedSession?: boolean;
  enableFinishTurn?: boolean;
}): string {
  const { task, agentId, instruction, recentMessages, artifacts, busCliPath, verifyCommand, systemPrompt, resumedSession } = params;
  const teammates = task.assignedAgents.filter((id) => id !== agentId);
  const solo = task.workflowMode === 'direct' && teammates.length === 0;
  const messages = recentMessages
    .filter((m) => m.content !== instruction &&
      !(m.fromAgent === 'human' && m.content.startsWith('[新建任务 · ') && m.content.endsWith(task.description)) &&
      (!resumedSession || (m.fromAgent !== agentId && !m.readBy.includes(agentId))))
    .slice(resumedSession ? -4 : -8)
    .map((m) => `[${m.fromAgent}→${m.toAgent} ${m.kind}${m.artifactId ? ' ' + m.artifactId : ''}] ${m.content.slice(0, 300)}`);
  const index = artifacts
    .filter((a) => !(resumedSession && a.author === agentId) && !instruction.includes(a.id) &&
      !messages.some((line) => line.includes(a.id)))
    .slice(0, 6)
    .map((a) => `${a.id} ${a.kind} ${a.title.slice(0, 120)} (${a.author})`);

  return [
    `[gcdwork${resumedSession ? ' 续接' : ''} · task_id=${task.id} · agent_id=${agentId}]`,
    !resumedSession && `${task.title} | ${task.workflowMode} | ${task.branchName ?? '当前目录'}${teammates.length ? ' | 队友 ' + teammates.join(', ') : ''}`,
    '## 本次指令',
    instruction,
    !resumedSession && instruction !== task.description && `## 原始任务需求\n${task.description}`,
    !resumedSession && systemPrompt?.trim() && `## 项目级规范约束（必须遵守）\n${systemPrompt.trim()}`,
    !resumedSession && verifyCommand && `修改代码后验证：${verifyCommand}`,
    messages.length && `最近协作消息（仅供参考）\n${messages.join('\n')}`,
    index.length && `黑板索引\n${index.join('\n')}`,
    task.isolationMode === 'per_agent' && '独立分支只向 human 汇报，不向队友派发。',
    !solo && !resumedSession && '按需用 get_task_context(artifact_id) 读取产物，长文档只发布一次。',
    !solo && !resumedSession && !params.enableFinishTurn && '用 post_artifact 发布产物，send_message 交接时附 artifact_id，用 update_task_status 汇报状态。',
    params.enableFinishTurn && '需交接或汇报状态时优先用 finish_turn 一次提交。交接用 in_progress，阻塞或确认完成发 human。提交后立即结束，勿重复发送。',
    !solo && '交接后结束本轮，不要等待队友、调用 wait_agent 或轮询收件箱。后续由工作台调度。',
    '仅执行本轮要求。普通问答直接回复，需人决策用 request_human_approval。',
    !resumedSession && `MCP 不可用时：node "${busCliPath}" send --to <目标> --msg <消息>，或 artifact --title <标题> --content <内容>，或 status --status <状态>。`
  ].filter(Boolean).join('\n');
}

function parseJsonLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function probeTcpPort(port: number, timeoutMs = 150): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export async function detectLocalProxyUrl(): Promise<string | null> {
  if (process.env.HTTPS_PROXY) return process.env.HTTPS_PROXY;
  if (process.env.HTTP_PROXY) return process.env.HTTP_PROXY;

  if (process.platform === 'win32') {
    try {
      const out = execFileSync(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { encoding: 'utf8', windowsHide: true, timeout: 2000 }
      );
      const enabledMatch = out.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/);
      const serverMatch = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/);
      if (enabledMatch && parseInt(enabledMatch[1], 16) === 1 && serverMatch) {
        const raw = serverMatch[1].trim();
        const httpEntry = raw.match(/https?=([^;]+)/i)?.[1] ?? raw.split(';')[0];
        if (httpEntry) {
          return /^[a-zA-Z]+:\/\//.test(httpEntry) ? httpEntry : `http://${httpEntry}`;
        }
      }
    } catch {
      // Ignore registry read error and fall back to port probe
    }
  }

  for (const port of [1088, 1089, 7897, 7890, 10808, 10809, 2080, 1080]) {
    if (await probeTcpPort(port)) {
      return `http://127.0.0.1:${port}`;
    }
  }
  return null;
}

export function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.once('error', () => child.kill());
  } else {
    child.kill('SIGTERM');
  }
}

function readCliVersion(binary: string): Promise<string> {
  return new Promise((resolve) => {
    const child = spawnCli(binary, ['--version'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { killProcessTree(child); resolve('detected'); }, 6000);
    child.stdout.setEncoding('utf8').on('data', (text: string) => { out = (out + text).slice(-2048); });
    child.stderr.setEncoding('utf8').on('data', (text: string) => { err = (err + text).slice(-2048); });
    child.once('error', () => { clearTimeout(timer); resolve('detected'); });
    child.once('close', () => {
      clearTimeout(timer);
      resolve((out || err).trim().split(/\r?\n/).filter(Boolean).pop()?.slice(0, 80) || 'detected');
    });
  });
}

export class AgentRunnerManager {
  private running = new Map<
    string,
    { cancel: () => void; agentId: AgentId; taskId: string; cancelled: boolean }
  >();

  getActiveRunCount(agentId: AgentId): number {
    let count = 0;
    for (const item of this.running.values()) {
      if (item.agentId === agentId) count++;
    }
    return count;
  }

  getTotalActiveRunCount(): number {
    return this.running.size;
  }

  isAgentBusyOnTask(taskId: string, agentId: AgentId): boolean {
    for (const item of this.running.values()) {
      if (item.taskId === taskId && item.agentId === agentId) return true;
    }
    return false;
  }

  cancelRun(runId: string): boolean {
    const entry = this.running.get(runId);
    if (!entry) return false;
    entry.cancelled = true;
    entry.cancel();
    return true;
  }

  cancelAllRuns(): string[] {
    const cancelled: string[] = [];
    for (const [runId, entry] of this.running.entries()) {
      entry.cancelled = true;
      entry.cancel();
      cancelled.push(runId);
    }
    return cancelled;
  }

  async checkHealth(settings: WorkbenchSettings): Promise<AgentHealth[]> {
    const configs = Object.values(settings.agents);
    return Promise.all(
      configs.map(async (cfg) => {
        const kind = inferAdapterKind(cfg.id, cfg.adapterKind);
        if (kind === 'openai_compatible') {
          const baseUrl = normalizeApiBaseUrl(cfg.apiBaseUrl);
          const keyEnv = cfg.apiKeyEnvVar?.trim() || null;
          const hasKey = !keyEnv || Boolean(process.env[keyEnv]?.trim());
          const available = Boolean(baseUrl && hasKey);
          const hint = !baseUrl
            ? '请在设置中配置有效的 OpenAI-Compatible API Base URL（如 http://127.0.0.1:11434/v1）。'
            : !hasKey
              ? `请先在系统环境变量中设置 ${keyEnv}（gcdwork 不落盘明文密钥）。`
              : null;
          return {
            id: cfg.id,
            name: cfg.name,
            role: cfg.role,
            adapterKind: kind,
            enabled: cfg.enabled,
            binaryPath: baseUrl ?? '',
            resolvedPath: baseUrl,
            available,
            version: available ? 'http-api' : null,
            hint,
            activeRuns: this.getActiveRunCount(cfg.id)
          };
        }

        const resolved = resolveBinary(cfg.binaryPath, cfg.id, kind);
        if (!resolved) {
          let hint: string | null = `未找到可执行文件：${cfg.binaryPath}`;
          if (kind === 'antigravity') {
            hint = '尚未安装 agy CLI：在 PowerShell 运行 irm https://antigravity.google/cli/install.ps1 | iex 安装并登录即可自动识别。';
          } else if (kind === 'claude_code') {
            hint = '尚未安装 Claude Code CLI：可运行 npm i -g @anthropic-ai/claude-code 后执行 claude 登录。';
          }
          return {
            id: cfg.id,
            name: cfg.name,
            role: cfg.role,
            adapterKind: kind,
            enabled: cfg.enabled,
            binaryPath: cfg.binaryPath,
            resolvedPath: null,
            available: false,
            version: null,
            hint,
            activeRuns: this.getActiveRunCount(cfg.id)
          };
        }

        const version = await readCliVersion(resolved);

        return {
          id: cfg.id,
          name: cfg.name,
          role: cfg.role,
          adapterKind: kind,
          enabled: cfg.enabled,
          binaryPath: cfg.binaryPath,
          resolvedPath: resolved,
          available: true,
          version,
          hint: null,
          activeRuns: this.getActiveRunCount(cfg.id)
        };
      })
    );
  }

  async execute(input: AdapterExecutionInput): Promise<AdapterExecutionResult> {
    const { agentConfig, workingDir, repoGitDir, mcpUrl, prompt, previousSessionId, onLog, onSessionId, onUsage } = input;
    const kind = inferAdapterKind(agentConfig.id, agentConfig.adapterKind);
    const startedMs = Date.now();
    const emptyUsage = createEmptyUsage();

    if (kind === 'openai_compatible') {
      const controller = new AbortController();
      const entry = {
        cancel: () => controller.abort(),
        agentId: agentConfig.id,
        taskId: input.task.id,
        cancelled: false
      };
      this.running.set(input.runId, entry);
      try {
        return await executeOpenAiCompatible(input, controller.signal);
      } finally {
        this.running.delete(input.runId);
      }
    }

    const resolved = resolveBinary(agentConfig.binaryPath, agentConfig.id, kind);
    if (!resolved) {
      const msg =
        kind === 'antigravity'
          ? '未检测到 agy CLI。请先在 PowerShell 运行 `irm https://antigravity.google/cli/install.ps1 | iex` 安装并运行一次 `agy` 登录。'
          : kind === 'claude_code'
            ? '未检测到 Claude Code CLI (`claude`)。请先安装 `@anthropic-ai/claude-code` 并在设置中确认路径。'
            : `未找到 ${agentConfig.name} 可执行文件 (${agentConfig.binaryPath})，请在右上角设置中检查路径。`;
      onLog('stderr', msg);
      return {
        exitCode: 127,
        summary: msg,
        sessionId: null,
        modelUsed: agentConfig.model,
        usage: emptyUsage,
        durationMs: Date.now() - startedMs,
        timedOut: false,
        cancelled: false
      };
    }

    const command = resolved;
    let args: string[] = [];
    let feedStdin = false;
    const tempFilesToClean: string[] = [];
    const cleanupHooks: Array<() => void> = [];
    const legacy = splitModelArgs(agentConfig);
    const extraArgs = agentConfig.model ? legacy.args : agentConfig.extraArgs;
    const effectiveModel =
      agentConfig.model ??
      legacy.model ??
      (kind === 'codex'
        ? readCodexDefaultModel()
        : kind === 'antigravity'
          ? AGY_DEFAULT_MODEL
          : kind === 'deepseek'
            ? 'deepseek-flash'
            : kind === 'claude_code'
              ? CLAUDE_DEFAULT_MODEL
              : null);

    if (kind === 'codex') {
      args = buildCodexExecArgs({
        workingDir,
        repoGitDir,
        mcpUrl,
        model: agentConfig.model,
        extraArgs,
        previousSessionId
      });
      feedStdin = true;
    } else if (kind === 'deepseek') {
      const scriptsDir = path.dirname(input.busCliPath);
      const dshPatchPath = path.join(scriptsDir, 'dsh-headless-patch.yml');
      const mcpStdioPath = path.join(scriptsDir, 'gcdwork-mcp-stdio.mjs');
      args = ['--profile', 'headless'];
      if (fs.existsSync(dshPatchPath)) {
        args.push('--patch', dshPatchPath);
      }
      const patchPath = path.join(os.tmpdir(), `gcdwork-dsh-run-${randomUUID()}.yml`);
      const patch = buildDeepSeekRunPatch({
        mcpStdioPath,
        mcpUrl,
        busToken: input.busToken,
        workingDir,
        model: agentConfig.model
      });
      try {
        fs.writeFileSync(patchPath, JSON.stringify(patch), { flag: 'wx', mode: 0o600 });
      } catch {
        const msg = '无法写入 DeepSeek 本轮运行的 MCP/模型配置。';
        onLog('stderr', msg);
        return {
          exitCode: 1,
          summary: msg,
          sessionId: null,
          modelUsed: effectiveModel,
          usage: emptyUsage,
          durationMs: Date.now() - startedMs,
          timedOut: false,
          cancelled: false
        };
      }
      tempFilesToClean.push(patchPath);
      args.push('--patch', patchPath);
      args.push('--json', '--permission-mode', 'danger-full-access', '--approval-policy', 'never');
      if (previousSessionId) {
        args.push('--session-id', previousSessionId);
      }
      args.push(...extraArgs);
      args.push('-'); // read prompt cleanly from stdin
      feedStdin = true;
    } else if (kind === 'antigravity') {
      cleanupHooks.push(
        ensureAntigravityMcpConfig(workingDir, mcpUrl, repoGitDir, input.busCliPath, Boolean(input.ephemeralSession))
      );
      args = [
        '-p',
        prompt,
        '--output-format',
        'stream-json',
        '--dangerously-skip-permissions'
      ];
      if (agentConfig.model || !legacy.model) args.push('--model', agentConfig.model ?? AGY_DEFAULT_MODEL);
      if (repoGitDir) {
        args.push('--add-dir', repoGitDir);
      }
      if (previousSessionId) {
        args.push('--conversation', previousSessionId);
      }
      args.push(...extraArgs);
      feedStdin = false;
    } else if (kind === 'claude_code') {
      const scriptsDir = path.dirname(input.busCliPath);
      const mcpStdioPath = path.join(scriptsDir, 'gcdwork-mcp-stdio.mjs');
      const mcpConfigPath = path.join(os.tmpdir(), `gcdwork-claude-mcp-${randomUUID()}.json`);
      try {
        const mcpConfig = buildClaudeMcpConfig({ mcpStdioPath, mcpUrl, busToken: input.busToken });
        fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig, null, 2), { flag: 'wx', mode: 0o600 });
      } catch {
        const msg = '无法写入 Claude Code 本轮运行的 MCP 桥接配置。';
        onLog('stderr', msg);
        return {
          exitCode: 1,
          summary: msg,
          sessionId: null,
          modelUsed: effectiveModel,
          usage: emptyUsage,
          durationMs: Date.now() - startedMs,
          timedOut: false,
          cancelled: false
        };
      }
      tempFilesToClean.push(mcpConfigPath);
      args = buildClaudeExecArgs({
        mcpConfigPath,
        model: agentConfig.model,
        extraArgs,
        previousSessionId
      });
      feedStdin = true;
    } else {
      // generic_cli
      const built = buildGenericCliArgs({
        argsTemplate: agentConfig.argsTemplate,
        extraArgs,
        prompt,
        workingDir,
        model: agentConfig.model,
        taskId: input.task.id,
        agentId: agentConfig.id,
        mcpUrl,
        inputMode: agentConfig.inputMode
      });
      args = built.args;
      feedStdin = built.feedStdin;
    }

    const detectedProxy = kind === 'antigravity' ? await detectLocalProxyUrl() : null;
    onLog(
      'system',
      `启动 ${agentConfig.name}${agentConfig.model ? ` | 模型: ${agentConfig.model}` : ''}${previousSessionId ? ' | 续接会话' : ''} | 工作目录: ${workingDir}${detectedProxy ? ` | 自动代理: ${detectedProxy}` : ''}`
    );

    return new Promise<AdapterExecutionResult>((resolve) => {
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        GCDWORK_TASK_ID: input.task.id,
        GCDWORK_AGENT_ID: agentConfig.id,
        GCDWORK_MCP_URL: mcpUrl,
        GCDWORK_BUS_TOKEN: input.busToken,
        GCDWORK_BUS_CLI: input.busCliPath
      };
      if (detectedProxy) {
        childEnv.HTTP_PROXY = detectedProxy;
        childEnv.HTTPS_PROXY = detectedProxy;
        childEnv.ALL_PROXY = detectedProxy;
        childEnv.http_proxy = detectedProxy;
        childEnv.https_proxy = detectedProxy;
        childEnv.all_proxy = detectedProxy;
        childEnv.NO_PROXY = '127.0.0.1,localhost,::1';
        childEnv.no_proxy = '127.0.0.1,localhost,::1';
      }

      const child = spawnCli(command, args, {
        cwd: workingDir,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: childEnv
      });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');

      const entry = {
        cancel: () => killProcessTree(child),
        agentId: agentConfig.id,
        taskId: input.task.id,
        cancelled: false
      };
      this.running.set(input.runId, entry);

      let capturedSessionId: string | null = previousSessionId;
      let lastAssistantText = '';
      let stdoutBuf = '';
      let stderrBuf = '';
      let timedOut = false;
      let agyResultStatus: 'none' | 'ok' | 'error' = 'none';
      let accumulatedUsage: UsageMetrics = createEmptyUsage();

      const timer = setTimeout(() => {
        timedOut = true;
        onLog('stderr', `运行超时（>${input.settings.runTimeoutSec}s），已触发熔断终止子进程。`);
        killProcessTree(child);
      }, input.settings.runTimeoutSec * 1000);

      const processLine = (line: string, isErr: boolean) => {
        if (!line.trim()) return;
        if (isErr) {
          onLog('stderr', line);
          return;
        }
        const obj = parseJsonLine(line);
        if (!obj) {
          lastAssistantText = line;
          onLog('stdout', line);
          return;
        }

        // Capture session / thread / conversation IDs across Codex / dsh / agy / claude NDJSON formats
        const sid =
          (typeof obj.thread_id === 'string' && obj.thread_id) ||
          (typeof obj.session_id === 'string' && obj.session_id) ||
          (typeof obj.sessionId === 'string' && obj.sessionId) ||
          (typeof obj.conversation_id === 'string' && obj.conversation_id) ||
          null;
        if (sid && sid !== capturedSessionId) {
          capturedSessionId = sid;
          onSessionId(sid);
        }

        // Capture live token usage across Codex, DeepSeek, Antigravity, and Claude Code
        const usageDelta = extractUsageFromEvent(obj);
        if (usageDelta) {
          accumulatedUsage = addUsage(accumulatedUsage, usageDelta);
          onUsage?.(accumulatedUsage, Date.now() - startedMs);
        }

        const classified = classifyAgentJsonEvent(obj, line, lastAssistantText);
        if (classified.resultStatus) {
          agyResultStatus = classified.resultStatus;
        }
        if (classified.assistantText !== undefined) {
          lastAssistantText = classified.assistantText;
        }
        if (!classified.skipLog) {
          onLog(classified.stream, classified.text);
        }
        if (classified.scheduleExit) {
          setTimeout(() => {
            if (this.running.has(input.runId)) {
              killProcessTree(child);
            }
          }, 1500);
        }
      };

      child.stdout.on('data', (chunk: string) => {
        stdoutBuf += chunk;
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const l of lines) processLine(l, false);
      });

      child.stderr.on('data', (chunk: string) => {
        stderrBuf += chunk;
        const lines = stderrBuf.split(/\r?\n/);
        stderrBuf = lines.pop() ?? '';
        for (const l of lines) processLine(l, true);
      });

      child.stdin.on('error', (err) => onLog('stderr', `无法写入 Agent 标准输入：${err.message}`));
      child.stdin.end(feedStdin ? prompt : undefined, 'utf8');

      child.on('error', (err) => {
        clearTimeout(timer);
        this.running.delete(input.runId);
        onLog('stderr', `进程启动失败: ${err.message}`);
        resolve({
          exitCode: 1,
          summary: `启动失败: ${err.message}`,
          sessionId: capturedSessionId,
          modelUsed: effectiveModel,
          usage: accumulatedUsage,
          durationMs: Date.now() - startedMs,
          timedOut,
          cancelled: entry.cancelled
        });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (stdoutBuf.trim()) processLine(stdoutBuf, false);
        if (stderrBuf.trim()) processLine(stderrBuf, true);
        this.running.delete(input.runId);
        const normalizedCode =
          agyResultStatus === 'ok'
            ? 0
            : agyResultStatus === 'error'
              ? (code && code !== 0 ? code : 1)
              : (code ?? (timedOut ? 124 : 1));
        resolve({
          exitCode: normalizedCode,
          summary: lastAssistantText || (normalizedCode === 0 ? '执行完成' : `退出码 ${normalizedCode}`),
          sessionId: capturedSessionId,
          modelUsed: effectiveModel,
          usage: accumulatedUsage,
          durationMs: Date.now() - startedMs,
          timedOut,
          cancelled: entry.cancelled
        });
      });
    }).finally(() => {
      for (const hook of cleanupHooks) {
        try {
          hook();
        } catch {
          // Best-effort cleanup
        }
      }
      for (const tmp of tempFilesToClean) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // Best-effort cleanup of per-run temporary files
        }
      }
    });
  }
}
