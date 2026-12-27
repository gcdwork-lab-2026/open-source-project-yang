export type BuiltinAgentId = 'codex' | 'antigravity' | 'deepseek' | 'claude';
export type AgentId = string;
export type ParticipantId = AgentId | 'human' | 'system' | 'all';
export type BillingMode = 'api' | 'subscription';
export type AdapterKind =
  | 'codex'
  | 'antigravity'
  | 'deepseek'
  | 'claude_code'
  | 'generic_cli'
  | 'openai_compatible';

export const BUILTIN_AGENT_IDS: readonly BuiltinAgentId[] = ['codex', 'antigravity', 'deepseek', 'claude'] as const;
export const RESERVED_PARTICIPANT_IDS = new Set(['human', 'system', 'all']);
export const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;
export const ENV_VAR_PATTERN = /^[A-Z_][A-Z0-9_]{0,63}$/;

export interface UsageMetrics {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export type TaskStatus =
  | 'queued'
  | 'in_progress'
  | 'waiting_approval'
  | 'ready_for_merge'
  | 'done'
  | 'blocked'
  | 'halted';

export type WorkflowMode = 'direct' | 'plan_code_review' | 'parallel_split';
export type IsolationMode = 'shared' | 'per_agent';
export type TaskModelOverrides = Partial<Record<AgentId, string | null>>;

export interface AgentWorkspaceRecord {
  agentId: AgentId;
  worktreePath: string;
  branchName: string | null;
  baseBranch: string | null;
  status: 'active' | 'merged' | 'discarded';
  lastVerification?: VerificationResult | null;
}

export type ApprovalCategory =
  | 'permission'
  | 'decision'
  | 'circuit_hop'
  | 'circuit_fail'
  | 'budget'
  | 'other';

export interface ApprovalRequestInfo {
  category: ApprovalCategory;
  title: string;
  reason: string;
  requestedBy: ParticipantId;
  command?: string | null;
  targetPaths?: string[];
  options?: string[];
  createdAt: string;
}

export interface VerificationResult {
  id: string;
  command: string;
  workingDir: string;
  status: 'passed' | 'failed' | 'timeout';
  exitCode: number | null;
  durationMs: number;
  output: string;
  artifactId: string | null;
  ranAt: string;
}

export interface ProjectRecord {
  id: string;
  name: string;
  repoPath: string;
  verifyCommand: string | null;
  systemPrompt: string | null;
  worktreeInclude: string | null;
  sharedDirs: string | null;
  worktreeSetupCmd: string | null;
  defaultWorkflowMode: WorkflowMode;
  defaultLeadAgent: AgentId;
  createdAt: string;
  updatedAt: string;
}

export interface TaskTemplateAutomation {
  autoVerify?: boolean;
  autoCompare?: boolean;
  judgeAgent?: AgentId | null;
}

export interface TaskTemplateRecord {
  id: string;
  name: string;
  description: string;
  projectId: string | null;
  workflowMode: WorkflowMode;
  isolationMode: IsolationMode;
  assignedAgents: AgentId[];
  leadAgent: AgentId;
  modelOverrides: TaskModelOverrides;
  maxHops: number;
  promptTemplate: string;
  automation: TaskTemplateAutomation;
  isBuiltin: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectWithStatus extends ProjectRecord {
  exists: boolean;
  isGitRepo: boolean;
  currentBranch: string | null;
  dirtyCount: number;
  taskCount: number;
}

export interface AgentConfig {
  id: AgentId;
  name: string;
  role: string;
  adapterKind: AdapterKind;
  builtin?: boolean;
  billingMode?: BillingMode;
  binaryPath: string;
  model: string | null;
  extraArgs: string[];
  enabled: boolean;
  color: string;
  /** Only used by openai_compatible adapter (e.g. http://127.0.0.1:11434/v1) */
  apiBaseUrl?: string | null;
  /** Environment variable name holding the API key (never stores raw secrets in SQLite) */
  apiKeyEnvVar?: string | null;
  /** Optional custom arg template for generic_cli; supports {{prompt}}, {{workdir}}, {{model}} */
  argsTemplate?: string[] | null;
  /** How generic_cli receives the prompt (defaults to 'stdin') */
  inputMode?: 'stdin' | 'arg';
}

export interface BudgetSettings {
  enabled: boolean;
  taskMaxTokens: number | null;
  taskMaxCostCny: number | null;
  dailyMaxCostCny: number | null;
  countSubscriptionCost: boolean;
  softWarnRatio: number;
  actionOnExceed: 'pause_approval' | 'warn_only';
}

export interface TaskBudgetOverride {
  extraTokens: number;
  extraCostCny: number;
  extraDailyCostCny: number;
  dailyBudgetDate: string;
  bypassBudget: boolean;
  warnedKeys: string[];
}

export interface BudgetUsageSnapshot {
  enabled: boolean;
  countSubscriptionCost: boolean;
  softWarnRatio: number;
  actionOnExceed: 'pause_approval' | 'warn_only';
  dailyCostCny: number;
  dailyMaxCostCny: number | null;
  dailyRatio: number | null;
  taskTokens?: number;
  taskMaxTokens?: number | null;
  taskCostCny?: number;
  taskMaxCostCny?: number | null;
}

export interface WorkbenchSettings {
  port: number;
  defaultRepoPath: string;
  maxAgentHops: number;
  maxConsecutiveFailures: number;
  runTimeoutSec: number;
  autoWakeup: boolean;
  enableFinishTurn: boolean;
  budget: BudgetSettings;
  agents: Record<AgentId, AgentConfig>;
}

export interface TaskAutomationConfig {
  autoVerify: boolean;
  autoCompare: boolean;
  judgeAgent: AgentId | null;
  lastPipelineKey?: string | null;
}

export interface TaskRecord {
  id: string;
  projectId: string | null;
  title: string;
  description: string;
  repoPath: string;
  workflowMode: WorkflowMode;
  isolationMode: IsolationMode;
  assignedAgents: AgentId[];
  leadAgent: AgentId;
  modelOverrides: TaskModelOverrides;
  automation: TaskAutomationConfig;
  status: TaskStatus;
  branchName: string | null;
  worktreePath: string | null;
  baseBranch: string | null;
  agentWorkspaces: Partial<Record<AgentId, AgentWorkspaceRecord>>;
  hopCount: number;
  maxHops: number;
  failureCount: number;
  pendingApprovalReason: string | null;
  pendingApproval: ApprovalRequestInfo | null;
  budgetOverride: TaskBudgetOverride | null;
  lastVerification: VerificationResult | null;
  createdAt: string;
  updatedAt: string;
}

export interface MessageRecord {
  id: string;
  taskId: string;
  fromAgent: ParticipantId;
  toAgent: ParticipantId;
  kind: 'chat' | 'handoff' | 'artifact_ref' | 'approval_request' | 'approval_decision' | 'system';
  content: string;
  artifactId: string | null;
  replyTo: string | null;
  readBy: string[];
  createdAt: string;
}

export interface ArtifactRecord {
  id: string;
  taskId: string;
  author: ParticipantId;
  title: string;
  kind: 'spec' | 'contract' | 'review' | 'test_report' | 'diff_summary' | 'note';
  content: string;
  filePaths: string[];
  createdAt: string;
}

export interface TurnSubmission {
  to_agent: string;
  message: string;
  status: 'in_progress' | 'blocked' | 'ready_for_merge';
  artifact?: Pick<ArtifactRecord, 'kind' | 'title' | 'content'> & { file_paths?: string[] };
}

export interface RunBusGrant {
  taskId: string;
  agentId: AgentId;
  deliveredIds?: string[];
  submission?: TurnSubmission;
  stageFinish?: (submission: TurnSubmission) => { staged: true; duplicate: boolean };
}

export interface RunRecord {
  id: string;
  taskId: string;
  agentId: AgentId;
  modelUsed: string | null;
  billingMode: BillingMode;
  trigger: 'manual' | 'wakeup' | 'pipeline' | 'steer';
  prompt: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout';
  sessionId: string | null;
  exitCode: number | null;
  summary: string | null;
  errorText: string | null;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  durationMs: number;
  costUsd: number;
  costCny: number;
  startedAt: string;
  endedAt: string | null;
}

export interface BillingRunRow extends RunRecord {
  taskTitle: string;
  taskStatus: TaskStatus;
  repoPath: string;
}

export interface BillingAgentSummary {
  agentId: AgentId;
  runsCount: number;
  runningCount: number;
  completedCount: number;
  failedCount: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  durationMs: number;
  costUsd: number;
  costCny: number;
  billingMode: BillingMode;
}

export interface BillingTaskSummary {
  taskId: string;
  taskTitle: string;
  taskStatus: TaskStatus;
  repoPath: string;
  runsCount: number;
  agentsUsed: AgentId[];
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  durationMs: number;
  costUsd: number;
  costCny: number;
  lastRunAt: string;
}

export interface BillingSummaryResponse {
  range: 'today' | '7d' | 'all';
  totals: {
    runsCount: number;
    runningCount: number;
    completedCount: number;
    failedCount: number;
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    totalTokens: number;
    durationMs: number;
    apiCostCny: number;
    apiCostUsd: number;
    subscriptionEquivUsd: number;
    subscriptionEquivCny: number;
  };
  byAgent: BillingAgentSummary[];
  byTask: BillingTaskSummary[];
  runs: BillingRunRow[];
  runsPage: { page: number; pageSize: number; matchingCount: number };
}

export interface BillingRunQuery {
  page?: number;
  agent?: AgentId;
  status?: 'running' | 'completed' | 'failed';
  search?: string;
}

export type RunLogStream = 'stdout' | 'stderr' | 'tool' | 'assistant' | 'system';

export interface RunLogEntry {
  id: string;
  sequence?: number;
  runId: string;
  taskId: string;
  agentId: AgentId;
  stream: RunLogStream;
  text: string;
  timestamp: string;
}

export interface RunLogQuery {
  before?: string;
  limit?: number;
  stream?: RunLogStream;
  search?: string;
}

export interface RunLogsPageResponse {
  runId: string;
  snapshotSequence?: number;
  logs: RunLogEntry[];
  olderLogs: boolean;
  totalCount: number;
  matchingCount: number;
}

export interface FileLeaseRecord {
  id: string;
  taskId: string;
  agentId: AgentId;
  pathPattern: string;
  reason: string;
  acquiredAt: string;
  expiresAt: string;
}

export interface AgentHealth {
  id: AgentId;
  name: string;
  role: string;
  adapterKind: AdapterKind;
  enabled: boolean;
  binaryPath: string;
  resolvedPath: string | null;
  available: boolean;
  version: string | null;
  hint: string | null;
  activeRuns: number;
}

export type ServerEvent =
  | { type: 'project:updated'; project: ProjectRecord }
  | { type: 'project:deleted'; projectId: string }
  | { type: 'template:updated'; template: TaskTemplateRecord }
  | { type: 'template:deleted'; templateId: string }
  | { type: 'task:updated'; task: TaskRecord }
  | { type: 'task:deleted'; taskId: string }
  | { type: 'message:created'; message: MessageRecord }
  | { type: 'artifact:created'; artifact: ArtifactRecord }
  | { type: 'lease:updated'; taskId: string; leases: FileLeaseRecord[] }
  | { type: 'run:updated'; run: RunRecord }
  | { type: 'run:log'; entry: RunLogEntry }
  | { type: 'settings:updated'; settings: WorkbenchSettings }
  | { type: 'budget:alert'; taskId: string; level: 'warn' | 'exceeded'; message: string; snapshot: BudgetUsageSnapshot };
