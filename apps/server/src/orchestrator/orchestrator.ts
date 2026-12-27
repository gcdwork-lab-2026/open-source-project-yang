import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkbenchDB } from '../db/database.js';
import type { WorkbenchEventBus } from '../events/eventBus.js';
import type { GitWorktreeManager, WorktreeBootstrapOptions, WorktreeBootstrapSummary } from '../git/worktreeManager.js';
import { AgentRunnerManager, buildAgentPrompt } from '../adapters/agentAdapters.js';
import { AGY_DEFAULT_MODEL, CLAUDE_DEFAULT_MODEL, inferAdapterKind, readCodexDefaultModel, splitModelArgs } from '../adapters/agentModels.js';
import { createEmptyUsage, estimateRunCost, subtractCumulativeUsage } from '../billing/pricing.js';
import {
  applyBudgetApprovalOverride,
  evaluateTaskBudget,
  formatBudgetItemsSummary,
  normalizeBudgetOverride,
  type BudgetEvaluationResult
} from '../billing/budgetGuard.js';
import { runVerificationCommand } from '../verify/verifyRunner.js';
import type {
  AgentId,
  AgentWorkspaceRecord,
  ArtifactRecord,
  MessageRecord,
  ParticipantId,
  RunBusGrant,
  RunRecord,
  TurnSubmission,
  TaskRecord,
  TaskStatus,
  UsageMetrics,
  VerificationResult
} from '../types.js';

interface DispatchOptions {
  ephemeralSession?: boolean;
  autoReadyKey?: string;
  wakeupMessage?: MessageRecord;
  deliveredIds?: string[];
}

export class WorkbenchOrchestrator {
  private pendingWakeups = new Map<string, string[]>(); // key = `${taskId}:${agentId}` -> messageIds
  private startingOrRunning = new Map<string, Set<AgentId>>();
  private workspaceOperations = new Set<string>();
  private runningAutoPipelines = new Set<string>();
  private preparingWorkspaces = new Map<string, Promise<TaskRecord>>();
  private busGrants = new Map<string, RunBusGrant>();
  private delivering = new Set<string>();
  private acceptingRuns = true;

  constructor(
    private db: WorkbenchDB,
    private bus: WorkbenchEventBus,
    private git: GitWorktreeManager,
    public runners: AgentRunnerManager,
    private busCliPath: string
  ) {}

  private getMcpUrl(): string {
    const settings = this.db.getSettings();
    return `http://127.0.0.1:${settings.port}/mcp`;
  }

  getBusGrant(token: string) {
    return this.busGrants.get(token);
  }

  getActiveRunCount(): number {
    const activeAgents = [...this.startingOrRunning.values()].reduce((count, agents) => count + agents.size, 0);
    return activeAgents + this.runningAutoPipelines.size;
  }

  stopDispatching(): void {
    this.acceptingRuns = false;
    this.pendingWakeups.clear();
  }

