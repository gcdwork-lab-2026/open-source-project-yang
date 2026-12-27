import type { AdapterKind, AgentConfig, AgentId, BillingMode, UsageMetrics } from '../types.js';

export interface ModelRate {
  /** Input price per 1M uncached tokens */
  inputPerMillion: number;
  /** Cached input read price per 1M tokens */
  cachedInputPerMillion: number;
  /** Output price per 1M tokens */
  outputPerMillion: number;
  currency: 'CNY' | 'USD';
  billingMode: BillingMode;
}

const USD_TO_CNY = 7.25;

const DEFAULT_RATES: Record<string, ModelRate> = {
  deepseek: {
    inputPerMillion: 2.0,
    cachedInputPerMillion: 0.2,
    outputPerMillion: 3.0,
    currency: 'CNY',
    billingMode: 'api'
  },
  codex: {
    inputPerMillion: 2.5,
    cachedInputPerMillion: 0.25,
    outputPerMillion: 15.0,
    currency: 'USD',
    billingMode: 'subscription'
  },
  antigravity: {
    inputPerMillion: 1.25,
    cachedInputPerMillion: 0.125,
    outputPerMillion: 10.0,
    currency: 'USD',
    billingMode: 'subscription'
  },
  claude_code: {
    inputPerMillion: 3.0,
    cachedInputPerMillion: 0.3,
    outputPerMillion: 15.0,
    currency: 'USD',
    billingMode: 'subscription'
  },
  generic: {
    inputPerMillion: 1.0,
    cachedInputPerMillion: 0.1,
    outputPerMillion: 4.0,
    currency: 'USD',
    billingMode: 'api'
  }
};

function resolveBillingKind(agentId: AgentId, config?: Pick<AgentConfig, 'adapterKind' | 'billingMode'>): AdapterKind {
  if (config?.adapterKind) return config.adapterKind;
  if (agentId === 'deepseek') return 'deepseek';
  if (agentId === 'antigravity') return 'antigravity';
  if (agentId === 'codex') return 'codex';
  if (agentId === 'claude') return 'claude_code';
  return 'generic_cli';
}

export function resolveModelRate(
  agentId: AgentId,
  model: string | null,
  config?: Pick<AgentConfig, 'adapterKind' | 'billingMode'>
): ModelRate {
  const m = (model ?? '').toLowerCase();
  const kind = resolveBillingKind(agentId, config);
  const overrideMode = config?.billingMode;

  const withMode = (rate: ModelRate): ModelRate =>
    overrideMode ? { ...rate, billingMode: overrideMode } : rate;

  if (kind === 'deepseek') {
    if (m.includes('pro') || m.includes('reasoner')) {
      return withMode({
        inputPerMillion: 4.0,
        cachedInputPerMillion: 0.4,
        outputPerMillion: 12.0,
        currency: 'CNY',
        billingMode: 'api'
      });
    }
    return withMode(DEFAULT_RATES.deepseek);
  }

  if (kind === 'antigravity') {
    if (m.includes('flash')) {
      return withMode({
        inputPerMillion: 0.3,
        cachedInputPerMillion: 0.03,
        outputPerMillion: 2.5,
        currency: 'USD',
        billingMode: 'subscription'
      });
    }
    if (m.includes('opus')) {
      return withMode({
        inputPerMillion: 15.0,
        cachedInputPerMillion: 1.5,
        outputPerMillion: 75.0,
        currency: 'USD',
        billingMode: 'subscription'
      });
    }
    if (m.includes('sonnet')) {
      return withMode({
        inputPerMillion: 3.0,
        cachedInputPerMillion: 0.3,
        outputPerMillion: 15.0,
        currency: 'USD',
        billingMode: 'subscription'
      });
    }
    return withMode(DEFAULT_RATES.antigravity);
  }

  if (kind === 'claude_code') {
    if (m.includes('opus')) {
      return withMode({
        inputPerMillion: 15.0,
        cachedInputPerMillion: 1.5,
        outputPerMillion: 75.0,
        currency: 'USD',
        billingMode: 'subscription'
      });
    }
    if (m.includes('haiku')) {
      return withMode({
        inputPerMillion: 0.8,
        cachedInputPerMillion: 0.08,
        outputPerMillion: 4.0,
        currency: 'USD',
        billingMode: 'subscription'
      });
    }
    return withMode(DEFAULT_RATES.claude_code);
  }

  if (kind === 'codex') {
    if (m.includes('mini') || m.includes('nano')) {
      return withMode({
        inputPerMillion: 0.4,
        cachedInputPerMillion: 0.04,
        outputPerMillion: 1.6,
        currency: 'USD',
        billingMode: 'subscription'
      });
    }
    return withMode(DEFAULT_RATES.codex);
  }

  // Custom CLI / OpenAI-compatible models
  if (m.includes('deepseek')) {
    return withMode(DEFAULT_RATES.deepseek);
  }
  if (m.includes('mini') || m.includes('flash') || m.includes('haiku') || m.includes('qwen')) {
    return withMode({
      inputPerMillion: 0.35,
      cachedInputPerMillion: 0.035,
      outputPerMillion: 1.5,
      currency: 'USD',
      billingMode: 'api'
    });
  }
  return withMode(DEFAULT_RATES.generic);
}

