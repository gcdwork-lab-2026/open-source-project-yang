import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  BookmarkPlus,
  BookText,
  CheckCircle2,
  ChevronDown,
  CornerDownLeft,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Layers,
  Loader2,
  SlidersHorizontal,
  Sparkles,
  Swords,
  Terminal,
  Trash2,
  Zap
} from 'lucide-react';
import { api } from '../api';
import { getEnabledAgentIds, getParticipantMeta } from '../agentMeta';
import { formatMoney } from './BillingPage';
import { ParticipantAvatar } from './ParticipantAvatar';
import type {
  AgentId,
  AgentRuntimeInfo,
  BudgetUsageSnapshot,
  HealthResponse,
  IsolationMode,
  PrepareWorkspaceResponse,
  ProjectWithStatus,
  TaskAutomationConfig,
  TaskModelOverrides,
  TaskTemplateRecord,
  WorkbenchSettings,
  WorkflowMode
} from '../types';

export interface HomeComposerDraft {
  selectedProjectId: string;
  repoPath: string;
  title: string;
  description: string;
  workflowMode: WorkflowMode;
  isolationMode: IsolationMode;
  assignedAgents: AgentId[];
  leadAgent: AgentId;
  modelOverrides: TaskModelOverrides;
  maxHops: number;
  autoStart: boolean;
  autoVerify: boolean;
  autoCompare: boolean;
  judgeAgent: AgentId | '';
  preparedInfo: PrepareWorkspaceResponse | null;
}

interface Props {
  projects: ProjectWithStatus[];
  activeProjectId: string | null;
  settings: WorkbenchSettings;
  health: HealthResponse | null;
  agentRuntime: Record<AgentId, AgentRuntimeInfo> | null;
  budgetStatus: BudgetUsageSnapshot | null;
  avatars: Record<string, string>;
  draft: HomeComposerDraft;
  onDraftChange: (updater: (prev: HomeComposerDraft) => HomeComposerDraft) => void;
  onWorkspacePrepared?: (project: ProjectWithStatus | null, notice: string | null) => void;
  onOpenProjects: () => void;
  onOpenQuota: () => void;
  onOpenBilling: () => void;
  onCreate: (payload: {
    projectId: string | null;
    title: string;
    description: string;
    repoPath: string;
    workflowMode: WorkflowMode;
    isolationMode: IsolationMode;
    assignedAgents: AgentId[];
    leadAgent: AgentId;
    modelOverrides: TaskModelOverrides;
    automation?: Partial<TaskAutomationConfig>;
    maxHops: number;
    autoInitGit?: boolean;
    autoStart: boolean;
  }) => Promise<void>;
}

const MODES: { id: WorkflowMode; short: string; label: string; desc: string }[] = [
  { id: 'direct', short: '单兵直派', label: '单兵直派', desc: '指定 1 个主力 Agent 在独立分支完成' },
  { id: 'plan_code_review', short: 'Plan → Review', label: 'Plan → Code → Review', desc: '先写方案契约，再自动交接编码与审查' },
  { id: 'parallel_split', short: '并行分治', label: '并行分治', desc: '多 Agent 拆分子模块或独立分支赛马' }
];

