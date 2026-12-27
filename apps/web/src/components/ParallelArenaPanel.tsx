import {
  CheckCircle2,
  FileCode2,
  GitBranch,
  GitMerge,
  Scale,
  Terminal,
  Trash2,
  XCircle,
  Zap
} from 'lucide-react';
import { getParticipantMeta } from '../agentMeta';
import { formatDuration, formatMoney, formatTokens } from './BillingPage';
import { ParticipantAvatar } from './ParticipantAvatar';
import type {
  AgentConfig,
  AgentId,
  AgentWorkspaceRecord,
  ArtifactRecord,
  RunRecord,
  TaskRecord
} from '../types';

interface Props {
  task: TaskRecord;
  workspaces: AgentWorkspaceRecord[];
  runs: RunRecord[];
  artifacts: ArtifactRecord[];
  agents?: Record<AgentId, AgentConfig> | null;
  avatars?: Record<string, string> | null;
  enabledAgentIds: AgentId[];
  judgeAgent: AgentId;
  comparing: boolean;
  onJudgeAgentChange: (id: AgentId) => void;
  onCompare: () => void;
  onToggleAutomation: (patch: { autoVerify?: boolean; autoCompare?: boolean; judgeAgent?: AgentId | null }) => void;
  onInspectDiff: (agentId: AgentId) => void;
  onInspectLogs: (agentId: AgentId) => void;
  onMergeBranch: (agentId: AgentId) => void;
  onDiscardBranch: (agentId: AgentId) => void;
  onDiscardRemaining: () => void;
  onOpenBlackboard: () => void;
}