export function createEmptyUsage(): UsageMetrics {
  return {
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0
  };
}

export function addUsage(acc: UsageMetrics, delta: UsageMetrics): UsageMetrics {
  const inputTokens = acc.inputTokens + delta.inputTokens;
  const cachedTokens = acc.cachedTokens + delta.cachedTokens;
  const outputTokens = acc.outputTokens + delta.outputTokens;
  const reasoningTokens = acc.reasoningTokens + delta.reasoningTokens;
  const totalTokens = Math.max(
    acc.totalTokens + delta.totalTokens,
    inputTokens + cachedTokens + outputTokens
  );
  return { inputTokens, cachedTokens, outputTokens, reasoningTokens, totalTokens };
}

/**
 * Converts a CLI's thread-cumulative usage snapshot (e.g. `codex exec resume`)
 * into the true per-run incremental delta by subtracting prior runs on the same session.
 * If the reported usage is smaller than prior totals (per-turn delta CLI), returns `reported` unchanged.
 */
export function subtractCumulativeUsage(reported: UsageMetrics, priorTotals: UsageMetrics): UsageMetrics {
  if (priorTotals.totalTokens <= 0) return reported;
  const reportedRawInput = reported.inputTokens + reported.cachedTokens;
  const priorRawInput = priorTotals.inputTokens + priorTotals.cachedTokens;
  if (
    reported.totalTokens < priorTotals.totalTokens ||
    reportedRawInput < priorRawInput ||
    reported.outputTokens < priorTotals.outputTokens
  ) {
    return reported;
  }
  const deltaRawInput = reportedRawInput - priorRawInput;
  const deltaCached = Math.min(deltaRawInput, Math.max(0, reported.cachedTokens - priorTotals.cachedTokens));
  const deltaUncachedInput = Math.max(0, deltaRawInput - deltaCached);
  const deltaOutput = Math.max(0, reported.outputTokens - priorTotals.outputTokens);
  const deltaReasoning = Math.max(0, reported.reasoningTokens - priorTotals.reasoningTokens);
  return {
    inputTokens: deltaUncachedInput,
    cachedTokens: deltaCached,
    outputTokens: deltaOutput,
    reasoningTokens: deltaReasoning,
    totalTokens: deltaUncachedInput + deltaCached + deltaOutput
  };
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

/**
 * Extracts a usage delta from a single parsed NDJSON event across Codex, DeepSeek Harness,
 * Antigravity, and Claude Code stream-json events.
 * Note on semantics:
 * - Returned `inputTokens` represents UNCACHED input tokens, `cachedTokens` represents cache-read tokens,
 *   so `totalInput = inputTokens + cachedTokens`.
 */
export function extractUsageFromEvent(obj: Record<string, unknown>): UsageMetrics | null {
  const eventType = String(obj.type ?? obj.event ?? '');

  // 1. Codex: {"type":"turn.completed","usage":{"input_tokens":437479,"cached_input_tokens":418048,"output_tokens":2175,"reasoning_output_tokens":292}}
  if (eventType === 'turn.completed' && obj.usage && typeof obj.usage === 'object') {
    const u = obj.usage as Record<string, unknown>;
    const rawInput = num(u.input_tokens);
    const cached = num(u.cached_input_tokens);
    const uncachedInput = Math.max(0, rawInput - cached);
    const output = num(u.output_tokens);
    const reasoning = num(u.reasoning_output_tokens);
    const total = num(u.total_tokens) || rawInput + output;
    if (total === 0 && rawInput === 0 && output === 0) return null;
    return {
      inputTokens: uncachedInput,
      cachedTokens: cached,
      outputTokens: output,
      reasoningTokens: reasoning,
      totalTokens: total
    };
  }

  // 2. DeepSeek Harness: {"type":"status","phase":"step_end","usage":{"inputTokens":235,"outputTokens":1263,"cacheReadTokens":63744,"cacheWriteTokens":0,"totalTokens":65242}}
  if (eventType === 'status' && obj.phase === 'step_end' && obj.usage && typeof obj.usage === 'object') {
    const u = obj.usage as Record<string, unknown>;
    const uncachedInput = num(u.inputTokens) + num(u.cacheWriteTokens);
    const cached = num(u.cacheReadTokens);
    const output = num(u.outputTokens);
    const reasoning = num(u.reasoningTokens);
    const total = num(u.totalTokens) || uncachedInput + cached + output;
    if (total === 0) return null;
    return {
      inputTokens: uncachedInput,
      cachedTokens: cached,
      outputTokens: output,
      reasoningTokens: reasoning,
      totalTokens: total
    };
  }

  // 3. Claude Code stream-json result: {"type":"result","usage":{"input_tokens":120,"cache_creation_input_tokens":300,"cache_read_input_tokens":4000,"output_tokens":250}}
  if (eventType === 'result' && obj.usage && typeof obj.usage === 'object') {
    const u = obj.usage as Record<string, unknown>;
    const uncachedInput = num(u.input_tokens) + num(u.cache_creation_input_tokens);
    const cached = num(u.cache_read_input_tokens) || num(u.cached_input_tokens) || num(u.cached_tokens);
    const output = num(u.output_tokens);
    const reasoning = num(u.reasoning_output_tokens) || num(u.reasoning_tokens);
    const total = num(u.total_tokens) || uncachedInput + cached + output;
    if (total === 0) return null;
    return {
      inputTokens: uncachedInput,
      cachedTokens: cached,
      outputTokens: output,
      reasoningTokens: reasoning,
      totalTokens: total
    };
  }

  // 4. Antigravity: {"event":"result","result":{"usage":{...}}}
  if (eventType === 'result' && obj.result && typeof obj.result === 'object') {
    const res = obj.result as Record<string, unknown>;
    if (res.usage && typeof res.usage === 'object') {
      const u = res.usage as Record<string, unknown>;
      const rawInput = num(u.input_tokens) || num(u.inputTokens) || num(u.prompt_tokens) || num(u.promptTokens);
      const cached =
        num(u.cached_input_tokens) ||
        num(u.cached_tokens) ||
        num(u.cache_read_tokens) ||
        num(u.cacheReadTokens);
      const output =
        num(u.output_tokens) || num(u.outputTokens) || num(u.completion_tokens) || num(u.completionTokens);
      const reasoning =
        num(u.reasoning_output_tokens) ||
        num(u.reasoning_tokens) ||
        num(u.thoughts_tokens) ||
        num(u.thoughtsTokenCount);
      const uncachedInput = rawInput >= cached ? rawInput - cached : rawInput;
      const total = num(u.total_tokens) || num(u.totalTokens) || uncachedInput + cached + output;
      if (total === 0) return null;
      return {
        inputTokens: uncachedInput,
        cachedTokens: cached,
        outputTokens: output,
        reasoningTokens: reasoning,
        totalTokens: total
      };
    }
  }

  return null;
}

export function estimateRunCost(
  agentId: AgentId,
  model: string | null,
  usage: UsageMetrics,
  config?: Pick<AgentConfig, 'adapterKind' | 'billingMode'>
): { costUsd: number; costCny: number; billingMode: BillingMode } {
  const rate = resolveModelRate(agentId, model, config);
  const rawCost =
    (usage.inputTokens / 1_000_000) * rate.inputPerMillion +
    (usage.cachedTokens / 1_000_000) * rate.cachedInputPerMillion +
    (usage.outputTokens / 1_000_000) * rate.outputPerMillion;

  const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;
  if (rate.currency === 'CNY') {
    return {
      costCny: round6(rawCost),
      costUsd: round6(rawCost / USD_TO_CNY),
      billingMode: rate.billingMode
    };
  }
  return {
    costUsd: round6(rawCost),
    costCny: round6(rawCost * USD_TO_CNY),
    billingMode: rate.billingMode
  };
}
