import type { AdapterKind, AgentConfig, AgentId, ParticipantId } from './types';

export interface ParticipantMeta {
  label: string;
  short: string;
  color: string;
  soft: string;
  border: string;
  billingTag: string;
}

export const ADAPTER_KIND_LABELS: Record<AdapterKind, string> = {
  codex: 'Codex CLI',
  antigravity: 'Antigravity (agy)',
  deepseek: 'DeepSeek Harness',
  claude_code: 'Claude Code CLI',
  generic_cli: '自定义 CLI Agent',
  openai_compatible: 'OpenAI-Compatible API'
};

const BUILTIN_META: Record<string, ParticipantMeta> = {
  codex: {
    label: 'Codex',
    short: 'CX',
    color: 'var(--agent-codex)',
    soft: 'var(--agent-codex-soft)',
    border: 'var(--agent-codex-border)',
    billingTag: '订阅额度'
  },
  antigravity: {
    label: 'Antigravity',
    short: 'AG',
    color: 'var(--agent-agy)',
    soft: 'var(--agent-agy-soft)',
    border: 'var(--agent-agy-border)',
    billingTag: '订阅额度'
  },
  deepseek: {
    label: 'DeepSeek',
    short: 'DS',
    color: 'var(--agent-ds)',
    soft: 'var(--agent-ds-soft)',
    border: 'var(--agent-ds-border)',
    billingTag: 'API 实付'
  },
  claude: {
    label: 'Claude Code',
    short: 'CC',
    color: '#f59e0b',
    soft: 'color-mix(in srgb, #f59e0b 14%, transparent)',
    border: 'color-mix(in srgb, #f59e0b 36%, transparent)',
    billingTag: '订阅额度'
  },
  human: {
    label: '我 (中控)',
    short: '我',
    color: 'var(--agent-human)',
    soft: 'var(--agent-human-soft)',
    border: 'var(--agent-human-border)',
    billingTag: ''
  },
  system: {
    label: '系统',
    short: 'SYS',
    color: 'var(--text-secondary)',
    soft: 'var(--bg-hover)',
    border: 'var(--border-subtle)',
    billingTag: ''
  },
  all: {
    label: '全体 Agent',
    short: 'ALL',
    color: 'var(--warning)',
    soft: 'var(--warning-soft)',
    border: 'var(--warning-border)',
    billingTag: ''
  }
};

export function getParticipantMeta(
  id: ParticipantId,
  agents?: Record<AgentId, AgentConfig> | null
): ParticipantMeta {
  const cfg = agents?.[id];
  const builtin = BUILTIN_META[id];
  if (builtin) {
    return {
      ...builtin,
      label: cfg?.name && id !== 'codex' && id !== 'antigravity' && id !== 'deepseek' ? cfg.name : builtin.label,
      billingTag: cfg?.billingMode === 'api' ? 'API 实付' : cfg?.billingMode === 'subscription' ? '订阅额度' : builtin.billingTag
    };
  }
  const color = cfg?.color || '#8b5cf6';
  const label = cfg?.name || id;
  const clean = id.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  const short = clean.slice(0, 2) || 'AG';
  return {
    label,
    short,
    color,
    soft: `color-mix(in srgb, ${color} 14%, transparent)`,
    border: `color-mix(in srgb, ${color} 36%, transparent)`,
    billingTag: cfg?.billingMode === 'subscription' ? '订阅额度' : 'API 实付'
  };
}

export function getAllAgentIds(agents?: Record<AgentId, AgentConfig> | null): AgentId[] {
  if (!agents) return ['codex', 'antigravity', 'deepseek'];
  const keys = Object.keys(agents);
  return keys.length > 0 ? keys : ['codex', 'antigravity', 'deepseek'];
}

export function getEnabledAgentIds(agents?: Record<AgentId, AgentConfig> | null): AgentId[] {
  if (!agents) return ['codex', 'antigravity', 'deepseek'];
  const enabled = Object.values(agents)
    .filter((a) => a.enabled)
    .map((a) => a.id);
  return enabled.length > 0 ? enabled : getAllAgentIds(agents);
}