function summarizeVerdict(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('```'))
    .map((line) => line.replace(/^#{1,6}\s+/, '').replace(/\*\*(.*?)\*\*/g, '$1'))
    .slice(0, 4)
    .join(' · ');
}

export function ParallelArenaPanel({
  task,
  workspaces,
  runs,
  artifacts,
  agents,
  avatars,
  enabledAgentIds,
  judgeAgent,
  comparing,
  onJudgeAgentChange,
  onCompare,
  onToggleAutomation,
  onInspectDiff,
  onInspectLogs,
  onMergeBranch,
  onDiscardBranch,
  onDiscardRemaining,
  onOpenBlackboard
}: Props) {
  const activeWorkspaces = workspaces.filter((ws) => ws.status === 'active');
  const mergedWorkspaces = workspaces.filter((ws) => ws.status === 'merged');
  const latestReview = artifacts.find((a) => a.kind === 'review') ?? null;

  return (
    <div className="flex flex-1 min-h-0 flex-col bg-[var(--bg-app)]">
      {/* Top Automation & AI Judge Control Strip */}
      <div className="shrink-0 space-y-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Zap className="h-3.5 w-3.5 text-[var(--warning)]" />
            <span className="text-xs font-semibold text-[var(--text-primary)]">并行赛马自动收口</span>
            <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
              {activeWorkspaces.length}/{workspaces.length} 分支活跃
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => onToggleAutomation({ autoVerify: !task.automation?.autoVerify })}
              className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition ${
                task.automation?.autoVerify
                  ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {task.automation?.autoVerify ? '✓ 自动验收' : '自动验收'}
            </button>
            <button
              type="button"
              onClick={() => onToggleAutomation({ autoCompare: !task.automation?.autoCompare })}
              className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition ${
                task.automation?.autoCompare
                  ? 'border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {task.automation?.autoCompare ? '✓ 自动裁判' : '自动裁判'}
            </button>
          </div>
        </div>

        {activeWorkspaces.length >= 2 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5">
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-[var(--text-muted)]">裁判角色</span>
              <select
                aria-label="选择赛马对比裁判"
                value={judgeAgent}
                onChange={(e) => {
                  const next = e.target.value as AgentId;
                  onJudgeAgentChange(next);
                  onToggleAutomation({ judgeAgent: next });
                }}
                className="aw-input h-7 px-2 text-[11px]"
              >
                {enabledAgentIds.map((aid) => (
                  <option key={aid} value={aid}>
                    {getParticipantMeta(aid, agents).label}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              disabled={comparing}
              onClick={onCompare}
              className="aw-btn aw-btn-primary h-7.5 px-3 text-[11.5px]"
            >
              <Scale className="h-3.5 w-3.5" />
              {comparing ? '正在评审各分支…' : '立即发起 AI 对比评审'}
            </button>
          </div>
        )}
      </div>

      {/* Parallel Agent Branch Lanes */}
      <div className="flex-1 overflow-y-auto p-4">
        {workspaces.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-8 text-center text-xs text-[var(--text-muted)]">
            尚无独立 Worktree 分支。派发任务后，系统会自动为每位参赛 Agent 建立物理隔离分支。
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
            {workspaces.map((ws) => {
              const meta = getParticipantMeta(ws.agentId, agents);
              const agentRuns = runs.filter((r) => r.agentId === ws.agentId);
              const latestRun = agentRuns[0] ?? null;
              const isRunning = agentRuns.some((r) => r.status === 'running');
              const totalTokens = agentRuns.reduce((s, r) => s + (r.totalTokens || 0), 0);
              const totalDuration = agentRuns.reduce((s, r) => s + (r.durationMs || 0), 0);
              const totalCostCny = agentRuns.reduce((s, r) => s + (r.billingMode === 'api' ? r.costCny || 0 : 0), 0);
              const totalCostUsd = agentRuns.reduce((s, r) => s + (r.billingMode === 'api' ? 0 : r.costUsd || 0), 0);
              const verify = ws.lastVerification;

              const statusBadge =
                ws.status === 'merged'
                  ? { label: '已合并胜出', color: 'var(--success)', bg: 'var(--success-soft)', border: 'var(--success-border)' }
                  : ws.status === 'discarded'
                    ? { label: '已丢弃', color: 'var(--text-muted)', bg: 'var(--bg-hover)', border: 'var(--border-subtle)' }
                    : isRunning
                      ? { label: '运行中', color: 'var(--info)', bg: 'var(--info-soft)', border: 'var(--info-border)' }
                      : { label: '待评审', color: 'var(--text-secondary)', bg: 'var(--bg-hover)', border: 'var(--border-subtle)' };

              return (
                <div
                  key={ws.agentId}
                  className="flex flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] transition hover:border-[var(--border-strong)]"
                >
                  {/* Restrained 2px semantic lane indicator */}
                  <div className="h-0.5 w-full" style={{ background: meta.color }} />

                  <div className="flex flex-1 flex-col gap-3 p-3.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <ParticipantAvatar id={ws.agentId} agents={agents} avatars={avatars} size={32} />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-xs font-semibold text-[var(--text-primary)]">{meta.label}</span>
                            {isRunning && (
                              <span
                                className="h-1.5 w-1.5 rounded-full animate-pulse"
                                style={{ background: 'var(--info)' }}
                              />
                            )}
                          </div>
                          <div className="mt-0.5 flex items-center gap-1 truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                            <GitBranch className="h-3 w-3 shrink-0" />
                            <span className="truncate">{ws.branchName ?? '未建分支'}</span>
                          </div>
                        </div>
                      </div>

                      <span
                        className="shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold"
                        style={{
                          color: statusBadge.color,
                          background: statusBadge.bg,
                          borderColor: statusBadge.border
                        }}
                      >
                        {statusBadge.label}
                      </span>
                    </div>

                    {/* Verification + Run Telemetry */}
                    <div className="space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5 text-[11px]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[var(--text-muted)]">验收状态</span>
                        {verify ? (
                          <span
                            className="inline-flex items-center gap-1 font-medium"
                            style={{ color: verify.status === 'passed' ? 'var(--success)' : 'var(--danger)' }}
                          >
                            {verify.status === 'passed' ? (
                              <CheckCircle2 className="h-3 w-3" />
                            ) : (
                              <XCircle className="h-3 w-3" />
                            )}
                            {verify.status === 'passed'
                              ? `通过 (${(verify.durationMs / 1000).toFixed(1)}s)`
                              : verify.status === 'timeout'
                                ? '超时'
                                : `失败 (exit=${verify.exitCode ?? 'null'})`}
                          </span>
                        ) : (
                          <span className="text-[var(--text-muted)]">尚未验收</span>
                        )}
                      </div>

                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[var(--text-muted)]">运行统计</span>
                        <span className="font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums">
                          {agentRuns.length} 次
                          {totalTokens > 0 ? ` · ${formatTokens(totalTokens)} tok` : ''}
                          {totalDuration > 0 ? ` · ${formatDuration(totalDuration)}` : ''}
                          {totalCostCny > 0 ? ` · ${formatMoney(totalCostCny, 'CNY')}` : ''}
                          {totalCostUsd > 0 ? ` · ${formatMoney(totalCostUsd, 'USD')}` : ''}
                        </span>
                      </div>

                      {latestRun?.modelUsed && (
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[var(--text-muted)]">模型</span>
                          <span className="truncate font-mono text-[10.5px] text-[var(--text-secondary)]">
                            {latestRun.modelUsed}
                          </span>
                        </div>
                      )}
                    </div>

                    {/* Lane Actions */}
                    <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-1">
                      <button
                        type="button"
                        onClick={() => onInspectDiff(ws.agentId)}
                        className="aw-btn h-7 flex-1 px-2 text-[11px]"
                      >
                        <FileCode2 className="h-3 w-3" />
                        Diff &amp; 批注
                      </button>
                      <button
                        type="button"
                        onClick={() => onInspectLogs(ws.agentId)}
                        className="aw-btn h-7 px-2.5 text-[11px]"
                      >
                        <Terminal className="h-3 w-3" />
                        日志
                      </button>
                      {ws.status === 'active' && ws.branchName && (
                        <>
                          <button
                            type="button"
                            onClick={() => onMergeBranch(ws.agentId)}
                            className="aw-btn aw-btn-primary h-7 px-2.5 text-[11px]"
                          >
                            <GitMerge className="h-3 w-3" />
                            合并
                          </button>
                          <button
                            type="button"
                            onClick={() => onDiscardBranch(ws.agentId)}
                            title={`丢弃 ${meta.label} 分支`}
                            aria-label={`丢弃 ${meta.label} 分支`}
                            className="aw-btn aw-btn-danger h-7 w-7 p-0"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Bottom AI Judge Verdict & Remaining Branch Cleanup Bar */}
      {(latestReview || (mergedWorkspaces.length > 0 && activeWorkspaces.length > 0)) && (
        <div className="shrink-0 space-y-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3">
          {latestReview && (
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[11px]">
                  <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-strong)] bg-[var(--bg-app)] px-2 py-0.5 font-medium text-[var(--text-primary)]">
                    <Scale className="h-3 w-3" />
                    最新评审结论
                  </span>
                  <span className="truncate font-semibold text-[var(--text-primary)]">{latestReview.title}</span>
                </div>
                <p className="mt-1 line-clamp-2 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                  {summarizeVerdict(latestReview.content)}
                </p>
              </div>
              <button
                type="button"
                onClick={onOpenBlackboard}
                className="aw-btn h-7 shrink-0 px-2.5 text-[11px]"
              >
                查看全文 →
              </button>
            </div>
          )}

          {mergedWorkspaces.length > 0 && activeWorkspaces.length > 0 && (
            <div className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2">
              <span className="text-[11px] text-[var(--text-secondary)]">
                已有分支合并胜出，仍余 {activeWorkspaces.length} 个未合并候选分支。
              </span>
              <button
                type="button"
                onClick={onDiscardRemaining}
                className="aw-btn aw-btn-warning h-7 px-2.5 text-[11px]"
              >
                一键清理其余分支 ({activeWorkspaces.length})
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