function deriveTitleFromPrompt(prompt: string): string {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^[#>*\-\d.\s]+/, ''))
    .find(Boolean);
  if (!firstLine) return '新编程任务';
  return firstLine.length > 48 ? `${firstLine.slice(0, 48)}…` : firstLine;
}

export function createInitialHomeDraft(
  settings: WorkbenchSettings,
  projects: ProjectWithStatus[],
  activeProjectId: string | null
): HomeComposerDraft {
  const initialProject = projects.find((p) => p.id === activeProjectId) ?? projects[0] ?? null;
  const defaultEnabled = getEnabledAgentIds(settings.agents);
  const initialLead =
    initialProject?.defaultLeadAgent && settings.agents[initialProject.defaultLeadAgent]?.enabled
      ? initialProject.defaultLeadAgent
      : defaultEnabled.includes('antigravity')
        ? 'antigravity'
        : defaultEnabled[0];
  const wf = initialProject?.defaultWorkflowMode ?? 'plan_code_review';
  return {
    selectedProjectId: initialProject?.id ?? ':custom',
    repoPath: initialProject?.repoPath ?? settings.defaultRepoPath,
    title: '',
    description: '',
    workflowMode: wf,
    isolationMode: wf === 'parallel_split' ? 'per_agent' : 'shared',
    assignedAgents: defaultEnabled,
    leadAgent: initialLead,
    modelOverrides: {},
    maxHops: settings.maxAgentHops,
    autoStart: true,
    autoVerify: false,
    autoCompare: false,
    judgeAgent: '',
    preparedInfo: null
  };
}

export function HomeComposer({
  projects,
  activeProjectId,
  settings,
  health,
  agentRuntime,
  budgetStatus,
  avatars,
  draft,
  onDraftChange,
  onWorkspacePrepared,
  onOpenProjects,
  onOpenQuota,
  onOpenBilling,
  onCreate
}: Props) {
  const allAgents = useMemo(() => Object.values(settings.agents), [settings.agents]);
  const defaultEnabled = useMemo(() => getEnabledAgentIds(settings.agents), [settings.agents]);

  const [openDrawer, setOpenDrawer] = useState<'none' | 'folder' | 'config'>('none');
  const [pickingFolder, setPickingFolder] = useState(false);
  const [preparingFolder, setPreparingFolder] = useState(false);
  const [folderInput, setFolderInput] = useState('');
  const [localProject, setLocalProject] = useState<ProjectWithStatus | null>(null);
  const [showModelOverrides, setShowModelOverrides] = useState(false);

  const [templates, setTemplates] = useState<TaskTemplateRecord[]>([]);
  const [activeTemplateId, setActiveTemplateId] = useState<string | null>(null);
  const [showSaveTemplate, setShowSaveTemplate] = useState(false);
  const [templateName, setTemplateName] = useState('');
  const [templateProjectOnly, setTemplateProjectOnly] = useState(false);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [templateFeedback, setTemplateFeedback] = useState<string | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const busy = submitting || pickingFolder || preparingFolder;

  const activeProject = useMemo(() => {
    if (localProject && localProject.id === draft.selectedProjectId) {
      return projects.find((p) => p.id === localProject.id) ?? localProject;
    }
    return projects.find((p) => p.id === draft.selectedProjectId) ?? null;
  }, [localProject, projects, draft.selectedProjectId]);

  const sortedProjects = useMemo(() => {
    if (!activeProjectId) return projects;
    return [...projects].sort((a, b) => (a.id === activeProjectId ? -1 : b.id === activeProjectId ? 1 : 0));
  }, [projects, activeProjectId]);

  useEffect(() => {
    let cancelled = false;
    api
      .listTemplates(activeProject?.id ?? null)
      .then((list) => {
        if (!cancelled) setTemplates(list);
      })
      .catch(() => {
        // Non-blocking
      });
    return () => {
      cancelled = true;
    };
  }, [activeProject?.id]);

  const applyProjectDefaults = (proj: ProjectWithStatus) => {
    setLocalProject(proj);
    onDraftChange((prev) => {
      const nextAssigned =
        settings.agents[proj.defaultLeadAgent]?.enabled && !prev.assignedAgents.includes(proj.defaultLeadAgent)
          ? [proj.defaultLeadAgent, ...prev.assignedAgents]
          : prev.assignedAgents;
      const nextLead = settings.agents[proj.defaultLeadAgent]?.enabled ? proj.defaultLeadAgent : prev.leadAgent;
      return {
        ...prev,
        selectedProjectId: proj.id,
        repoPath: proj.repoPath,
        workflowMode: proj.defaultWorkflowMode,
        isolationMode: proj.defaultWorkflowMode === 'parallel_split' ? 'per_agent' : 'shared',
        assignedAgents: nextAssigned,
        leadAgent: nextLead
      };
    });
  };

  const prepareAndSelectWorkspace = async (rawPath: string) => {
    const target = rawPath.trim();
    if (!target) {
      setError('请先选择或输入一个本地项目文件夹路径');
      return;
    }
    setPreparingFolder(true);
    setError(null);
    try {
      const res = await api.prepareWorkspace({
        path: target,
        autoInitGit: true,
        registerProject: true
      });
      if (res.project) {
        applyProjectDefaults(res.project);
        onDraftChange((prev) => ({ ...prev, repoPath: res.path, preparedInfo: res }));
      } else {
        setLocalProject(null);
        onDraftChange((prev) => ({
          ...prev,
          selectedProjectId: ':custom',
          repoPath: res.path,
          preparedInfo: res
        }));
      }
      onWorkspacePrepared?.(res.project, res.notice);
      setOpenDrawer('none');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreparingFolder(false);
    }
  };

  const handleBrowseNativeFolder = async () => {
    if (busy) return;
    setPickingFolder(true);
    setError(null);
    try {
      const picked = await api.pickFolder(folderInput.trim() || draft.repoPath || settings.defaultRepoPath);
      if (picked.cancelled || !picked.path) return;
      setFolderInput(picked.path);
      setPickingFolder(false);
      await prepareAndSelectWorkspace(picked.path);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPickingFolder(false);
    }
  };

  const handleChooseRegisteredProject = async (proj: ProjectWithStatus) => {
    if (busy) return;
    setError(null);
    if (proj.exists && proj.isGitRepo && proj.hasCommits !== false && proj.currentBranch !== '(no commits)') {
      applyProjectDefaults(proj);
      onDraftChange((prev) => ({ ...prev, preparedInfo: null }));
      setOpenDrawer('none');
      return;
    }
    await prepareAndSelectWorkspace(proj.repoPath);
  };

  const applyTemplate = (tpl: TaskTemplateRecord) => {
    setActiveTemplateId(tpl.id);
    const validAssigned = tpl.assignedAgents.filter((aid) => Boolean(settings.agents[aid]));
    const nextAssigned = validAssigned.length > 0 ? validAssigned : defaultEnabled;
    const nextLead = nextAssigned.includes(tpl.leadAgent) ? tpl.leadAgent : nextAssigned[0];
    const nextOverrides: TaskModelOverrides = {};
    for (const [k, v] of Object.entries(tpl.modelOverrides ?? {})) {
      if (v && settings.agents[k]) nextOverrides[k] = v;
    }
    if (Object.keys(nextOverrides).length > 0) setShowModelOverrides(true);
    onDraftChange((prev) => ({
      ...prev,
      workflowMode: tpl.workflowMode,
      isolationMode: tpl.isolationMode,
      assignedAgents: nextAssigned,
      leadAgent: nextLead,
      maxHops: tpl.maxHops,
      modelOverrides: nextOverrides,
      autoVerify: Boolean(tpl.automation?.autoVerify),
      autoCompare: Boolean(tpl.automation?.autoCompare),
      judgeAgent:
        tpl.automation?.judgeAgent && settings.agents[tpl.automation.judgeAgent] ? tpl.automation.judgeAgent : '',
      description: tpl.promptTemplate,
      title: prev.title.trim() ? prev.title : tpl.name
    }));
    setTemplateFeedback(`已套用模板「${tpl.name}」`);
  };

  const handleSaveTemplate = async () => {
    const nameTrimmed = templateName.trim();
    const promptTrimmed = draft.description.trim();
    if (!nameTrimmed) {
      setError('请填写模板名称');
      return;
    }
    if (!promptTrimmed) {
      setError('请先填写任务需求描述再存为模板');
      return;
    }
    setSavingTemplate(true);
    setError(null);
    try {
      const cleanedOverrides: TaskModelOverrides = {};
      for (const id of draft.assignedAgents) {
        const v = draft.modelOverrides[id]?.trim();
        if (v) cleanedOverrides[id] = v;
      }
      const created = await api.createTemplate({
        name: nameTrimmed,
        description: draft.title.trim() || `${draft.workflowMode} · ${draft.isolationMode}`,
        projectId: templateProjectOnly ? (activeProject?.id ?? null) : null,
        workflowMode: draft.workflowMode,
        isolationMode: draft.isolationMode,
        assignedAgents: draft.assignedAgents,
        leadAgent: draft.leadAgent,
        modelOverrides: cleanedOverrides,
        maxHops: draft.maxHops,
        promptTemplate: promptTrimmed,
        automation:
          draft.isolationMode === 'per_agent'
            ? { autoVerify: draft.autoVerify, autoCompare: draft.autoCompare, judgeAgent: draft.judgeAgent || null }
            : {}
      });
      setTemplates((prev) => [created, ...prev]);
      setActiveTemplateId(created.id);
      setTemplateName('');
      setShowSaveTemplate(false);
      setTemplateFeedback(`已保存模板「${created.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingTemplate(false);
    }
  };

  const handleDeleteTemplate = async (tpl: TaskTemplateRecord) => {
    try {
      await api.deleteTemplate(tpl.id);
      setTemplates((prev) => prev.filter((item) => item.id !== tpl.id));
      if (activeTemplateId === tpl.id) setActiveTemplateId(null);
      setTemplateFeedback(`已删除模板「${tpl.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleAgent = (id: AgentId) => {
    onDraftChange((prev) => {
      if (prev.assignedAgents.includes(id)) {
        if (prev.assignedAgents.length === 1) return prev;
        const next = prev.assignedAgents.filter((x) => x !== id);
        return {
          ...prev,
          assignedAgents: next,
          leadAgent: prev.leadAgent === id ? next[0] : prev.leadAgent
        };
      }
      return { ...prev, assignedAgents: [...prev.assignedAgents, id] };
    });
  };

  const submitTask = async () => {
    const descTrimmed = draft.description.trim();
    const titleTrimmed = draft.title.trim() || deriveTitleFromPrompt(descTrimmed);
    if (!descTrimmed) {
      setError('请先描述你要完成的编程任务或验收要求');
      return;
    }
    const targetRepo = (draft.repoPath || settings.defaultRepoPath).trim();
    if (!targetRepo) {
      setError('请先选择一个本地代码文件夹');
      setOpenDrawer('folder');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const cleanedOverrides: TaskModelOverrides = {};
      for (const id of draft.assignedAgents) {
        const v = draft.modelOverrides[id]?.trim();
        if (v) cleanedOverrides[id] = v;
      }
      await onCreate({
        projectId: activeProject?.id ?? null,
        title: titleTrimmed,
        description: descTrimmed,
        repoPath: targetRepo,
        workflowMode: draft.workflowMode,
        isolationMode: draft.isolationMode,
        assignedAgents: draft.assignedAgents,
        leadAgent: draft.leadAgent,
        modelOverrides: cleanedOverrides,
        automation:
          draft.isolationMode === 'per_agent'
            ? { autoVerify: draft.autoVerify, autoCompare: draft.autoCompare, judgeAgent: draft.judgeAgent || null }
            : { autoVerify: false, autoCompare: false, judgeAgent: null },
        maxHops: draft.maxHops,
        autoInitGit: true,
        autoStart: draft.autoStart
      });
      onDraftChange((prev) => ({ ...prev, title: '', description: '' }));
      setOpenDrawer('none');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const folderLabel =
    activeProject?.name ??
    (draft.repoPath ? draft.repoPath.split(/[\\/]/).filter(Boolean).pop() : null) ??
    '选择项目文件夹';
  const branchLabel = draft.preparedInfo?.currentBranch ?? activeProject?.currentBranch ?? null;
  const dirtyCount = draft.preparedInfo?.dirtyCount ?? activeProject?.dirtyCount ?? 0;
  const overrideCount = Object.values(draft.modelOverrides).filter(Boolean).length;
  const readyAgents = health?.agents.filter((a) => a.enabled && a.available).length ?? 0;
  const enabledAgentsCount = health?.agents.filter((a) => a.enabled).length ?? defaultEnabled.length;
  const unavailableAgents = health?.agents.filter((a) => a.enabled && !a.available) ?? [];
  const activeModeLabel =
    draft.isolationMode === 'per_agent'
      ? '独立 Worktree 赛马'
      : (MODES.find((m) => m.id === draft.workflowMode)?.short ?? '共享分支');

  return (
    <div className="flex flex-1 min-h-0 flex-col overflow-y-auto px-4 py-8 sm:px-8">
      <div className="mx-auto my-auto flex w-full max-w-[840px] flex-col gap-5">
        {/* Minimalist Scheme A Studio Greeting */}
        <div className="space-y-2 text-center">
          <div className="inline-flex items-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1 text-[11px] text-[var(--text-secondary)]">
            <span
              className="h-1.5 w-1.5 rounded-full"
              style={{ background: draft.isolationMode === 'per_agent' ? 'var(--success)' : 'var(--text-primary)' }}
            />
            <span>{draft.isolationMode === 'per_agent' ? '多分支隔离并行 · 支持 AI 裁判对比' : '统一单色工作台 · 本地多 Agent 协同'}</span>
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-[var(--text-primary)] sm:text-[28px]">
            接下来要构建什么？
          </h1>
          <p className="text-xs text-[var(--text-muted)]">
            选定本地目录（无 Git 自动初始化），输入需求即可派发；进入任务后按协作类型动态展现专属工具栏。
          </p>
        </div>

        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border px-3.5 py-2.5 text-xs"
            style={{
              borderColor: 'var(--danger-border)',
              background: 'var(--danger-soft)',
              color: 'var(--danger)'
            }}
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span className="text-[var(--text-primary)]">{error}</span>
          </div>
        )}

        {/* ==================== Centered Command Composer Card ==================== */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitTask();
          }}
          className="aw-composer overflow-hidden rounded-2xl"
        >
          {/* Optional concise title line */}
          <div className="border-b border-[var(--border-subtle)] px-4 py-2.5">
            <input
              value={draft.title}
              onChange={(e) => onDraftChange((prev) => ({ ...prev, title: e.target.value }))}
              placeholder="任务标题（选填，留空将自动从需求首行提炼）"
              className="w-full border-0 bg-transparent text-xs font-medium text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none"
            />
          </div>

          {/* Main Prompt Textarea */}
          <div className="px-4 pt-3 pb-2">
            <textarea
              rows={4}
              value={draft.description}
              onChange={(e) => onDraftChange((prev) => ({ ...prev, description: e.target.value }))}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void submitTask();
                }
              }}
              placeholder="描述目标功能、技术栈约束或验收标准……（Ctrl + Enter 立即启动）"
              className="min-h-[96px] w-full resize-none border-0 bg-transparent text-sm leading-relaxed text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none"
            />
          </div>

          {/* Prepared Notice or Project Rules Pill */}
          {(draft.preparedInfo?.notice || activeProject?.verifyCommand || activeProject?.systemPrompt) && (
            <div className="flex flex-wrap items-center gap-2 px-4 pb-2.5 text-[11px] text-[var(--text-muted)]">
              {draft.preparedInfo?.notice && (
                <span
                  className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px]"
                  style={{
                    borderColor: 'var(--success-border)',
                    background: 'var(--success-soft)',
                    color: 'var(--success)'
                  }}
                >
                  <CheckCircle2 className="h-3 w-3 shrink-0" />
                  {draft.preparedInfo.notice}
                </span>
              )}
              {activeProject?.verifyCommand && (
                <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                  <Terminal className="h-3 w-3 text-[var(--text-muted)]" />
                  验收：{activeProject.verifyCommand}
                </span>
              )}
              {activeProject?.systemPrompt && (
                <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                  <BookText className="h-3 w-3 text-[var(--text-muted)]" />
                  已绑定项目规范
                </span>
              )}
            </div>
          )}

          {/* Bottom Interactive Pills Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-3.5 py-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {/* Pill 1: Workspace Folder Picker */}
              <button
                type="button"
                disabled={busy}
                onClick={() => setOpenDrawer((d) => (d === 'folder' ? 'none' : 'folder'))}
                className={`aw-btn h-8 px-2.5 text-xs ${openDrawer === 'folder' ? 'aw-btn-active' : ''}`}
                title={draft.repoPath || '选择本地代码目录'}
              >
                <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
                <span className="max-w-[140px] truncate font-medium">{folderLabel}</span>
                {branchLabel && (
                  <span className="hidden items-center gap-0.5 rounded bg-[var(--bg-app)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)] sm:inline-flex">
                    <GitBranch className="h-2.5 w-2.5" />
                    {branchLabel}
                  </span>
                )}
                <ChevronDown className={`h-3 w-3 text-[var(--text-muted)] transition ${openDrawer === 'folder' ? 'rotate-180' : ''}`} />
              </button>

              {/* Pill 2: Quick Mode / Isolation Switch */}
              <button
                type="button"
                onClick={() => {
                  if (draft.isolationMode === 'shared') {
                    onDraftChange((prev) => ({
                      ...prev,
                      isolationMode: 'per_agent',
                      workflowMode: 'parallel_split'
                    }));
                  } else {
                    onDraftChange((prev) => ({
                      ...prev,
                      isolationMode: 'shared',
                      workflowMode: 'plan_code_review'
                    }));
                  }
                }}
                title="点击快速切换「共享分支协作」与「独立 Worktree 并行赛马」，详细模式可在右侧高级配置调整"
                className={`aw-btn h-8 px-2.5 text-xs ${
                  draft.isolationMode === 'per_agent' ? 'aw-btn-success' : ''
                }`}
              >
                {draft.isolationMode === 'per_agent' ? (
                  <Swords className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <Layers className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
                )}
                <span>{activeModeLabel}</span>
              </button>

              {/* Pill 3: Selected Agents & Full Config Drawer Toggle */}
              <button
                type="button"
                onClick={() => setOpenDrawer((d) => (d === 'config' ? 'none' : 'config'))}
                className={`aw-btn h-8 px-2.5 text-xs ${
                  openDrawer === 'config' || overrideCount > 0 ? 'aw-btn-active' : ''
                }`}
              >
                <span className="flex items-center -space-x-1">
                  {draft.assignedAgents.slice(0, 4).map((aid) => (
                    <ParticipantAvatar
                      key={aid}
                      id={aid}
                      agents={settings.agents}
                      avatars={avatars}
                      size={18}
                    />
                  ))}
                </span>
                <SlidersHorizontal className="ml-0.5 h-3 w-3 text-[var(--text-muted)]" />
                <span>配置</span>
                {overrideCount > 0 && (
                  <span className="rounded-full bg-[var(--accent)] px-1.5 font-mono text-[10px] text-[var(--accent-fg)]">
                    {overrideCount}
                  </span>
                )}
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setShowSaveTemplate((v) => !v);
                  if (!templateName && draft.title.trim()) setTemplateName(draft.title.trim().slice(0, 32));
                }}
                title="将当前配置与 Prompt 存为可复用模板"
                className="aw-btn h-8 px-2.5 text-xs text-[var(--text-secondary)]"
              >
                <BookmarkPlus className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">存模板</span>
              </button>

              <button
                type="submit"
                disabled={busy || !draft.description.trim()}
                className="aw-btn aw-btn-primary h-8 px-4 text-xs"
              >
                {submitting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <CornerDownLeft className="h-3.5 w-3.5" />
                )}
                <span>{submitting ? '创建中…' : draft.autoStart ? '启动任务' : '仅创建'}</span>
              </button>
            </div>
          </div>

          {/* ==================== Inline Drawer A: Folder Chooser & Auto-Git Init ==================== */}
          {openDrawer === 'folder' && (
            <div className="space-y-3.5 border-t border-[var(--border-subtle)] bg-[var(--bg-app)] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--text-primary)]">选择目标项目目录（无 Git 自动初始化）</span>
                <button
                  type="button"
                  onClick={onOpenProjects}
                  className="text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline"
                >
                  管理项目规则与验收命令 →
                </button>
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleBrowseNativeFolder()}
                  className="flex items-center justify-between gap-3 rounded-xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-surface)] px-3.5 py-3 text-left transition hover:bg-[var(--bg-hover)]"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span
                      className="grid h-8 w-8 shrink-0 place-items-center rounded-lg"
                      style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                    >
                      {pickingFolder || preparingFolder ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <FolderOpen className="h-4 w-4" />
                      )}
                    </span>
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-[var(--text-primary)]">
                        {pickingFolder ? '等待系统窗口选择…' : '浏览本地文件夹'}
                      </div>
                      <div className="truncate text-[10.5px] text-[var(--text-muted)]">支持新建空目录并自动 git init</div>
                    </div>
                  </div>
                  <ArrowRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                </button>

                <div className="flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                  <FolderPlus className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
                  <input
                    value={folderInput}
                    onChange={(e) => setFolderInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void prepareAndSelectWorkspace(folderInput);
                      }
                    }}
                    placeholder="输入路径（不存在则自动新建）…"
                    disabled={busy}
                    className="min-w-0 flex-1 border-0 bg-transparent font-mono text-[11px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none"
                  />
                  <button
                    type="button"
                    disabled={busy || !folderInput.trim()}
                    onClick={() => void prepareAndSelectWorkspace(folderInput)}
                    className="aw-btn aw-btn-primary h-7 shrink-0 px-2.5 text-[11px]"
                  >
                    确认
                  </button>
                </div>
              </div>

              {draft.repoPath && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-3 py-1.5 text-[11px]">
                  <span className="truncate font-mono text-[var(--text-secondary)]">当前目录：{draft.repoPath}</span>
                  {branchLabel && (
                    <span className="shrink-0 font-mono text-[10.5px] text-[var(--success)]">
                      {branchLabel}
                      {dirtyCount > 0 ? ` · ${dirtyCount} 未提交` : ''}
                    </span>
                  )}
                </div>
              )}

              {sortedProjects.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11px] text-[var(--text-muted)]">快速选择已有项目 ({sortedProjects.length})</div>
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                    {sortedProjects.map((p) => {
                      const isSelected = p.id === activeProject?.id;
                      const needsGit =
                        !p.exists || !p.isGitRepo || p.hasCommits === false || p.currentBranch === '(no commits)';
                      return (
                        <button
                          key={p.id}
                          type="button"
                          disabled={busy}
                          onClick={() => void handleChooseRegisteredProject(p)}
                          className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left transition ${
                            isSelected
                              ? 'border-[var(--border-strong)] bg-[var(--bg-active)]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="truncate text-xs font-medium text-[var(--text-primary)]">{p.name}</div>
                            <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">{p.repoPath}</div>
                          </div>
                          <span
                            className="shrink-0 rounded-full border px-1.5 py-0.5 font-mono text-[10px]"
                            style={
                              needsGit
                                ? { borderColor: 'var(--warning-border)', background: 'var(--warning-soft)', color: 'var(--warning)' }
                                : { borderColor: 'var(--border-subtle)', background: 'var(--bg-app)', color: 'var(--text-secondary)' }
                            }
                          >
                            {needsGit ? '自动 Git' : p.currentBranch}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ==================== Inline Drawer B: Full Task & Agent Configuration ==================== */}
          {openDrawer === 'config' && (
            <div className="space-y-4 border-t border-[var(--border-subtle)] bg-[var(--bg-app)] p-4">
              {/* Workflow Mode */}
              <div>
                <label className="mb-1.5 block text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  协作模式
                </label>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {MODES.map((m) => {
                    const active = draft.workflowMode === m.id;
                    return (
                      <button
                        type="button"
                        key={m.id}
                        onClick={() =>
                          onDraftChange((prev) => ({
                            ...prev,
                            workflowMode: m.id,
                            isolationMode: m.id === 'parallel_split' ? 'per_agent' : prev.isolationMode
                          }))
                        }
                        className={`rounded-xl border p-2.5 text-left transition ${
                          active
                            ? 'border-[var(--border-strong)] bg-[var(--bg-active)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                        }`}
                      >
                        <div className="text-xs font-semibold text-[var(--text-primary)]">{m.label}</div>
                        <div className="mt-0.5 text-[10.5px] leading-relaxed text-[var(--text-muted)]">{m.desc}</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Isolation Mode */}
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    工作树隔离方式
                  </label>
                  <span className="text-[10.5px] text-[var(--text-muted)]">决定进入任务后显示共享工具还是赛马工具</span>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <button
                    type="button"
                    onClick={() => onDraftChange((prev) => ({ ...prev, isolationMode: 'shared' }))}
                    className={`rounded-xl border p-2.5 text-left transition ${
                      draft.isolationMode === 'shared'
                        ? 'border-[var(--border-strong)] bg-[var(--bg-active)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                    }`}
                  >
                    <div className="text-xs font-semibold text-[var(--text-primary)]">共享分支（接力协作）</div>
                    <div className="mt-0.5 text-[10.5px] text-[var(--text-muted)]">
                      所有 Agent 共享同一任务分支；不显示赛马功能，界面极简聚焦。
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onDraftChange((prev) => ({ ...prev, isolationMode: 'per_agent' }))}
                    className={`rounded-xl border p-2.5 text-left transition ${
                      draft.isolationMode === 'per_agent'
                        ? 'border-[var(--success-border)] bg-[var(--success-soft)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                    }`}
                  >
                    <div className="text-xs font-semibold text-[var(--text-primary)]">按 Agent 独立 Worktree（并行赛马）</div>
                    <div className="mt-0.5 text-[10.5px] text-[var(--text-muted)]">
                      每位 Agent 独占一条分支，自动解锁右侧「赛马」面板与 AI 裁判对比。
                    </div>
                  </button>
                </div>

                {/* Parallel Auto-Pipeline — STRICTLY ONLY for per_agent */}
                {draft.isolationMode === 'per_agent' && (
                  <div className="mt-2.5 space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                      <Zap className="h-3.5 w-3.5 text-[var(--warning)]" />
                      并行全自动流水线（可选）
                    </div>
                    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-[var(--text-secondary)]">
                      <label className="flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={draft.autoVerify}
                          onChange={(e) => onDraftChange((prev) => ({ ...prev, autoVerify: e.target.checked }))}
                          className="accent-[var(--accent)]"
                        />
                        全员完成后自动跑各分支验收
                      </label>
                      <label className="flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={draft.autoCompare}
                          onChange={(e) => onDraftChange((prev) => ({ ...prev, autoCompare: e.target.checked }))}
                          className="accent-[var(--accent)]"
                        />
                        自动发起 AI 对比评审（≥2 活跃分支）
                      </label>
                    </div>
                    {draft.autoCompare && (
                      <div className="flex flex-wrap items-center gap-2 pt-0.5">
                        <span className="text-[11px] text-[var(--text-muted)]">指定裁判 Agent：</span>
                        <select
                          value={draft.judgeAgent}
                          onChange={(e) =>
                            onDraftChange((prev) => ({ ...prev, judgeAgent: e.target.value as AgentId | '' }))
                          }
                          className="aw-input h-7 px-2 text-[11.5px]"
                        >
                          <option value="">自动选择未参赛且已启用的 Agent</option>
                          {defaultEnabled.map((aid) => (
                            <option key={aid} value={aid}>
                              {settings.agents[aid]?.name ?? aid}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Agents + Lead + MaxHops + AutoStart */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label className="mb-1.5 block text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    参与 Agent（多选）
                  </label>
                  <div className="space-y-1.5">
                    {allAgents.map((a) => {
                      const active = draft.assignedAgents.includes(a.id);
                      return (
                        <button
                          type="button"
                          key={a.id}
                          onClick={() => toggleAgent(a.id)}
                          className={`flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition ${
                            active
                              ? 'border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:border-[var(--border-strong)]'
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-2 font-medium">
                            <ParticipantAvatar id={a.id} agents={settings.agents} avatars={avatars} size={22} />
                            <span className="truncate">{a.name}</span>
                            {!a.enabled && <span className="text-[10px] text-[var(--warning)]">(已停用)</span>}
                          </span>
                          <span className="max-w-[120px] shrink-0 truncate text-[10.5px] text-[var(--text-muted)]">
                            {a.role}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-3.5">
                  <div>
                    <label className="mb-1.5 block text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      {draft.isolationMode === 'per_agent' && draft.assignedAgents.length > 1
                        ? '默认主责 Agent（并行将同时启动已选）'
                        : '首棒负责 Agent (Lead)'}
                    </label>
                    <select
                      value={draft.leadAgent}
                      onChange={(e) => onDraftChange((prev) => ({ ...prev, leadAgent: e.target.value as AgentId }))}
                      className="aw-input w-full px-3 py-1.5 text-xs"
                    >
                      {draft.assignedAgents.map((id) => (
                        <option key={id} value={id}>
                          {getParticipantMeta(id, settings.agents).label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="mb-1 flex items-center justify-between text-xs text-[var(--text-secondary)]">
                      <span>防死循环熔断上限</span>
                      <span className="font-mono font-semibold text-[var(--text-primary)]">{draft.maxHops} 轮</span>
                    </label>
                    <input
                      type="range"
                      min={2}
                      max={16}
                      value={draft.maxHops}
                      onChange={(e) => onDraftChange((prev) => ({ ...prev, maxHops: Number(e.target.value) }))}
                      className="w-full accent-[var(--accent)]"
                    />
                  </div>

                  <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={draft.autoStart}
                      onChange={(e) => onDraftChange((prev) => ({ ...prev, autoStart: e.target.checked }))}
                      className="accent-[var(--accent)]"
                    />
                    {draft.isolationMode === 'per_agent' && draft.assignedAgents.length > 1
                      ? '创建后立即并行启动全部已选 Agent'
                      : '创建后立即启动首棒 Agent'}
                  </label>
                </div>
              </div>

              {/* Per-Agent Task Model Overrides */}
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <button
                  type="button"
                  onClick={() => setShowModelOverrides((v) => !v)}
                  className="flex w-full items-center justify-between text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <span className="flex items-center gap-1.5">
                    <SlidersHorizontal className="h-3.5 w-3.5" />
                    任务级角色模型覆盖（不影响全局默认）
                  </span>
                  <span className="text-[11px] text-[var(--text-muted)]">
                    {overrideCount > 0 ? `已覆盖 ${overrideCount} 个` : showModelOverrides ? '收起' : '展开'}
                  </span>
                </button>
                {showModelOverrides && (
                  <div className="mt-2.5 grid grid-cols-1 gap-2.5 border-t border-[var(--border-subtle)] pt-2.5 sm:grid-cols-3">
                    {draft.assignedAgents.map((id) => {
                      const globalModel = settings.agents[id]?.model ?? agentRuntime?.[id]?.defaultModel ?? '配置默认';
                      const options = agentRuntime?.[id]?.models ?? [];
                      return (
                        <div key={id}>
                          <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                            {settings.agents[id]?.name ?? id}
                          </label>
                          <select
                            value={draft.modelOverrides[id] ?? ''}
                            onChange={(e) =>
                              onDraftChange((prev) => ({
                                ...prev,
                                modelOverrides: { ...prev.modelOverrides, [id]: e.target.value || null }
                              }))
                            }
                            className="aw-input w-full px-2 py-1.5 text-[11px]"
                          >
                            <option value="">跟随全局 ({globalModel})</option>
                            {options.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.label === m.id ? m.id : `${m.label} · ${m.id}`}
                              </option>
                            ))}
                          </select>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Save as Template Inline Panel */}
          {showSaveTemplate && (
            <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-app)] px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  value={templateName}
                  onChange={(e) => setTemplateName(e.target.value)}
                  placeholder="输入模板名称，例如：前后端接口契约开发"
                  className="aw-input min-w-[200px] flex-1 px-2.5 py-1.5 text-xs"
                />
                {activeProject && (
                  <label className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={templateProjectOnly}
                      onChange={(e) => setTemplateProjectOnly(e.target.checked)}
                      className="accent-[var(--accent)]"
                    />
                    仅「{activeProject.name}」可见
                  </label>
                )}
                <button
                  type="button"
                  disabled={savingTemplate}
                  onClick={() => void handleSaveTemplate()}
                  className="aw-btn aw-btn-primary px-3 py-1.5 text-xs"
                >
                  {savingTemplate ? '保存中…' : '保存模板'}
                </button>
                <button
                  type="button"
                  disabled={savingTemplate}
                  onClick={() => setShowSaveTemplate(false)}
                  className="aw-btn px-2.5 py-1.5 text-xs"
                >
                  取消
                </button>
              </div>
            </div>
          )}
        </form>

        {/* ==================== Quick Templates Row ==================== */}
        {templates.length > 0 && (
          <div className="space-y-2">
            <div className="flex items-center justify-between px-1 text-[11px]">
              <span className="flex items-center gap-1.5 text-[var(--text-muted)]">
                <Sparkles className="h-3 w-3" />
                快捷任务模板
              </span>
              {templateFeedback && <span className="text-[var(--success)]">{templateFeedback}</span>}
            </div>
            <div className="flex flex-wrap justify-center gap-1.5 sm:justify-start">
              {templates.map((tpl) => {
                const selected = activeTemplateId === tpl.id;
                return (
                  <div
                    key={tpl.id}
                    className={`inline-flex items-center rounded-full border text-[11.5px] transition ${
                      selected
                        ? 'border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => applyTemplate(tpl)}
                      title={tpl.description || tpl.name}
                      className="inline-flex items-center gap-1.5 px-3 py-1"
                    >
                      <span>{tpl.name}</span>
                      {tpl.isolationMode === 'per_agent' && (
                        <span className="rounded bg-[var(--bg-app)] px-1 font-mono text-[9.5px] text-[var(--text-muted)]">
                          赛马
                        </span>
                      )}
                      {tpl.projectId && (
                        <span className="rounded bg-[var(--bg-app)] px-1 text-[9.5px] text-[var(--text-muted)]">项目</span>
                      )}
                    </button>
                    {!tpl.isBuiltin && (
                      <button
                        type="button"
                        onClick={() => void handleDeleteTemplate(tpl)}
                        title={`删除模板「${tpl.name}」`}
                        aria-label={`删除模板 ${tpl.name}`}
                        className="mr-1 rounded-full p-1 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
                      >
                        <Trash2 className="h-2.5 w-2.5" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* ==================== Quiet Ambient Status Strip ==================== */}
        <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 pt-1 text-[11px] text-[var(--text-muted)]">
          <button
            type="button"
            onClick={onOpenQuota}
            className="inline-flex items-center gap-1.5 hover:text-[var(--text-primary)] transition"
          >
            <span
              className="h-1.5 w-1.5 rounded-full"
              style={{ background: readyAgents > 0 ? 'var(--success)' : 'var(--warning)' }}
            />
            <span>
              {readyAgents}/{enabledAgentsCount} 个已启用 Agent 就绪
            </span>
          </button>
          <span className="opacity-30">·</span>
          <button
            type="button"
            onClick={onOpenBilling}
            className="inline-flex items-center gap-1 hover:text-[var(--text-primary)] transition font-mono tabular-nums"
          >
            <span>今日消耗：{formatMoney(budgetStatus?.dailyCostCny ?? 0, 'CNY')}</span>
            {budgetStatus?.enabled && budgetStatus.dailyMaxCostCny != null && (
              <span>/ {formatMoney(budgetStatus.dailyMaxCostCny, 'CNY')}</span>
            )}
          </button>
          <span className="opacity-30">·</span>
          <span>按 Ctrl + K 快速跳转任务或设置</span>
        </div>

        {unavailableAgents.length > 0 && (
          <div
            className="rounded-xl border px-3.5 py-2.5 text-[11px]"
            style={{
              borderColor: 'var(--warning-border)',
              background: 'var(--warning-soft)',
              color: 'var(--warning)'
            }}
          >
            <span className="font-semibold">检测到未就绪 CLI：</span>
            {unavailableAgents.map((a) => (
              <span key={a.id} className="ml-2 text-[var(--text-primary)]">
                <b>{a.name}</b>（{a.hint}）
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
