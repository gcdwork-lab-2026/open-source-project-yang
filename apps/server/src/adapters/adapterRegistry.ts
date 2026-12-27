import type { AdapterKind, AgentConfig, UsageMetrics } from '../types.js';
import type { AdapterExecutionInput, AdapterExecutionResult } from './agentAdapters.js';
import { createEmptyUsage } from '../billing/pricing.js';

export interface ClaudeExecArgsParams {
  mcpConfigPath: string;
  model: string | null;
  extraArgs: string[];
  previousSessionId: string | null;
}

export function buildClaudeMcpConfig(params: {
  mcpStdioPath: string;
  mcpUrl: string;
  busToken: string;
}): Record<string, unknown> {
  return {
    mcpServers: {
      'gcdwork-bus': {
        command: process.execPath,
        args: [params.mcpStdioPath, params.mcpUrl],
        env: {
          GCDWORK_BUS_TOKEN: params.busToken,
          GCDWORK_MCP_URL: params.mcpUrl
        }
      }
    }
  };
}

export function buildClaudeExecArgs(params: ClaudeExecArgsParams): string[] {
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--dangerously-skip-permissions',
    '--mcp-config',
    params.mcpConfigPath
  ];
  if (params.model) {
    args.push('--model', params.model);
  }
  if (params.previousSessionId) {
    args.push('--resume', params.previousSessionId);
  }
  args.push(...params.extraArgs);
  return args;
}

export interface GenericCliArgsParams {
  argsTemplate: string[] | null | undefined;
  extraArgs: string[];
  prompt: string;
  workingDir: string;
  model: string | null;
  taskId: string;
  agentId: string;
  mcpUrl: string;
  inputMode?: 'stdin' | 'arg';
}

export function buildGenericCliArgs(params: GenericCliArgsParams): { args: string[]; feedStdin: boolean } {
  const replacements: Record<string, string> = {
    '{{prompt}}': params.prompt,
    '{{workdir}}': params.workingDir,
    '{{model}}': params.model ?? '',
    '{{taskId}}': params.taskId,
    '{{agentId}}': params.agentId,
    '{{mcpUrl}}': params.mcpUrl
  };
  let promptInjectedInArgs = false;
  const template = params.argsTemplate && params.argsTemplate.length > 0 ? params.argsTemplate : [];
  const expanded: string[] = [];

  for (const [index, raw] of template.entries()) {
    if (!params.model && (raw === '{{model}}' || raw === '--model={{model}}' ||
        (raw === '--model' && template[index + 1] === '{{model}}'))) continue;
    // Expand the template once. Values can themselves contain literal placeholders.
    const next = raw.replace(/\{\{\w+\}\}/g, (token) => {
      if (token === '{{prompt}}') promptInjectedInArgs = true;
      return replacements[token] ?? token;
    });
    if (next) expanded.push(next);
  }

  if (params.inputMode === 'arg' && !promptInjectedInArgs) {
    expanded.push(params.prompt);
    promptInjectedInArgs = true;
  }

  expanded.push(...params.extraArgs);
  return { args: expanded, feedStdin: !promptInjectedInArgs };
}

