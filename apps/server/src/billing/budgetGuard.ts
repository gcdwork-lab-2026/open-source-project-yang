import type { WorkbenchDB } from '../db/database.js';
import type {
  BudgetSettings,
  BudgetUsageSnapshot,
  TaskBudgetOverride,
  TaskRecord,
  WorkbenchSettings
} from '../types.js';

export interface BudgetDimensionItem {
  key: 'task_tokens' | 'task_cost' | 'daily_cost';
  label: string;
  used: number;
  limit: number;
  ratio: number;
  formattedUsed: string;
  formattedLimit: string;
}

export interface BudgetEvaluationResult {
  status: 'ok' | 'warn' | 'exceeded';
  breaches: BudgetDimensionItem[];
  newWarnings: BudgetDimensionItem[];
  snapshot: BudgetUsageSnapshot;
}

export function createDefaultBudgetOverride(): TaskBudgetOverride {
  const now = new Date();
  return {
    extraTokens: 0,
    extraCostCny: 0,
    extraDailyCostCny: 0,
    dailyBudgetDate: [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-'),
    bypassBudget: false,
    warnedKeys: []
  };
}

export function normalizeBudgetOverride(raw: TaskBudgetOverride | null | undefined): TaskBudgetOverride {
  const defaults = createDefaultBudgetOverride();
  if (!raw) return defaults;
  const sameDay = raw.dailyBudgetDate === defaults.dailyBudgetDate;
  return {
    dailyBudgetDate: defaults.dailyBudgetDate,
    extraDailyCostCny: sameDay && Number.isFinite(raw.extraDailyCostCny) && raw.extraDailyCostCny > 0 ? raw.extraDailyCostCny : 0,
    extraTokens: Number.isFinite(raw.extraTokens) && raw.extraTokens > 0 ? Math.floor(raw.extraTokens) : 0,
    extraCostCny: Number.isFinite(raw.extraCostCny) && raw.extraCostCny > 0 ? Number(raw.extraCostCny) : 0,
    bypassBudget: Boolean(raw.bypassBudget),
    warnedKeys: Array.isArray(raw.warnedKeys) ? raw.warnedKeys.filter((k): k is string =>
      typeof k === 'string' && (sameDay || !k.endsWith(':daily_cost'))) : []
  };
}

function formatTokensShort(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatCny(v: number): string {
  if (v === 0) return '¥0.00';
  if (v < 0.01) return `¥${v.toFixed(4)}`;
  return `¥${v.toFixed(2)}`;
}

export function getDailyBudgetSnapshot(db: WorkbenchDB, settings: WorkbenchSettings): BudgetUsageSnapshot {
  const b: BudgetSettings = settings.budget;
  const dailyCostCny = db.getDailyCostCny(b.countSubscriptionCost);
  const dailyRatio = b.dailyMaxCostCny && b.dailyMaxCostCny > 0 ? dailyCostCny / b.dailyMaxCostCny : null;
  return {
    enabled: b.enabled,
    countSubscriptionCost: b.countSubscriptionCost,
    softWarnRatio: b.softWarnRatio,
    actionOnExceed: b.actionOnExceed,
    dailyCostCny,
    dailyMaxCostCny: b.dailyMaxCostCny,
    dailyRatio
  };
}

export function evaluateTaskBudget(
  db: WorkbenchDB,
  taskId: string,
  settings: WorkbenchSettings
): BudgetEvaluationResult {
  const b = settings.budget;
  const task = db.getTask(taskId);
  const override = normalizeBudgetOverride(task?.budgetOverride);
  const taskTotals = db.getTaskUsageTotals(taskId, b.countSubscriptionCost);
  const dailyCostCny = db.getDailyCostCny(b.countSubscriptionCost);

  const effectiveTaskMaxTokens =
    b.taskMaxTokens != null && b.taskMaxTokens > 0 ? b.taskMaxTokens + override.extraTokens : null;
  const effectiveTaskMaxCostCny =
    b.taskMaxCostCny != null && b.taskMaxCostCny > 0 ? Number((b.taskMaxCostCny + override.extraCostCny).toFixed(4)) : null;
  const effectiveDailyMaxCostCny =
    b.dailyMaxCostCny != null && b.dailyMaxCostCny > 0 ? Number((b.dailyMaxCostCny + override.extraDailyCostCny).toFixed(4)) : null;

  const snapshot: BudgetUsageSnapshot = {
    enabled: b.enabled,
    countSubscriptionCost: b.countSubscriptionCost,
    softWarnRatio: b.softWarnRatio,
    actionOnExceed: b.actionOnExceed,
    dailyCostCny,
    dailyMaxCostCny: effectiveDailyMaxCostCny,
    dailyRatio: effectiveDailyMaxCostCny ? dailyCostCny / effectiveDailyMaxCostCny : null,
    taskTokens: taskTotals.totalTokens,
    taskMaxTokens: effectiveTaskMaxTokens,
    taskCostCny: taskTotals.costCny,
    taskMaxCostCny: effectiveTaskMaxCostCny
  };

  if (!b.enabled || override.bypassBudget) {
    return { status: 'ok', breaches: [], newWarnings: [], snapshot };
  }

  const warnRatio = Math.min(0.99, Math.max(0.5, b.softWarnRatio || 0.8));
  const dimensions: BudgetDimensionItem[] = [];

  if (effectiveTaskMaxTokens != null) {
    dimensions.push({
      key: 'task_tokens',
      label: '单任务 Token',
      used: taskTotals.totalTokens,
      limit: effectiveTaskMaxTokens,
      ratio: taskTotals.totalTokens / effectiveTaskMaxTokens,
      formattedUsed: formatTokensShort(taskTotals.totalTokens),
      formattedLimit: formatTokensShort(effectiveTaskMaxTokens)
    });
  }
  if (effectiveTaskMaxCostCny != null) {
    dimensions.push({
      key: 'task_cost',
      label: '单任务费用',
      used: taskTotals.costCny,
      limit: effectiveTaskMaxCostCny,
      ratio: taskTotals.costCny / effectiveTaskMaxCostCny,
      formattedUsed: formatCny(taskTotals.costCny),
      formattedLimit: formatCny(effectiveTaskMaxCostCny)
    });
  }
  if (effectiveDailyMaxCostCny != null) {
    dimensions.push({
      key: 'daily_cost',
      label: '今日全工作台费用',
      used: dailyCostCny,
      limit: effectiveDailyMaxCostCny,
      ratio: dailyCostCny / effectiveDailyMaxCostCny,
      formattedUsed: formatCny(dailyCostCny),
      formattedLimit: formatCny(effectiveDailyMaxCostCny)
    });
  }

  const breaches: BudgetDimensionItem[] = [];
  const newWarnings: BudgetDimensionItem[] = [];

  for (const dim of dimensions) {
    if (dim.used >= dim.limit) {
      breaches.push(dim);
    } else if (dim.ratio >= warnRatio && !override.warnedKeys.includes(`warn:${dim.key}`)) {
      newWarnings.push(dim);
    }
  }

  const status: BudgetEvaluationResult['status'] =
    breaches.length > 0 ? 'exceeded' : newWarnings.length > 0 ? 'warn' : 'ok';

  return { status, breaches, newWarnings, snapshot };
}

export function formatBudgetItemsSummary(items: BudgetDimensionItem[]): string {
  return items
    .map((d) => `${d.label} ${d.formattedUsed} / ${d.formattedLimit} (${Math.round(d.ratio * 100)}%)`)
    .join('；');
}

export function applyBudgetApprovalOverride(
  task: TaskRecord,
  note: string,
  settings: WorkbenchSettings,
  evaluation: BudgetEvaluationResult
): TaskBudgetOverride {
  const current = normalizeBudgetOverride(task.budgetOverride);
  if (!evaluation.breaches.length) return current;
  const option = note.trim().replace(/^采用选项[：:]\s*/, '');
  // Keep the exact previous option for cards persisted before the label changed.
  if (option === '关闭本任务预算拦截' || option === '仅放行本次，关闭本任务预算拦截') {
    return { ...current, bypassBudget: true };
  }

  const b = settings.budget;
  let extraTokens = current.extraTokens;
  let extraCostCny = current.extraCostCny;
  let extraDailyCostCny = current.extraDailyCostCny;
  const warnedKeys = new Set(current.warnedKeys);

  for (const breach of evaluation.breaches) {
    if (breach.key === 'task_tokens' && b.taskMaxTokens) {
      const step = Math.ceil(b.taskMaxTokens * 0.5);
      const deficit = Math.max(0, breach.used - (b.taskMaxTokens + extraTokens));
      extraTokens += deficit + step;
      warnedKeys.delete('warn:task_tokens');
      warnedKeys.delete('exceeded:task_tokens');
    } else if (breach.key === 'task_cost' && b.taskMaxCostCny) {
      extraCostCny = Number((extraCostCny + (breach.used - breach.limit) + b.taskMaxCostCny * 0.5).toFixed(4));
      warnedKeys.delete('warn:task_cost');
      warnedKeys.delete('exceeded:task_cost');
    } else if (breach.key === 'daily_cost' && b.dailyMaxCostCny) {
      extraDailyCostCny = Number((extraDailyCostCny + (breach.used - breach.limit) + b.dailyMaxCostCny * 0.5).toFixed(4));
      warnedKeys.delete('warn:daily_cost');
      warnedKeys.delete('exceeded:daily_cost');
    }
  }

  return {
    ...current,
    extraTokens,
    extraCostCny,
    extraDailyCostCny,
    bypassBudget: false,
    warnedKeys: Array.from(warnedKeys)
  };
}
