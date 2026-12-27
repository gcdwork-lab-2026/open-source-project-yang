import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AdapterKind, AgentConfig, AgentId } from '../types.js';

export const MODEL_ID = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i;
export const AGY_DEFAULT_MODEL = 'gemini-4-neon-medium';
export const AGY_MODELS = [
  { id: AGY_DEFAULT_MODEL, label: 'Gemini 4 Neon (Medium)' },
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
  { id: 'gemini-4-argon-medium', label: 'Gemini 4 Argon (Medium)' },
  { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
  { id: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)' }
];
export const DSH_PROVIDER = 'deepseek-official';
export const DSH_MODELS = [
  { id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash' },
  { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' }
];
export const CLAUDE_DEFAULT_MODEL = 'claude-sonnet-4-5';
export const CLAUDE_MODELS = [
  { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' },
  { id: 'claude-opus-4-1', label: 'Claude Opus 4.1' },
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' }
];

export function readCodexDefaultModel(): string | null {
  try {
    const home = process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
    const cfgPath = path.join(home, 'config.toml');
    if (!fs.existsSync(cfgPath)) return null;
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const match = raw.match(/^\s*model\s*=\s*["']([^"'\r\n]+)["']/m);
    const id = match?.[1]?.trim();
    return id && MODEL_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

export function inferAdapterKind(agentId: AgentId, explicit?: AdapterKind): AdapterKind {
  if (explicit) return explicit;
  if (agentId === 'codex') return 'codex';
  if (agentId === 'antigravity') return 'antigravity';
  if (agentId === 'deepseek') return 'deepseek';
  if (agentId === 'claude') return 'claude_code';
  return 'generic_cli';
}

export function splitModelArgs(config: AgentConfig): { model: string | null; args: string[] } {
  const kind = inferAdapterKind(config.id, config.adapterKind);
  if (kind === 'deepseek' || kind === 'openai_compatible') return { model: null, args: config.extraArgs };

  let model: string | null = null;
  const args: string[] = [];
  const isCodex = kind === 'codex';
  for (let index = 0; index < config.extraArgs.length; index++) {
    const arg = config.extraArgs[index];
    const next = config.extraArgs[index + 1];
    const configOverride = isCodex && (arg === '-c' || arg === '--config') && /^\s*model\s*=/.test(next ?? '');
    const inlineConfig = isCodex ? arg.match(/^(?:--config=|-c=?)\s*model\s*=\s*(.+)$/) : null;
    const longModel = arg.match(/^--model=(.+)$/);
    const shortModel = isCodex ? arg.match(/^-m=?([^=-].*)$/) : null;
    const inlineModel = inlineConfig ?? longModel ?? shortModel;
    if (configOverride || ((arg === '--model' || (isCodex && arg === '-m')) && next && !next.startsWith('-'))) {
      model = (configOverride ? next.split('=').slice(1).join('=') : next).trim().replace(/^(['"])(.*)\1$/, '$2');
      index++;
    } else if (inlineModel) {
      model = inlineModel[1].replace(/^(['"])(.*)\1$/, '$2');
    } else {
      args.push(arg);
    }
  }
  return { model, args };
}