export function normalizeApiBaseUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export async function executeOpenAiCompatible(
  input: AdapterExecutionInput,
  cancelSignal: AbortSignal
): Promise<AdapterExecutionResult> {
  const { agentConfig, prompt, settings, onLog, onUsage } = input;
  const startedMs = Date.now();
  const emptyUsage = createEmptyUsage();
  const baseUrl = normalizeApiBaseUrl(agentConfig.apiBaseUrl);
  if (!baseUrl) {
    const msg = `${agentConfig.name} 未配置有效的 OpenAI-Compatible API 地址（需以 http:// 或 https:// 开头）。`;
    onLog('stderr', msg);
    return {
      exitCode: 2,
      summary: msg,
      sessionId: null,
      modelUsed: agentConfig.model,
      usage: emptyUsage,
      durationMs: Date.now() - startedMs,
      timedOut: false,
      cancelled: false
    };
  }

  const keyEnv = agentConfig.apiKeyEnvVar?.trim() || null;
  const apiKey = keyEnv ? process.env[keyEnv]?.trim() || null : null;
  if (keyEnv && !apiKey) {
    const msg = `环境变量 ${keyEnv} 未设置，无法调用 ${agentConfig.name}。请先在系统环境变量中配置该密钥（gcdwork 不落盘明文密钥）。`;
    onLog('stderr', msg);
    return {
      exitCode: 2,
      summary: msg,
      sessionId: null,
      modelUsed: agentConfig.model,
      usage: emptyUsage,
      durationMs: Date.now() - startedMs,
      timedOut: false,
      cancelled: false
    };
  }

  const model = agentConfig.model?.trim() || 'gpt-4o-mini';
  const endpoint = `${baseUrl}/chat/completions`;
  onLog('system', `调用 OpenAI-Compatible API: ${endpoint} | 模型: ${model}`);

  const controller = new AbortController();
  let timedOut = false;
  let cancelled = false;
  const onExternalAbort = () => {
    cancelled = true;
    controller.abort();
  };
  if (cancelSignal.aborted) {
    cancelled = true;
    controller.abort();
  } else {
    cancelSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    onLog('stderr', `API 请求超时（>${settings.runTimeoutSec}s），已中止请求。`);
    controller.abort();
  }, settings.runTimeoutSec * 1000);

  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }]
      })
    });

    const rawText = await res.text();
    if (!res.ok) {
      const msg = `API 返回 HTTP ${res.status}: ${rawText.slice(0, 400)}`;
      onLog('stderr', msg);
      return {
        exitCode: 1,
        summary: msg,
        sessionId: null,
        modelUsed: model,
        usage: emptyUsage,
        durationMs: Date.now() - startedMs,
        timedOut,
        cancelled
      };
    }

    const data = JSON.parse(rawText) as {
      model?: string;
      error?: unknown;
      choices?: Array<{
        finish_reason?: string;
        message?: { refusal?: string; content?: string | Array<{ type?: string; text?: string }> };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
        completion_tokens_details?: { reasoning_tokens?: number };
      };
    };

    const choice = data.choices?.[0];
    const msgContent = choice?.message?.content;
    const text =
      typeof msgContent === 'string'
        ? msgContent
        : Array.isArray(msgContent)
          ? msgContent
              .map((part) => (typeof part?.text === 'string' ? part.text : ''))
              .filter(Boolean)
              .join('\n')
          : '';

    const rawPrompt = tokenCount(data.usage?.prompt_tokens);
    const cached = tokenCount(data.usage?.prompt_tokens_details?.cached_tokens);
    const output = tokenCount(data.usage?.completion_tokens);
    const reasoning = tokenCount(data.usage?.completion_tokens_details?.reasoning_tokens);
    const uncached = Math.max(0, rawPrompt - cached);
    const total = Math.max(tokenCount(data.usage?.total_tokens), uncached + cached + output);
    const usage: UsageMetrics = {
      inputTokens: uncached,
      cachedTokens: cached,
      outputTokens: output,
      reasoningTokens: reasoning,
      totalTokens: total
    };
    const durationMs = Date.now() - startedMs;
    if (usage.totalTokens > 0) {
      onUsage?.(usage, durationMs);
    }
    if (text.trim()) onLog('assistant', text);
    let failure: string | undefined;
    if (data.error) failure = 'API 返回错误，未完成请求。';
    else if (choice?.message?.refusal) failure = '模型拒绝了本次请求。';
    else if (choice?.finish_reason && ['length', 'content_filter', 'tool_calls', 'function_call'].includes(choice.finish_reason)) {
      failure = `模型未完成回复（finish_reason=${choice.finish_reason}）。`;
    } else if (!text.trim()) failure = 'API 未返回有效的助手文本。';
    if (failure) onLog('stderr', failure);
    return {
      exitCode: failure ? 1 : 0,
      summary: failure ?? text,
      sessionId: null,
      modelUsed: typeof data.model === 'string' && data.model ? data.model : model,
      usage,
      durationMs,
      timedOut: false,
      cancelled: false
    };
  } catch (err) {
    const msg = cancelled
      ? '已取消 API 请求'
      : timedOut
        ? `API 请求超时（>${settings.runTimeoutSec}s）`
        : `API 请求失败: ${err instanceof Error ? err.message : String(err)}`;
    onLog('stderr', msg);
    return {
      exitCode: timedOut ? 124 : 1,
      summary: msg,
      sessionId: null,
      modelUsed: model,
      usage: emptyUsage,
      durationMs: Date.now() - startedMs,
      timedOut,
      cancelled
    };
  } finally {
    clearTimeout(timer);
    cancelSignal.removeEventListener('abort', onExternalAbort);
  }
}

export interface AgentAdapterMeta {
  kind: AdapterKind;
  label: string;
  defaultCommand: string | null;
  supportsCliBinary: boolean;
  defaultBillingMode: 'api' | 'subscription';
}

export class AdapterRegistry {
  private adapters = new Map<AdapterKind, AgentAdapterMeta>();

  constructor() {
    this.register({
      kind: 'codex',
      label: 'Codex CLI',
      defaultCommand: 'codex',
      supportsCliBinary: true,
      defaultBillingMode: 'subscription'
    });
    this.register({
      kind: 'antigravity',
      label: 'Antigravity (agy)',
      defaultCommand: 'agy',
      supportsCliBinary: true,
      defaultBillingMode: 'subscription'
    });
    this.register({
      kind: 'deepseek',
      label: 'DeepSeek Harness (dsh)',
      defaultCommand: 'dsh',
      supportsCliBinary: true,
      defaultBillingMode: 'api'
    });
    this.register({
      kind: 'claude_code',
      label: 'Claude Code CLI',
      defaultCommand: 'claude',
      supportsCliBinary: true,
      defaultBillingMode: 'subscription'
    });
    this.register({
      kind: 'generic_cli',
      label: '自定义 CLI Agent',
      defaultCommand: null,
      supportsCliBinary: true,
      defaultBillingMode: 'api'
    });
    this.register({
      kind: 'openai_compatible',
      label: 'OpenAI-Compatible API',
      defaultCommand: null,
      supportsCliBinary: false,
      defaultBillingMode: 'api'
    });
  }

  register(meta: AgentAdapterMeta): void {
    this.adapters.set(meta.kind, meta);
  }

  get(kind: AdapterKind): AgentAdapterMeta {
    return this.adapters.get(kind) ?? this.adapters.get('generic_cli')!;
  }

  list(): AgentAdapterMeta[] {
    return [...this.adapters.values()];
  }

  getDefaultCommand(kind: AdapterKind, config?: AgentConfig): string | null {
    return this.get(kind).defaultCommand ?? (config?.binaryPath || null);
  }
}

export const defaultAdapterRegistry = new AdapterRegistry();