  async withIdleTask<T>(taskId: string, action: (task: TaskRecord) => Promise<T>): Promise<T> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (this.workspaceOperations.has(taskId) || this.startingOrRunning.get(taskId)?.size) {
      throw new Error('当前任务正在运行或处理工作树，请等待操作结束。');
    }
    this.workspaceOperations.add(taskId);
    try {
      const result = await action(task);
      for (const agent of Object.keys(this.db.getSettings().agents)) this.pendingWakeups.delete(`${taskId}:${agent}`);
      return result;
    } finally {
      this.workspaceOperations.delete(taskId);
    }
  }

  private checkDispatch(task: TaskRecord, agentId: AgentId, trigger: RunRecord['trigger'], wakeupMessage?: MessageRecord): void {
    if (!this.acceptingRuns) throw new Error('gcdwork 正在关闭。');
    if (this.workspaceOperations.has(task.id)) throw new Error('当前任务正在处理工作树。');
    const settings = this.db.getSettings();
    if (!settings.agents[agentId]?.enabled) throw new Error(`${agentId} 已停用。`);
    if (task.status === 'waiting_approval' || task.status === 'halted' ||
        (task.status === 'done' && trigger !== 'manual') ||
        (trigger === 'wakeup' && !this.canWake(task, wakeupMessage?.fromAgent === 'human'))) {
      throw new Error(`任务状态为 ${task.status}，当前不能派发。`);
    }
    this.enforceBudgetBeforeDispatch(task, agentId);
  }

  private pauseTaskForBudget(taskId: string, evaluation: BudgetEvaluationResult, requestedBy: AgentId | 'system'): void {
    const latest = this.db.getTask(taskId);
    if (!latest) return;
    const summary = formatBudgetItemsSummary(evaluation.breaches);
    const reason = `触发预算护栏上限：${summary}。请确认是否追加 50% 额度或关闭本任务预算拦截。`;
    if (latest.status !== 'waiting_approval' && latest.status !== 'halted' && latest.status !== 'done') {
      const updated = this.db.updateTask(taskId, {
        status: 'waiting_approval',
        pendingApprovalReason: reason,
        pendingApproval: {
          category: 'budget',
          title: '触发预算消耗护栏',
          reason,
          requestedBy,
          options: ['追加 50% 额度并继续', '关闭本任务预算拦截'],
          createdAt: new Date().toISOString()
        }
      })!;
      this.bus.publish({ type: 'task:updated', task: updated });
      const msg = this.db.createMessage({
        taskId,
        fromAgent: 'system',
        toAgent: 'human',
        kind: 'approval_request',
        content: reason
      });
      this.bus.publish({ type: 'message:created', message: msg });
    }
    this.bus.publish({
      type: 'budget:alert',
      taskId,
      level: 'exceeded',
      message: reason,
      snapshot: evaluation.snapshot
    });
  }

  private enforceBudgetBeforeDispatch(task: TaskRecord, agentId: AgentId): void {
    const settings = this.db.getSettings();
    if (!settings.budget?.enabled) return;
    const evaluation = evaluateTaskBudget(this.db, task.id, settings);
    if (evaluation.status === 'exceeded' && settings.budget.actionOnExceed === 'pause_approval') {
      this.pauseTaskForBudget(task.id, evaluation, agentId);
      throw new Error(`触发预算护栏上限（${formatBudgetItemsSummary(evaluation.breaches)}），任务已挂起等待审批。`);
    }
  }

  private handlePostRunBudget(taskId: string, agentId: AgentId): void {
    const settings = this.db.getSettings();
    if (!settings.budget?.enabled) return;
    const latest = this.db.getTask(taskId);
    if (!latest) return;

    const evaluation = evaluateTaskBudget(this.db, taskId, settings);
    if (evaluation.status === 'exceeded') {
      if (settings.budget.actionOnExceed === 'pause_approval') {
        this.pauseTaskForBudget(taskId, evaluation, agentId);
      } else {
        const override = normalizeBudgetOverride(latest.budgetOverride);
        const freshBreaches = evaluation.breaches.filter((b) => !override.warnedKeys.includes(`exceeded:${b.key}`));
        if (freshBreaches.length > 0) {
          const nextOverride = {
            ...override,
            warnedKeys: Array.from(new Set([...override.warnedKeys, ...freshBreaches.map((b) => `exceeded:${b.key}`)]))
          };
          const updated = this.db.updateTask(taskId, { budgetOverride: nextOverride })!;
          this.bus.publish({ type: 'task:updated', task: updated });
          const text = `[预算超额提醒] ${formatBudgetItemsSummary(freshBreaches)}（当前策略为仅预警不拦截）。`;
          const msg = this.db.createMessage({
            taskId,
            fromAgent: 'system',
            toAgent: 'human',
            kind: 'system',
            content: text
          });
          this.bus.publish({ type: 'message:created', message: msg });
          this.bus.publish({
            type: 'budget:alert',
            taskId,
            level: 'exceeded',
            message: text,
            snapshot: evaluation.snapshot
          });
        }
      }
      return;
    }

    if (evaluation.status === 'warn' && evaluation.newWarnings.length > 0) {
      const override = normalizeBudgetOverride(latest.budgetOverride);
      const nextOverride = {
        ...override,
        warnedKeys: Array.from(new Set([...override.warnedKeys, ...evaluation.newWarnings.map((w) => `warn:${w.key}`)]))
      };
      const updated = this.db.updateTask(taskId, { budgetOverride: nextOverride })!;
      this.bus.publish({ type: 'task:updated', task: updated });
      const text = `[预算预警] 消耗已达设定阈值：${formatBudgetItemsSummary(evaluation.newWarnings)}。`;
      const msg = this.db.createMessage({
        taskId,
        fromAgent: 'system',
        toAgent: 'human',
        kind: 'system',
        content: text
      });
      this.bus.publish({ type: 'message:created', message: msg });
      this.bus.publish({
        type: 'budget:alert',
        taskId,
        level: 'warn',
        message: text,
        snapshot: evaluation.snapshot
      });
    }
  }

  private releaseAgent(taskId: string, agentId: AgentId): void {
    const agents = this.startingOrRunning.get(taskId);
    agents?.delete(agentId);
    if (!agents?.size) this.startingOrRunning.delete(taskId);
  }

  private getProjectForTask(task: TaskRecord) {
    return (
      (task.projectId ? this.db.getProject(task.projectId) : null) ??
      this.db.findProjectByRepoPath(task.repoPath)
    );
  }

  private getWorktreeBootstrapOptions(task: TaskRecord): WorktreeBootstrapOptions | undefined {
    const project = this.getProjectForTask(task);
    if (!project) return undefined;
    if (!project.worktreeInclude && !project.sharedDirs && !project.worktreeSetupCmd) return undefined;
    return {
      worktreeInclude: project.worktreeInclude,
      sharedDirs: project.sharedDirs,
      worktreeSetupCmd: project.worktreeSetupCmd
    };
  }

  private formatBootstrapSummary(bootstrap?: WorktreeBootstrapSummary, prefix = ''): string | null {
    if (!bootstrap) return null;
    const parts: string[] = [];
    if (bootstrap.copiedFiles.length > 0) {
      parts.push(`复制忽略文件 ${bootstrap.copiedFiles.length} 项（${bootstrap.copiedFiles.slice(0, 4).join('、')}${bootstrap.copiedFiles.length > 4 ? '…' : ''}）`);
    }
    if (bootstrap.linkedDirs.length > 0) {
      parts.push(`联接共享目录（${bootstrap.linkedDirs.join('、')}）`);
    }
    if (bootstrap.setupExecuted) {
      parts.push('已执行 Setup Hook');
    }
    if (parts.length === 0) return null;
    return `${prefix}Worktree 环境初始化完成：${parts.join('；')}。`;
  }

  async ensureAgentWorkspace(task: TaskRecord, agentId: AgentId): Promise<TaskRecord> {
    if (task.isolationMode !== 'per_agent') {
      return this.ensureTaskWorkspace(task);
    }
    if (!fs.statSync(task.repoPath, { throwIfNoEntry: false })?.isDirectory()) {
      return this.blockWorkspace(task, '项目目录不可用，请恢复原目录后重新派发。');
    }
    const latest = this.db.getTask(task.id)!;
    const existing = latest.agentWorkspaces[agentId];
    if (existing && existing.status === 'active') {
      if (!fs.statSync(existing.worktreePath, { throwIfNoEntry: false })?.isDirectory() ||
          (existing.branchName && !await this.git.isTaskWorktree(latest.repoPath, existing.worktreePath, existing.branchName)) ||
          (!existing.branchName && path.relative(existing.worktreePath, latest.repoPath))) {
        return this.blockWorkspace(latest, `${agentId} 的独立工作树不可用，请恢复原工作树和分支后重新派发。`);
      }
      if (existing.branchName) return latest;
      if (!await this.git.hasCommits(latest.repoPath)) {
        return this.blockWorkspace(latest, '独立工作树模式需要已有提交的 Git 仓库，无法在原目录提供分支隔离。');
      }
    }

    const wt = await this.git.ensureWorktree(latest.repoPath, latest.id, agentId, this.getWorktreeBootstrapOptions(latest));
    if (!wt.branchName) {
      return this.blockWorkspace(latest, '独立工作树模式需要已有提交的 Git 仓库，无法在原目录提供分支隔离。');
    }
    const refreshed = this.db.getTask(latest.id)!;
    const record: AgentWorkspaceRecord = {
      agentId,
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      baseBranch: wt.baseBranch,
      status: 'active',
      lastVerification: refreshed.agentWorkspaces[agentId]?.lastVerification ?? null
    };
    const nextWorkspaces: Partial<Record<AgentId, AgentWorkspaceRecord>> = {
      ...refreshed.agentWorkspaces,
      [agentId]: record
    };
    const updated = this.db.updateTask(latest.id, {
      baseBranch: refreshed.baseBranch ?? wt.baseBranch,
      agentWorkspaces: nextWorkspaces
    })!;
    this.bus.publish({ type: 'task:updated', task: updated });
    const summaryText = this.formatBootstrapSummary(wt.bootstrap, `[${agentId}] `);
    if (summaryText) {
      const msg = this.db.createMessage({
        taskId: latest.id,
        fromAgent: 'system',
        toAgent: 'human',
        kind: 'system',
        content: summaryText
      });
      this.bus.publish({ type: 'message:created', message: msg });
    }
    if (wt.warning) {
      const msg = this.db.createMessage({
        taskId: latest.id,
        fromAgent: 'system',
        toAgent: 'human',
        kind: 'system',
        content: `[${agentId}] ${wt.warning}`
      });
      this.bus.publish({ type: 'message:created', message: msg });
    }
    return updated;
  }

  async ensureTaskWorkspace(task: TaskRecord): Promise<TaskRecord> {
    if (!fs.statSync(task.repoPath, { throwIfNoEntry: false })?.isDirectory()) {
      return this.blockWorkspace(task, '项目目录不可用，请恢复原目录后重新派发。');
    }
    if (task.worktreePath) {
      if (!fs.statSync(task.worktreePath, { throwIfNoEntry: false })?.isDirectory() ||
          (task.branchName && !await this.git.isTaskWorktree(task.repoPath, task.worktreePath, task.branchName)) ||
          (!task.branchName && path.relative(task.worktreePath, task.repoPath))) {
        return this.blockWorkspace(task, '任务工作树不可用，请恢复原工作树和分支后重新派发。');
      }
      if (task.branchName || !await this.git.hasCommits(task.repoPath)) return this.db.getTask(task.id)!;
    }

    const wt = await this.git.ensureWorktree(task.repoPath, task.id, undefined, this.getWorktreeBootstrapOptions(task));
    const updated = this.db.updateTask(task.id, {
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      baseBranch: wt.baseBranch
    })!;
    this.bus.publish({ type: 'task:updated', task: updated });
    const summaryText = this.formatBootstrapSummary(wt.bootstrap);
    if (summaryText) {
      const msg = this.db.createMessage({
        taskId: task.id,
        fromAgent: 'system',
        toAgent: 'human',
        kind: 'system',
        content: summaryText
      });
      this.bus.publish({ type: 'message:created', message: msg });
    }
    if (wt.warning) {
      const msg = this.db.createMessage({
        taskId: task.id,
        fromAgent: 'system',
        toAgent: 'human',
        kind: 'system',
        content: wt.warning
      });
      this.bus.publish({ type: 'message:created', message: msg });
    }
    return updated;
  }

  private blockWorkspace(task: TaskRecord, reason: string): never {
    const current = this.db.getTask(task.id)!;
    if (current.status !== 'waiting_approval' && current.status !== 'halted' && current.status !== 'done') {
      const updated = this.db.updateTask(task.id, { status: 'blocked', pendingApprovalReason: reason })!;
      this.bus.publish({ type: 'task:updated', task: updated });
    }
    throw new Error(reason);
  }

  async startWorkflow(taskId: string): Promise<RunRecord> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);

    const teammates = task.assignedAgents.filter((a) => a !== task.leadAgent);

    // In per_agent isolation mode with multiple agents, fan out immediately so each agent
    // builds in its own isolated Git worktree branch concurrently (parallel split or racing).
    if (task.isolationMode === 'per_agent' && task.assignedAgents.length > 1) {
      const settings = this.db.getSettings();
      const targets = task.assignedAgents.filter((aid) => settings.agents[aid]?.enabled);
      if (targets.length === 0) {
        throw new Error('所选参与 Agent 均已停用，无法启动并行任务。');
      }
      const runs = await Promise.all(
        targets.map((aid) => {
          const perAgentInstruction = [
            `当前任务启用了【按 Agent 独立工作树】模式，你运行在专属分支 \`gcdwork/${task.id}/${aid}\` 的独立目录中，与队友物理隔离、互不冲突。`,
            '请独立完成实现与验证，不要等待队友。完成后向 human 汇报实现要点与验证结果。',
            `如果本任务属于多人分工，可把接口契约写入共享黑板（\`post_artifact\`）供队友参考。`
          ].join('\n');
          return this.dispatchAgent(task.id, aid, perAgentInstruction, 'pipeline');
        })
      );
      return runs[0];
    }

    let instruction = task.description;
    if (task.workflowMode === 'plan_code_review' && teammates.length > 0) {
      const coder = teammates[0];
      const reviewer = teammates[1] ?? task.leadAgent;
      instruction = [
        `你担任本任务的【架构与规划负责人】（Plan → Code → Review 流水线）。`,
        `发布 spec 产物（技术方案及改动文件清单），将产物和实现指令交给 ${coder}。`,
        `请提醒 ${coder} 实现并测试后交给 ${reviewer} 审查。最终审查通过后才可标记 ready_for_merge。本轮交接后即结束。`
      ].join('\n');
    } else if (task.workflowMode === 'parallel_split' && teammates.length > 0) {
      instruction = [
        `你担任本任务的【并行拆分协调人】（Parallel Split 模式）。`,
        `1. 先制定接口契约并用 \`post_artifact(kind="contract")\` 发布到共享黑板。`,
        `2. 将不重叠的文件/模块分别通过 \`send_message\` 派发给队友：${teammates.join('、')}，并说明各自负责的文件路径（提醒他们调用 \`reserve_paths\` 锁文件）。`,
        `3. 你自己也可以认领其中一部分开始实现。`
      ].join('\n');
    }

    return this.dispatchAgent(task.id, task.leadAgent, instruction, 'pipeline');
  }

  private resolveWorkspaceTarget(task: TaskRecord, agentId?: AgentId) {
    if (task.isolationMode !== 'per_agent') {
      return {
        agentId: undefined as AgentId | undefined,
        worktreePath: task.worktreePath,
        branchName: task.branchName,
        baseBranch: task.baseBranch,
        ws: null as AgentWorkspaceRecord | null
      };
    }
    const preferred =
      agentId ??
      task.assignedAgents.find((a) => task.agentWorkspaces[a]?.status === 'active') ??
      Object.keys(task.agentWorkspaces).find((a) => task.agentWorkspaces[a]?.status === 'active') ??
      task.assignedAgents[0] ??
      task.leadAgent;
    const ws = task.agentWorkspaces[preferred] ?? null;
    return {
      agentId: preferred,
      worktreePath: ws?.worktreePath ?? null,
      branchName: ws?.branchName ?? null,
      baseBranch: ws?.baseBranch ?? task.baseBranch,
      ws
    };
  }

  async runVerification(
    taskId: string,
    options?: { command?: string; timeoutSec?: number; agentId?: AgentId; skipIdleLock?: boolean }
  ): Promise<{ ok: boolean; verification: VerificationResult; artifact: ArtifactRecord; task: TaskRecord }> {
    const initial = this.db.getTask(taskId);
    if (!initial) throw new Error(`Task not found: ${taskId}`);
    const project = this.getProjectForTask(initial);
    const command =
      options?.command?.trim() ||
      project?.verifyCommand?.trim() ||
      initial.lastVerification?.command?.trim() ||
      '';
    if (!command) {
      throw new Error('请先输入验收命令，或在「管理项目」中配置默认验收命令。');
    }

    const execute = async (current: TaskRecord) => {
      const target = this.resolveWorkspaceTarget(current, options?.agentId);
      let workingDir = current.repoPath;
      if (current.isolationMode === 'per_agent') {
        if (!target.ws || target.ws.status !== 'active') {
          throw new Error('所选 Agent 当前没有活跃的独立工作树，无法执行验收。');
        }
        if (!target.branchName || !(await this.git.isTaskWorktree(current.repoPath, target.ws.worktreePath, target.branchName))) {
          throw new Error(`${target.agentId} 工作树不可用，无法执行验收命令。`);
        }
        workingDir = target.ws.worktreePath;
      } else if (current.branchName) {
        if (!current.worktreePath || !(await this.git.isTaskWorktree(current.repoPath, current.worktreePath, current.branchName))) {
          throw new Error('任务工作树不可用，无法执行验收命令。');
        }
        workingDir = current.worktreePath;
      } else if ((!current.worktreePath && await this.git.hasCommits(current.repoPath)) ||
                 (current.worktreePath && path.relative(current.repoPath, current.worktreePath))) {
        throw new Error('任务没有可用的工作树，无法在主工作区代为验收。');
      } else if (!fs.existsSync(current.repoPath)) {
        throw new Error('项目目录不可用，无法执行验收命令。');
      }

      const result = await runVerificationCommand({
        command,
        workingDir,
        timeoutSec: options?.timeoutSec
      });
      const label =
        result.status === 'passed' ? '通过' : result.status === 'timeout' ? '超时' : '失败';
      const sec = (result.durationMs / 1000).toFixed(1);
      const scopeTag = target.agentId ? `[${target.agentId}] ` : '';
      const reportBody = [
        target.agentId ? `分支归属: **${target.agentId}** (\`${target.branchName ?? '直接目录'}\`)` : '',
        `命令: \`${result.command}\``,
        `目录: \`${result.workingDir}\``,
        `结果: **${label}** (exit=${result.exitCode ?? 'null'}, 耗时 ${sec}s)`,
        `时间: ${result.ranAt}`,
        ``,
        `--- 输出日志 ---`,
        result.output || '(无输出)'
      ]
        .filter(Boolean)
        .join('\n');

      const artifact = this.db.createArtifact({
        taskId,
        author: 'system',
        title: `验收门禁 · ${scopeTag}${label} · ${command.slice(0, 55)}`,
        kind: 'test_report',
        content: reportBody,
        filePaths: []
      });
      this.bus.publish({ type: 'artifact:created', artifact });

      const verification: VerificationResult = { ...result, artifactId: artifact.id };
      const fresh = this.db.getTask(taskId) ?? current;
      const patch: Parameters<WorkbenchDB['updateTask']>[1] = { lastVerification: verification };
      if (fresh.isolationMode === 'per_agent' && target.agentId && fresh.agentWorkspaces[target.agentId]) {
        patch.agentWorkspaces = {
          ...fresh.agentWorkspaces,
          [target.agentId]: { ...fresh.agentWorkspaces[target.agentId]!, lastVerification: verification }
        };
      }
      const updated = this.db.updateTask(taskId, patch)!;
      this.bus.publish({ type: 'task:updated', task: updated });

      const msg = this.db.createMessage({
        taskId,
        fromAgent: 'system',
        toAgent: 'human',
        kind: 'system',
        artifactId: artifact.id,
        content: `[验收门禁 · ${scopeTag}${label}] \`${command}\` (exit=${verification.exitCode ?? 'null'}，耗时 ${sec}s)`
      });
      this.bus.publish({ type: 'message:created', message: msg });

      return {
        ok: verification.status === 'passed',
        verification,
        artifact,
        task: updated
      };
    };

    if (options?.skipIdleLock) {
      return execute(initial);
    }
    return this.withIdleTask(taskId, execute);
  }

  private branchReadyDeferral(task: TaskRecord, actor: ParticipantId): string | null {
    if (task.isolationMode !== 'per_agent' || actor === 'human') return null;
    if ([...(this.startingOrRunning.get(task.id) ?? [])].some((aid) => aid !== actor)) return '其余并行 Agent 仍在执行中';
    return task.automation.autoVerify || task.automation.autoCompare ? '等待自动验收/对比评审流水线收口' : null;
  }

  updateTaskStatusFromBus(
    taskId: string,
    actor: ParticipantId,
    status: TaskStatus,
    note?: string
  ): { ok: boolean; status: TaskStatus; deferred?: boolean; error?: string } {
    const current = this.db.getTask(taskId);
    if (!current) return { ok: false, status: 'blocked', error: `Task not found: ${taskId}` };
    if (current.status === 'waiting_approval' || current.status === 'halted' || current.status === 'done') {
      return { ok: false, status: current.status, error: '当前任务状态不能通过 Agent 总线修改。' };
    }

    if (status === 'ready_for_merge') {
      const reason = this.branchReadyDeferral(current, actor);
      if (reason) {
        const msg = this.db.createMessage({
          taskId,
          fromAgent: actor,
          toAgent: 'human',
          kind: 'system',
          content: `[分支已就绪 · ${actor}] ${note || '已完成独立分支实现'}（${reason}，暂不提前变更整条任务状态）`
        });
        this.bus.publish({ type: 'message:created', message: msg });
        return { ok: true, status: current.status, deferred: true };
      }
    }

    const updated = this.db.updateTask(taskId, { status });
    if (!updated) return { ok: false, status: current.status, error: `Task not found: ${taskId}` };
    this.bus.publish({ type: 'task:updated', task: updated });
    if (note) {
      const msg = this.db.createMessage({
        taskId,
        fromAgent: actor,
        toAgent: 'human',
        kind: 'system',
        content: `[状态更新 → ${status}] ${note}`
      });
      this.bus.publish({ type: 'message:created', message: msg });
    }
    return { ok: true, status: updated.status };
  }

  private evaluateAutoPipelineEligibility(task: TaskRecord): {
    activeWorkspaces: AgentWorkspaceRecord[];
    pipelineKey: string;
    allCompleted: boolean;
  } | null {
    if (task.isolationMode !== 'per_agent') return null;
    const auto = task.automation;
    if (!auto.autoVerify && !auto.autoCompare) return null;
    if (
      task.status === 'waiting_approval' ||
      task.status === 'halted' ||
      task.status === 'done' ||
      task.status === 'blocked'
    ) {
      return null;
    }

    const activeWorkspaces = Array.from(new Set([...task.assignedAgents, ...Object.keys(task.agentWorkspaces)]))
      .map((aid) => task.agentWorkspaces[aid])
      .filter((ws): ws is AgentWorkspaceRecord => Boolean(ws && ws.status === 'active' && ws.branchName));
    if (activeWorkspaces.length === 0) return null;

    const runs = this.db.listRuns(task.id);
    const latestRunPairs: string[] = [];
    let completedCount = 0;
    for (const ws of activeWorkspaces) {
      const latestRun = runs.find((r) => r.agentId === ws.agentId && r.status !== 'running');
      if (!latestRun) return null;
      if (latestRun.status === 'completed') completedCount++;
      latestRunPairs.push(`${ws.agentId}:${latestRun.id}`);
    }
    if (!completedCount) return null;

    const pipelineKey = latestRunPairs.join('|');
    if (pipelineKey === auto.lastPipelineKey) return null;

    return {
      activeWorkspaces,
      pipelineKey,
      allCompleted: completedCount === activeWorkspaces.length
    };
  }

  private maybeTriggerAutoPipeline(taskId: string, ephemeralSession: boolean): void {
    // Never trigger automation from an ephemeral judge run or while shutting down
    if (ephemeralSession || !this.acceptingRuns) return;
    // Wait until all concurrent candidate agents on this task have finished
    if (this.startingOrRunning.get(taskId)?.size) return;
    if (this.runningAutoPipelines.has(taskId)) return;

    const task = this.db.getTask(taskId);
    if (!task) return;
    const eligible = this.evaluateAutoPipelineEligibility(task);
    if (!eligible) return;

    // Persist re-entry fingerprint synchronously before kicking off async work
    const stamped = this.db.updateTask(taskId, {
      automation: { ...task.automation, lastPipelineKey: eligible.pipelineKey }
    });
    if (!stamped) return;
    this.bus.publish({ type: 'task:updated', task: stamped });

    this.runningAutoPipelines.add(taskId);
    void this.runAutoPipelineAsync(
      taskId,
      eligible.activeWorkspaces.map((ws) => ws.agentId),
      eligible.allCompleted
    )
      .catch((err: unknown) => {
        if (!this.db.getTask(taskId)) return;
        const msg = this.db.createMessage({
          taskId,
          fromAgent: 'system',
          toAgent: 'human',
          kind: 'system',
          content: `[自动流水线异常] ${err instanceof Error ? err.message : String(err)}`
        });
        this.bus.publish({ type: 'message:created', message: msg });
      })
      .finally(() => {
        this.runningAutoPipelines.delete(taskId);
      });
  }

  private async runAutoPipelineAsync(taskId: string, candidateAgents: AgentId[], allCompleted: boolean): Promise<void> {
    const initial = this.db.getTask(taskId);
    if (!initial) return;
    const auto = initial.automation;

    const startMsg = this.db.createMessage({
      taskId,
      fromAgent: 'system',
      toAgent: 'human',
      kind: 'system',
      content: `[自动流水线启动] 全部候选分支（${candidateAgents.join('、')}）已结束本轮执行，开始串行收口${auto.autoVerify ? ' · 自动验收' : ''}${auto.autoCompare ? ' · 自动对比评审' : ''}。`
    });
    this.bus.publish({ type: 'message:created', message: startMsg });

    // Only this round's successful checks can advance the task, even if a judge later succeeds.
    const verified = new Set<AgentId>();
    if (auto.autoVerify) {
      const project = this.getProjectForTask(initial);
      const verifyCmd = project?.verifyCommand?.trim() || initial.lastVerification?.command?.trim() || '';
      if (!verifyCmd) {
        const warnMsg = this.db.createMessage({
          taskId,
          fromAgent: 'system',
          toAgent: 'human',
          kind: 'system',
          content: '[自动流水线] 已开启自动验收，但项目未配置默认验收命令，已跳过自动验收阶段。'
        });
        this.bus.publish({ type: 'message:created', message: warnMsg });
      } else {
        await this.withIdleTask(taskId, async () => {
          for (const aid of candidateAgents) {
            const latest = this.db.getTask(taskId);
            if (!latest || latest.status === 'waiting_approval' || latest.status === 'halted' || latest.status === 'done') {
              return;
            }
            if (latest.agentWorkspaces[aid]?.status !== 'active') continue;
            try {
              const result = await this.runVerification(taskId, { command: verifyCmd, agentId: aid, skipIdleLock: true });
              if (result.ok) verified.add(aid);
            } catch (err) {
              const errMsg = this.db.createMessage({
                taskId,
                fromAgent: 'system',
                toAgent: 'human',
                kind: 'system',
                content: `[自动验收 · ${aid}] 执行出错：${err instanceof Error ? err.message : String(err)}`
              });
              this.bus.publish({ type: 'message:created', message: errMsg });
            }
          }
        });
      }
    }

    // Re-check task state after verification (lock is now released so compareBranches can dispatch judge)
    const afterVerify = this.db.getTask(taskId);
    if (!afterVerify) return;
    if (
      afterVerify.status === 'waiting_approval' ||
      afterVerify.status === 'halted' ||
      afterVerify.status === 'done' ||
      afterVerify.status === 'blocked'
    ) {
      return;
    }

    const activeCount = Object.values(afterVerify.agentWorkspaces).filter(
      (ws) => ws && ws.status === 'active' && ws.branchName
    ).length;

    const canAdvance = allCompleted && (!auto.autoVerify || verified.size === candidateAgents.length);
    // Keep comparisons useful for diagnosing unsuccessful candidates.
    if (afterVerify.automation.autoCompare && activeCount >= 2) {
      await this.compareBranches(taskId, afterVerify.automation.judgeAgent ?? undefined,
        canAdvance ? auto.lastPipelineKey ?? undefined : undefined);
      return;
    }

    // No judge run dispatched -> mark ready_for_merge to notify the user
    if (canAdvance && afterVerify.status === 'in_progress') {
      const ready = this.db.updateTask(taskId, { status: 'ready_for_merge' })!;
      this.bus.publish({ type: 'task:updated', task: ready });
    }
  }

  async compareBranches(
    taskId: string,
    judgeAgentId?: AgentId,
    autoReadyKey?: string
  ): Promise<{ run: RunRecord; judgeAgent: AgentId; candidates: AgentId[] }> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.isolationMode !== 'per_agent') {
      throw new Error('仅「按 Agent 独立工作树」任务支持多分支 AI 对比评审。');
    }
    const settings = this.db.getSettings();
    const allAgentIds = Object.keys(settings.agents);
    const wsOrder = Array.from(new Set([...task.assignedAgents, ...allAgentIds, ...Object.keys(task.agentWorkspaces)]));
    const activeWorkspaces = wsOrder
      .map((aid) => task.agentWorkspaces[aid])
      .filter((ws): ws is AgentWorkspaceRecord => Boolean(ws && ws.status === 'active' && ws.branchName));

    if (activeWorkspaces.length < 2) {
      throw new Error('至少需要 2 个活跃的 Agent 独立分支才能发起对比评审。');
    }

    const candidates = activeWorkspaces.map((ws) => ws.agentId);
    const judgeOrder = Array.from(new Set(['antigravity', 'codex', 'claude', 'deepseek', ...allAgentIds]));
    const chosenJudge: AgentId | undefined =
      judgeAgentId ??
      judgeOrder.find((aid) => !candidates.includes(aid) && settings.agents[aid]?.enabled) ??
      judgeOrder.find((aid) => settings.agents[aid]?.enabled);

    if (!chosenJudge || !settings.agents[chosenJudge]?.enabled) {
      throw new Error('没有可用的裁判 Agent，请检查 Agent 启用状态。');
    }

    const sections: string[] = [];
    for (const ws of activeWorkspaces) {
      let diffSummary = '';
      try {
        const diff = await this.git.getDiff(task.repoPath, ws.worktreePath, ws.branchName, ws.baseBranch);
        const files = diff.statusLines.length > 0 ? diff.statusLines.join('\n') : '(无未提交或分支变更)';
        const cappedDiff =
          diff.diffText.length > 12_000
            ? `${diff.diffText.slice(0, 12_000)}\n... [Diff 过长已截断，共 ${diff.diffText.length} 字符] ...`
            : diff.diffText || '(无文本 Diff，可能仅含新文件或无改动)';
        const verifyLine = ws.lastVerification
          ? `${ws.lastVerification.status} (exit=${ws.lastVerification.exitCode ?? 'null'}, ${(ws.lastVerification.durationMs / 1000).toFixed(1)}s)`
          : '尚未执行一键验收';
        diffSummary = [
          `### 候选分支：${ws.agentId} (\`${ws.branchName}\` ← \`${ws.baseBranch}\`)`,
          `- 合并预检：${diff.mergeCheck ? `${diff.mergeCheck.clean ? '✅ 可干净合并' : '❌ 存在冲突'} — ${diff.mergeCheck.message}` : '未知'}`,
          `- 验收门禁：${verifyLine}`,
          `- 变更文件：\n\`\`\`\n${files}\n\`\`\``,
          `- Diff 统计：\n\`\`\`\n${diff.diffStat || '(空)'}\n\`\`\``,
          `- 代码 Diff：\n\`\`\`diff\n${cappedDiff}\n\`\`\``
        ].join('\n');
      } catch (err) {
        diffSummary = `### 候选分支：${ws.agentId} (\`${ws.branchName}\`)\n- 读取 Diff 失败：${err instanceof Error ? err.message : String(err)}`;
      }
      sections.push(diffSummary);
    }

    const judgePrompt = [
      `你担任本次多分支对比评审的【独立裁判】（新开干净只读会话，保持客观中立）。`,
      ``,
      `## 严格约束`,
      `1. **只读评审，严禁修改任何文件、严禁执行会改写代码或 Git 状态的命令**。`,
      `2. 下方已提供完整的候选 Diff、合并预检与验收门禁结果，**无需再去重复跑额外测试脚本或逐行复测**，直接基于给定材料高效评审。`,
      `3. 从「需求完整度、代码质量与可维护性、潜在 Bug/边界风险、验收与合并冲突」4 个维度横向对比，给出**明确主推分支结论**（如有亮点可简述 1~2 条可吸收点）。`,
      `4. **严控篇幅**：黑板评审报告控制在 **800 字以内**（1 张简明对比表 + 核心差异/风险 3 条 + 推荐结论）；发给 \`human\` 的消息控制在 **200 字以内**（一句话结论 + 黑板产物 ID）。`,
      `5. 评审完成后，调用 \`post_artifact(task_id="${task.id}", author="${chosenJudge}", kind="review", title="AI 分支对比评审报告 (${candidates.join(' vs ')})", content=...)\` 写入共享黑板，再调用 \`send_message(task_id="${task.id}", from_agent="${chosenJudge}", to_agent="human", content=...)\` 汇报结论。`,
      ``,
      `## 候选分支对比材料（共 ${candidates.length} 个）`,
      sections.join('\n\n')
    ].join('\n');

    const run = await this.dispatchAgent(task.id, chosenJudge, judgePrompt, 'manual', undefined, {
      ephemeralSession: true,
      autoReadyKey
    });
    return { run, judgeAgent: chosenJudge, candidates };
  }

  async dispatchAgent(
    taskId: string,
    agentId: AgentId,
    instruction: string,
    trigger: RunRecord['trigger'] = 'manual',
    onAccepted?: () => MessageRecord | void,
    options?: DispatchOptions
  ): Promise<RunRecord> {
    const rawTask = this.db.getTask(taskId);
    if (!rawTask) throw new Error(`Task not found: ${taskId}`);
    this.checkDispatch(rawTask, agentId, trigger, options?.wakeupMessage);
    const active = this.startingOrRunning.get(taskId) ?? new Set<AgentId>();
    if (active.has(agentId)) {
      throw new Error(`${agentId} 正在当前任务中执行，请等待本轮结束或先停止当前运行。`);
    }
    active.add(agentId);
    this.startingOrRunning.set(taskId, active);
    try {
      if (!options?.ephemeralSession) {
        const prepKey = rawTask.isolationMode === 'per_agent' ? `${taskId}:${agentId}` : taskId;
        let preparation = this.preparingWorkspaces.get(prepKey);
        if (!preparation) {
          preparation = this.ensureAgentWorkspace(rawTask, agentId).finally(() => this.preparingWorkspaces.delete(prepKey));
          this.preparingWorkspaces.set(prepKey, preparation);
        }
        await preparation;
      } else if (!fs.statSync(rawTask.repoPath, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error('项目目录不可用，无法发起对比评审。');
      }
      const task = this.db.getTask(taskId)!;
      this.checkDispatch(task, agentId, trigger, options?.wakeupMessage);
      const accepted = onAccepted?.();
      return this.startRun(task, agentId, instruction, trigger,
        accepted ? { ...options, deliveredIds: [accepted.id] } : options);
    } catch (err) {
      this.releaseAgent(taskId, agentId);
      throw err;
    }
  }

  private startRun(
    task: TaskRecord,
    agentId: AgentId,
    instruction: string,
    trigger: RunRecord['trigger'],
    options: DispatchOptions = {}
  ): RunRecord {
    const ephemeralSession = Boolean(options.ephemeralSession);
    const taskId = task.id;
    const updatedTask = this.db.updateTask(taskId, {
      status: 'in_progress',
      pendingApprovalReason: null
    })!;
    this.bus.publish({ type: 'task:updated', task: updatedTask });

    const settings = this.db.getSettings();
    const mcpUrl = this.getMcpUrl();
    const project = this.getProjectForTask(updatedTask);

    const agentWs = updatedTask.isolationMode === 'per_agent' ? updatedTask.agentWorkspaces[agentId] : undefined;
    const workingDir = ephemeralSession
      ? updatedTask.repoPath
      : (agentWs?.worktreePath ?? updatedTask.worktreePath ?? updatedTask.repoPath);
    const effectiveBranch = ephemeralSession ? null : (agentWs?.branchName ?? updatedTask.branchName);
    const candidateGitDir = path.join(path.resolve(updatedTask.repoPath), '.git');
    const repoGitDir =
      effectiveBranch || fs.existsSync(candidateGitDir) ? candidateGitDir : null;
    const session = ephemeralSession ? undefined : this.db.getLatestSession(taskId, agentId, workingDir);
    const previousSessionId = session?.session_id ?? null;
    const deliveredIds = options.deliveredIds ?? [];
    const queued = this.pendingWakeups.get(`${taskId}:${agentId}`);
    const recentMessages = this.db.listMessages(taskId, 20).filter((m) => {
      if (trigger === 'pipeline' && !session && m.fromAgent === 'human' &&
          m.content.startsWith('[新建任务 · ') && m.content.endsWith(task.description)) {
        deliveredIds.push(m.id);
      }
      return !deliveredIds.includes(m.id) && !queued?.includes(m.id) && (!session || m.createdAt >= session.started_at);
    });
    // Use the previous run's start, not its end: teammates may have posted while it was busy.
    const artifacts = this.db.listArtifacts(taskId).filter((a) => !session || a.createdAt >= session.started_at);

    const baseAgentCfg = settings.agents[agentId];
    const effectiveKind = inferAdapterKind(agentId, baseAgentCfg.adapterKind);
    const enableFinishTurn = settings.enableFinishTurn && !ephemeralSession &&
      ['codex', 'antigravity', 'deepseek', 'claude_code'].includes(effectiveKind);
    const fullPrompt = buildAgentPrompt({
      task: { ...updatedTask, branchName: effectiveBranch },
      agentId,
      instruction,
      recentMessages,
      artifacts,
      mcpUrl,
      busCliPath: this.busCliPath,
      verifyCommand: ephemeralSession ? null : (project?.verifyCommand ?? null),
      systemPrompt: project?.systemPrompt ?? null,
      enableFinishTurn,
      resumedSession: Boolean(previousSessionId)
    });

    const taskModelOverride = updatedTask.modelOverrides?.[agentId] ?? null;
    const effectiveAgentCfg = taskModelOverride ? { ...baseAgentCfg, model: taskModelOverride } : baseAgentCfg;
    const resolvedModel =
      effectiveAgentCfg.model ??
      splitModelArgs(effectiveAgentCfg).model ??
      (effectiveKind === 'codex'
        ? readCodexDefaultModel()
        : effectiveKind === 'antigravity'
          ? AGY_DEFAULT_MODEL
          : effectiveKind === 'deepseek'
            ? 'deepseek-flash'
            : effectiveKind === 'claude_code'
              ? CLAUDE_DEFAULT_MODEL
              : null);

    const run = this.db.createRun({
      taskId,
      agentId,
      modelUsed: resolvedModel,
      billingMode:
        effectiveAgentCfg.billingMode ??
        (effectiveKind === 'deepseek' || effectiveKind === 'openai_compatible' ? 'api' : 'subscription'),
      workingDir,
      trigger,
      prompt: instruction
    });
    this.bus.publish({ type: 'run:updated', run });

    // Run asynchronously so HTTP request returns immediately with runId
    const busToken = randomUUID();
    const grant: RunBusGrant = { taskId, agentId, deliveredIds };
    if (enableFinishTurn) {
      grant.stageFinish = (submission) => {
        if (this.busGrants.get(busToken) !== grant) throw new Error('本轮已结束。');
        if (grant.submission) {
          if (JSON.stringify(grant.submission) !== JSON.stringify(submission)) throw new Error('本轮已提交不同的收尾内容。');
          return { staged: true, duplicate: true };
        }
        this.validateFinish(taskId, agentId, submission);
        grant.submission = submission;
        return { staged: true, duplicate: false };
      };
    }
    this.busGrants.set(busToken, grant);
    void this.executeRunAsync(
      run,
      updatedTask,
      agentId,
      effectiveAgentCfg,
      fullPrompt,
      workingDir,
      repoGitDir,
      previousSessionId,
      mcpUrl,
      settings,
      busToken,
      { ...options, deliveredIds }
    ).catch((err: unknown) => {
      const reason = err instanceof Error ? err.message : String(err);
      const failed = this.db.updateRun(run.id, { status: 'failed', errorText: reason, endedAt: new Date().toISOString() });
      if (failed) this.bus.publish({ type: 'run:updated', run: failed });
      console.error(`gcdwork could not finalize run ${run.id}:`, reason);
    }).finally(() => {
      this.busGrants.delete(busToken);
      for (const id of deliveredIds) this.delivering.delete(`${agentId}:${id}`);
      this.releaseAgent(taskId, agentId);
      const wokeQueued = this.drainWakeup(taskId, agentId);
      if (!wokeQueued) {
        this.maybeTriggerAutoPipeline(taskId, ephemeralSession);
      }
    }).catch((err: unknown) => console.error('gcdwork run cleanup failed:', err));
    return run;
  }

  private validateFinish(taskId: string, agentId: AgentId, submission: TurnSubmission) {
    const task = this.db.getTask(taskId);
    if (!this.acceptingRuns || !task || task.status !== 'in_progress' || task.pendingApproval) {
      throw new Error('任务已暂停、已结束或正在审批，无法收尾。');
    }
    const target = submission.to_agent;
    if (target !== 'human') {
      if (submission.status !== 'in_progress' || task.isolationMode !== 'shared' ||
          target === agentId || !task.assignedAgents.includes(target) || !this.db.getSettings().agents[target]?.enabled) {
        throw new Error('仅可向 human 或共享任务中其他已启用的成员交接，交给队友时须保持 in_progress。');
      }
    }
    return task;
  }

  private commitFinish(run: RunRecord, input: TurnSubmission, deliveredIds: string[]) {
    const { taskId, agentId } = run;
    const task = this.validateFinish(taskId, agentId, input);
    let submission = input;
    if (input.status === 'ready_for_merge') {
      let reason = this.branchReadyDeferral(task, agentId);
      if (!reason && (this.startingOrRunning.get(taskId)?.size ?? 0) > 1) reason = '其他成员仍在运行';
      const queued = this.pendingWakeups.get(`${taskId}:${agentId}`);
      if (!reason && queued?.some(id => !this.db.getMessage(id)?.readBy.includes(agentId))) reason = '仍有未处理的消息';
      if (reason) submission = { ...input, status: 'in_progress', message: `${input.message}\n[暂缓标记待合并] ${reason}` };
    }
    const result = this.db.commitTurn(run.id, taskId, agentId, submission, deliveredIds);
    this.bus.publish({ type: 'run:updated', run: result.run });
    if (result.artifact) this.bus.publish({ type: 'artifact:created', artifact: result.artifact });
    this.bus.publish({ type: 'message:created', message: result.message });
    this.bus.publish({ type: 'task:updated', task: result.task });
    if (submission.to_agent !== 'human') this.handleBusMessage(taskId, result.message.id);
  }

  private async executeRunAsync(
    run: RunRecord,
    task: TaskRecord,
    agentId: AgentId,
    agentConfig: ReturnType<WorkbenchDB['getSettings']>['agents'][AgentId],
    fullPrompt: string,
    workingDir: string,
    repoGitDir: string | null,
    previousSessionId: string | null,
    mcpUrl: string,
    settings: ReturnType<WorkbenchDB['getSettings']>,
    busToken: string,
    options: DispatchOptions
  ): Promise<void> {
    const { ephemeralSession, autoReadyKey } = options;
    const beforeMsgCount = this.db.countMessages(task.id, agentId);
    const effectiveKind = inferAdapterKind(agentId, agentConfig.adapterKind);
    const priorCodexSessionUsage =
      effectiveKind === 'codex' && previousSessionId
        ? this.db.getSessionUsageTotals(task.id, agentId, previousSessionId, run.id)
        : null;
    const normalizeUsage = (raw: UsageMetrics): UsageMetrics =>
      priorCodexSessionUsage ? subtractCumulativeUsage(raw, priorCodexSessionUsage) : raw;

    const result = await this.runners.execute({
      runId: run.id,
      task,
      agentConfig,
      settings,
      prompt: fullPrompt,
      workingDir,
      repoGitDir,
      previousSessionId,
      ephemeralSession,
      mcpUrl,
      busToken,
      busCliPath: this.busCliPath,
      onLog: (stream, text) => {
        const entry = this.db.appendRunLog({
          runId: run.id,
          taskId: task.id,
          agentId,
          stream,
          text
        });
        this.bus.publish({ type: 'run:log', entry });
      },
      onSessionId: (sessionId) => {
        if (ephemeralSession) return;
        const updatedRun = this.db.updateRun(run.id, { sessionId });
        if (updatedRun) this.bus.publish({ type: 'run:updated', run: updatedRun });
      },
      onUsage: (usage, durationMs) => {
        const adjusted = normalizeUsage(usage);
        const cost = estimateRunCost(agentId, run.modelUsed, adjusted, agentConfig);
        const updatedRun = this.db.updateRun(run.id, {
          ...adjusted,
          durationMs,
          costUsd: cost.costUsd,
          costCny: cost.costCny,
          billingMode: cost.billingMode
        });
        if (updatedRun) this.bus.publish({ type: 'run:updated', run: updatedRun });
      }
    }).catch((err: unknown) => ({
      exitCode: 1, summary: err instanceof Error ? err.message : String(err), sessionId: null, modelUsed: run.modelUsed,
      usage: createEmptyUsage(), durationMs: Math.max(0, Date.now() - Date.parse(run.startedAt)), timedOut: false, cancelled: false
    }));

    const submission = this.busGrants.get(busToken)?.submission;
    this.busGrants.delete(busToken);
    const finalStatus: RunRecord['status'] = result.cancelled
      ? 'cancelled'
      : result.timedOut
        ? 'timeout'
        : result.exitCode === 0
          ? 'completed'
          : 'failed';

    const finalModel = result.modelUsed ?? run.modelUsed;
    const finalUsage = normalizeUsage(result.usage);
    const finalCost = estimateRunCost(agentId, finalModel, finalUsage, agentConfig);

    // Persist final usage for the budget check, but don't signal completion before the transaction.
    const pendingCommit = !!submission && finalStatus === 'completed';
    const finishedRun = this.db.updateRun(run.id, {
      status: pendingCommit ? 'running' : finalStatus,
      modelUsed: finalModel,
      billingMode: finalCost.billingMode,
      sessionId: ephemeralSession ? null : result.sessionId,
      exitCode: result.exitCode,
      summary: result.summary.slice(0, 2000),
      errorText: finalStatus === 'failed' || finalStatus === 'timeout' ? result.summary.slice(0, 1000) : null,
      ...finalUsage,
      durationMs: result.durationMs,
      costUsd: finalCost.costUsd,
      costCny: finalCost.costCny,
      endedAt: pendingCommit ? null : new Date().toISOString()
    })!;
    if (!pendingCommit) this.bus.publish({ type: 'run:updated', run: finishedRun });

    // Release advisory file leases held by this agent on exit
    const released = this.db.releasePaths(task.id, agentId);
    if (released > 0) {
      this.bus.publish({ type: 'lease:updated', taskId: task.id, leases: this.db.listLeases(task.id) });
    }

    // Evaluate budget soft warnings / hard approval guardrails after run usage is persisted
    this.handlePostRunBudget(task.id, agentId);

    const latestTask = this.db.getTask(task.id);
    if (!latestTask) return;

    if (finalStatus === 'failed' || finalStatus === 'timeout') {
      const nextFailures = latestTask.failureCount + 1;
      const tripped = nextFailures >= settings.maxConsecutiveFailures;
      const shouldHalt = tripped && latestTask.status === 'in_progress';
      const haltReason = `触发连续失败熔断（${nextFailures}/${settings.maxConsecutiveFailures}）：${agentId} 执行${finalStatus === 'timeout' ? '超时' : '失败'}，请检查日志后决定是否重试。`;
      const updated = this.db.updateTask(task.id, {
        failureCount: nextFailures,
        status: shouldHalt ? 'halted' : latestTask.status,
        pendingApprovalReason: shouldHalt ? haltReason : latestTask.pendingApprovalReason,
        pendingApproval: shouldHalt
          ? {
              category: 'circuit_fail',
              title: '触发连续失败熔断',
              reason: haltReason,
              requestedBy: 'system',
              options: ['重置失败计数并继续执行', '暂停任务，人工排查日志'],
              createdAt: new Date().toISOString()
            }
          : latestTask.pendingApproval
      })!;
      this.bus.publish({ type: 'task:updated', task: updated });
      const msg = this.db.createMessage({
        taskId: task.id,
        fromAgent: 'system',
        toAgent: 'human',
        kind: tripped ? 'approval_request' : 'system',
        content: `[${agentId}] 运行${finalStatus === 'timeout' ? '超时' : '失败'} (exit=${result.exitCode})：${result.summary.slice(0, 400)}`
      });
      this.bus.publish({ type: 'message:created', message: msg });
      return;
    }

    if (finalStatus === 'completed') {
      if (submission) {
        this.commitFinish(run, submission, options.deliveredIds ?? []);
      } else {
        this.db.acknowledgeMessages(task.id, agentId, options.deliveredIds ?? []);
      }
      if (latestTask.failureCount > 0) {
        const resetTask = this.db.updateTask(task.id, { failureCount: 0 })!;
        this.bus.publish({ type: 'task:updated', task: resetTask });
      }
      // If the agent finished without explicitly posting a bus message, echo a brief summary to human
      const afterMsgCount = this.db.countMessages(task.id, agentId);
      if (afterMsgCount === beforeMsgCount && result.summary) {
        const msg = this.db.createMessage({
          taskId: task.id,
          fromAgent: agentId,
          toAgent: 'human',
          kind: 'chat',
          content: result.summary.slice(0, 1200)
        });
        this.bus.publish({ type: 'message:created', message: msg });
      }
      // If an ephemeral auto-compare judge run finished cleanly, advance task to ready_for_merge
      if (ephemeralSession && autoReadyKey) {
        const refreshed = this.db.getTask(task.id);
        if (refreshed?.automation.autoCompare && refreshed.automation.lastPipelineKey === autoReadyKey &&
            refreshed.status === 'in_progress' && this.startingOrRunning.get(task.id)?.size === 1) {
          const ready = this.db.updateTask(task.id, { status: 'ready_for_merge' })!;
          this.bus.publish({ type: 'task:updated', task: ready });
        }
      }
    }
  }

  private drainWakeup(taskId: string, agentId: AgentId): boolean {
    const queueKey = `${taskId}:${agentId}`;
    const queued = this.pendingWakeups.get(queueKey);
    const task = this.db.getTask(taskId);
    if (!task || !queued?.length) return false;
    if (task.status === 'waiting_approval' || task.status === 'halted') return false;
    this.pendingWakeups.delete(queueKey);
    // read_inbox can consume a queued handoff while the recipient is still running.
    // Check the recipient's current receipt, including for broadcasts, before starting another run.
    const settings = this.db.getSettings();
    if (!settings.agents[agentId]?.enabled) return false;
    const pending = queued.map((id) => this.db.getMessage(id)).filter((m): m is MessageRecord =>
      !!m && m.taskId === taskId && !m.readBy.includes(agentId) &&
      this.canWake(task, m.fromAgent === 'human') && (m.fromAgent === 'human' || settings.autoWakeup));
    if (!pending.length) return false;
    this.triggerWakeupForAgent(taskId, agentId, pending[pending.length - 1], pending);
    return true;
  }

  private canWake(task: TaskRecord, human = false): boolean {
    return this.acceptingRuns && (task.status === 'queued' || task.status === 'in_progress' ||
      (human && task.status === 'ready_for_merge'));
  }

  handleBusMessage(taskId: string, messageId: string): { wokenAgents: AgentId[]; skippedReason?: string } {
    const task = this.db.getTask(taskId);
    const msg = this.db.getMessage(messageId);
    if (!task || !msg || msg.taskId !== taskId) return { wokenAgents: [], skippedReason: '任务或消息不存在' };
    const settings = this.db.getSettings();
    const isFromHuman = msg.fromAgent === 'human';

    // Agent -> Agent automatic wakeups respect autoWakeup, isolationMode & terminal/halted states;
    // explicit Human -> Agent dispatches from the console always wake the targeted agent(s).
    if (!isFromHuman) {
      if (task.isolationMode === 'per_agent') {
        return { wokenAgents: [], skippedReason: '独立工作树模式下已关闭 Agent 间自动互相唤醒，防止并行/赛马循环互聊' };
      }
      if (!settings.autoWakeup) return { wokenAgents: [], skippedReason: '已关闭自动唤醒' };
      if (!this.canWake(task)) {
        return { wokenAgents: [], skippedReason: `任务状态为 ${task.status}，已拦截 Agent 自动唤醒` };
      }
    }
    if (task.status === 'waiting_approval' || task.status === 'halted') {
      return { wokenAgents: [], skippedReason: `任务状态为 ${task.status}，请先处理任务状态` };
    }

    const validAgents: AgentId[] = Object.keys(settings.agents);
    let targets: AgentId[] = [];

    if (msg.toAgent === 'all') {
      const pool = task.assignedAgents.length > 0 ? task.assignedAgents : validAgents;
      targets = pool.filter((a) => a !== msg.fromAgent);
    } else if (validAgents.includes(msg.toAgent as AgentId) && msg.toAgent !== msg.fromAgent) {
      targets = [msg.toAgent as AgentId];
    }

    targets = targets.filter(target => !msg.readBy.includes(target) && !this.delivering.has(`${target}:${msg.id}`) &&
      !this.pendingWakeups.get(`${taskId}:${target}`)?.includes(msg.id));
    if (targets.length === 0) return { wokenAgents: [] };

    // Only count Agent -> Agent hops toward the infinite-loop circuit breaker
    const isAgentToAgent = validAgents.includes(msg.fromAgent as AgentId);
    if (isAgentToAgent) {
      const nextHops = task.hopCount + 1;
      if (nextHops > task.maxHops) {
        const hopReason = `触发防死循环熔断：Agent 间已连续接力 ${task.hopCount}/${task.maxHops} 轮（最新：${msg.fromAgent} → ${msg.toAgent}）。请在审批栏选择「放行(+4轮)」或人工接管。`;
        const halted = this.db.updateTask(taskId, {
          status: 'waiting_approval',
          pendingApprovalReason: hopReason,
          pendingApproval: {
            category: 'circuit_hop',
            title: '触发防死循环熔断',
            reason: hopReason,
            requestedBy: 'system',
            options: ['批准继续 (+4 轮)', '停止接力并人工接管'],
            createdAt: new Date().toISOString()
          }
        })!;
        this.bus.publish({ type: 'task:updated', task: halted });
        const alertMsg = this.db.createMessage({
          taskId,
          fromAgent: 'system',
          toAgent: 'human',
          kind: 'approval_request',
          content: halted.pendingApprovalReason!
        });
        this.bus.publish({ type: 'message:created', message: alertMsg });
        return { wokenAgents: [], skippedReason: '触发防死循环熔断' };
      }
      const updated = this.db.updateTask(taskId, { hopCount: nextHops })!;
      this.bus.publish({ type: 'task:updated', task: updated });
    } else if (isFromHuman && (task.status === 'done' ||
      (task.status === 'blocked' && targets.some((target) => settings.agents[target]?.enabled)))) {
      const reactivated = this.db.updateTask(taskId, {
        status: 'in_progress',
        failureCount: 0,
        pendingApprovalReason: null
      })!;
      this.bus.publish({ type: 'task:updated', task: reactivated });
    }

    const wokenAgents: AgentId[] = [];
    for (const target of targets) {
      if (settings.agents[target]?.enabled) {
        wokenAgents.push(target);
        this.triggerWakeupForAgent(taskId, target, msg);
      }
    }
    return {
      wokenAgents,
      skippedReason: wokenAgents.length === 0 ? '目标 Agent 均已停用' : undefined
    };
  }

  private triggerWakeupForAgent(taskId: string, target: AgentId, msg: MessageRecord, batch = [msg]): void {
    const settings = this.db.getSettings();
    if (!settings.agents[target]?.enabled) return;

    const task = this.db.getTask(taskId);
    if (!task || !this.canWake(task, msg.fromAgent === 'human') || (msg.fromAgent !== 'human' && !settings.autoWakeup)) return;

    const key = `${taskId}:${target}`;
    const busy = this.startingOrRunning.get(taskId)?.has(target) || this.runners.isAgentBusyOnTask(taskId, target);
    if (busy || this.pendingWakeups.has(key)) {
      const list = this.pendingWakeups.get(key) ?? [];
      list.push(...batch.map((m) => m.id));
      this.pendingWakeups.set(key, list);
      if (!busy) this.drainWakeup(taskId, target);
      return;
    }
    // Deliver whole messages only. For unusually large batches the inbox retains the overflow.
    const deliveredIds: string[] = [];
    const lines: string[] = [];
    let remaining = 6000;
    for (const item of batch) {
      const line = `[${item.fromAgent} · ${item.id}${item.artifactId ? ' · ' + item.artifactId : ''}]\n${item.content}`;
      if (lines.length && line.length > remaining) break;
      remaining -= line.length;
      lines.push(line);
      deliveredIds.push(item.id);
      this.delivering.add(`${target}:${item.id}`);
    }
    if (deliveredIds.length < batch.length) {
      this.pendingWakeups.set(key, batch.slice(deliveredIds.length).map((m) => m.id));
      lines.push('还有未展开的后续消息，执行前请调用 read_inbox 补读，以最新指令为准。');
    }
    const wakeInstruction = lines.join('\n');
    void this.dispatchAgent(taskId, target, wakeInstruction, 'wakeup', undefined, { wakeupMessage: msg, deliveredIds }).catch((err) => {
      for (const id of deliveredIds) this.delivering.delete(`${target}:${id}`);
      if (!this.db.getTask(taskId)) return;
      const errMsg = this.db.createMessage({
        taskId,
        fromAgent: 'system',
        toAgent: 'human',
        kind: 'system',
        content: `自动唤醒 ${target} 失败：${err instanceof Error ? err.message : String(err)}`
      });
      this.bus.publish({ type: 'message:created', message: errMsg });
    });
  }

  async resolveApproval(
    taskId: string,
    decision: 'approve' | 'reject',
    note: string,
    resumeAgent?: AgentId
  ): Promise<TaskRecord> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.status !== 'waiting_approval' && task.status !== 'halted') throw new Error('当前任务没有待处理的审批。');
    const settings = this.db.getSettings();
    const requestedAgent = task.pendingApproval?.requestedBy;
    const defaultResume: AgentId =
      requestedAgent && Boolean(settings.agents[requestedAgent])
        ? requestedAgent
        : task.leadAgent;
    const target = resumeAgent ?? defaultResume;
    if (decision === 'approve' && !settings.agents[target]?.enabled) throw new Error(`${target} 已停用。`);

    const nextMaxHops = decision === 'approve' && task.hopCount >= task.maxHops ? task.maxHops + 4 : task.maxHops;
    const isBudgetApproval = task.pendingApproval?.category === 'budget';
    const nextBudgetOverride =
      decision === 'approve' && isBudgetApproval
        ? applyBudgetApprovalOverride(task, note, settings, evaluateTaskBudget(this.db, taskId, settings))
        : task.budgetOverride;
    const updated = this.db.updateTask(taskId, {
      status: decision === 'approve' ? 'in_progress' : 'blocked',
      failureCount: 0,
      maxHops: nextMaxHops,
      budgetOverride: nextBudgetOverride,
      pendingApprovalReason: null,
      pendingApproval: null
    })!;
    this.bus.publish({ type: 'task:updated', task: updated });

    // If a budget guardrail paused a per_agent task right before its pending auto-verify/auto-compare pipeline,
    // resume directly into the auto-pipeline instead of waking an already-finished coding agent unnecessarily.
    const resumePendingPipeline =
      decision === 'approve' &&
      isBudgetApproval &&
      !this.startingOrRunning.get(taskId)?.size &&
      this.evaluateAutoPipelineEligibility(updated) !== null;

    const msg = this.db.createMessage({
      taskId,
      fromAgent: 'human',
      toAgent: resumePendingPipeline ? 'system' : decision === 'approve' ? target : 'all',
      kind: 'approval_decision',
      content: resumePendingPipeline
        ? `[人类审批：同意放行] ${note || '已放行预算额度'}（全部并行分支已完结，直接继续执行自动验收/对比评审流水线）`
        : `[人类审批：${decision === 'approve' ? '同意放行' : '拒绝暂停'}] ${note || (decision === 'approve' ? '请继续执行' : '请停止并等待新指示')}`
    });
    this.bus.publish({ type: 'message:created', message: msg });

    if (resumePendingPipeline) {
      this.maybeTriggerAutoPipeline(taskId, false);
    } else if (decision === 'approve') {
      this.handleBusMessage(taskId, msg.id);
      for (const agent of task.assignedAgents) {
        if (agent !== target) this.drainWakeup(taskId, agent);
      }
    } else {
      for (const agent of Object.keys(this.db.getSettings().agents)) this.pendingWakeups.delete(`${taskId}:${agent}`);
    }
    return updated;
  }
}
