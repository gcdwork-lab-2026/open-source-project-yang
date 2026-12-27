import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  BellOff,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Command,
  FileCode2,
  FolderGit2,
  GitBranch,
  GitMerge,
  LayoutDashboard,
  Layers,
  Lock,
  Menu,
  Moon,
  PanelRightClose,
  Play,
  Plus,
  Power,
  ReceiptText,
  RefreshCw,
  Scale,
  Search,
  Send,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Sun,
  Swords,
  Terminal,
  Trash2,
  Wifi,
  WifiOff,
  X,
  XCircle
} from 'lucide-react';
import { getAllAgentIds, getEnabledAgentIds, getParticipantMeta } from './agentMeta';
import { api, connectEventStream } from './api';
import { ConfirmModal, DirectDispatchModal, type ConfirmDialogState } from './components/ActionModals';
import { AgentOverview } from './components/AgentOverview';
import { ApprovalCard } from './components/ApprovalCard';
import { BillingPage, formatDuration, formatMoney, formatTokens } from './components/BillingPage';
import { CommandPalette } from './components/CommandPalette';
import { DiffViewer, parseUnifiedDiff } from './components/DiffViewer';
import { createInitialHomeDraft, HomeComposer, type HomeComposerDraft } from './components/HomeComposer';
import { MarkdownView } from './components/MarkdownView';
import { ParallelArenaPanel } from './components/ParallelArenaPanel';
import { ParticipantAvatar } from './components/ParticipantAvatar';
import { ProjectsModal } from './components/ProjectsModal';
import { RunLogsPane, selectLogRun } from './components/RunLogsPane';
import { SettingsDrawer } from './components/SettingsDrawer';
import {
  createDiffCommentId,
  formatDiffReviewBundle,
  getDiffCommentsStorageKey,
  loadDiffComments,
  remainingDiffComments,
  saveDiffComments,
  type DiffReviewComment
} from './diffReview';
import type {
  AgentId,
  AgentRuntimeInfo,
  ArtifactRecord,
  BillingRunQuery,
  BillingSummaryResponse,
  BudgetUsageSnapshot,
  DiffReport,
  HealthResponse,
  ParticipantId,
  ProjectWithStatus,
  RunLogEntry,
  RunRecord,
  ServerEvent,
  TaskDetailResponse,
  TaskRecord,
  TaskStatus,
  WorkbenchSettings
} from './types';

type ThemeMode = 'dark' | 'light';
type RightPanelKey = 'arena' | 'diff' | 'logs' | 'blackboard' | 'config';

const STATUS_META: Record<TaskStatus, { label: string; fg: string; bg: string; border: string }> = {
  queued: { label: '排队中', fg: 'var(--text-secondary)', bg: 'var(--bg-hover)', border: 'var(--border-subtle)' },
  in_progress: { label: '执行中', fg: 'var(--info)', bg: 'var(--info-soft)', border: 'var(--info-border)' },
  waiting_approval: { label: '待审批', fg: 'var(--warning)', bg: 'var(--warning-soft)', border: 'var(--warning-border)' },
  ready_for_merge: { label: '待合并', fg: 'var(--success)', bg: 'var(--success-soft)', border: 'var(--success-border)' },
  done: { label: '已完成', fg: 'var(--text-muted)', bg: 'var(--bg-hover)', border: 'var(--border-subtle)' },
  blocked: { label: '已阻塞', fg: 'var(--warning)', bg: 'var(--warning-soft)', border: 'var(--warning-border)' },
  halted: { label: '已熔断', fg: 'var(--danger)', bg: 'var(--danger-soft)', border: 'var(--danger-border)' }
};

function readInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem('gcdwork:theme') ?? window.localStorage.getItem('aiwork:theme');
    return saved === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

function summarizeAgentQuota(runtime?: AgentRuntimeInfo): { label: string; percent: number | null } {
  const first = runtime?.quota?.metrics[0];
  if (!first) return { label: '--', percent: null };
  if (first.remainingPercent != null) {
    return { label: `${Math.round(first.remainingPercent)}%`, percent: first.remainingPercent };
  }
  return { label: first.value, percent: null };
}

export default function App() {
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [settings, setSettings] = useState<WorkbenchSettings | null>(null);
  const [avatars, setAvatars] = useState<Record<string, string>>({});
  const [agentRuntime, setAgentRuntime] = useState<Record<AgentId, AgentRuntimeInfo> | null>(null);
  const [quotaFailed, setQuotaFailed] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);

  const [projects, setProjects] = useState<ProjectWithStatus[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [taskSearch, setTaskSearch] = useState('');
  const [hideDone, setHideDone] = useState(false);

  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  // UI v3: start on Home Composer (selectedTaskId === null)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [taskDetail, setDetail] = useState<TaskDetailResponse | null>(null);
  const detail = taskDetail?.task.id === selectedTaskId ? taskDetail : null;
  const [detailError, setDetailError] = useState<{ taskId: string; message: string } | null>(null);

  // Home Composer persistent draft
  const [homeDraft, setHomeDraft] = useState<HomeComposerDraft | null>(null);

  // Right-anchored contextual slide-out panel
  const [openPanel, setOpenPanel] = useState<RightPanelKey | null>(null);
  const [logAgentFilter, setLogAgentFilter] = useState<'all' | AgentId>('all');
  const [pinnedRunId, setPinnedRunId] = useState<string | null>(null);
  const loadingRuns = useRef<Map<string, RunRecord> | null>(null);

  const [taskDiff, setTaskDiff] = useState<{
    taskId: string;
    agentId?: AgentId;
    report: DiffReport | null;
    error?: string;
    loading: boolean;
  } | null>(null);
  const [diffViewMode, setDiffViewMode] = useState<'unified' | 'split'>('unified');
  const [focusDiffFile, setFocusDiffFile] = useState<string | null>(null);

  // Overlays, popovers & modals
  const [showQuotaPopover, setShowQuotaPopover] = useState(false);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [showProjects, setShowProjects] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsFocusSection, setSettingsFocusSection] = useState<'avatars' | null>(null);
  const [showDirectDispatch, setShowDirectDispatch] = useState(false);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);

  const [shuttingDown, setShuttingDown] = useState(false);
  const [serverStopped, setServerStopped] = useState(false);
  const [activePage, setActivePage] = useState<'workbench' | 'billing'>(() =>
    window.location.hash === '#billing' ? 'billing' : 'workbench'
  );
  const [billingRange, setBillingRange] = useState<'today' | '7d' | 'all'>('all');
  const [billingRunQuery, setBillingRunQuery] = useState<BillingRunQuery>({});
  const [billingSummary, setBillingSummary] = useState<BillingSummaryResponse | null>(null);
  const [budgetStatus, setBudgetStatus] = useState<BudgetUsageSnapshot | null>(null);
  const [billingLoading, setBillingLoading] = useState(false);

  // Chat composer & task action state
  const [targetAgent, setTargetAgent] = useState<ParticipantId>('codex');
  const [messageText, setMessageText] = useState('');
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [verifyCommandInput, setVerifyCommandInput] = useState('');
  const [verifyingTaskId, setVerifyingTaskId] = useState<string | null>(null);
  const [showVerifyOutput, setShowVerifyOutput] = useState(false);
  const [selectedDiffAgent, setSelectedDiffAgent] = useState<AgentId | null>(null);
  const [judgeAgent, setJudgeAgent] = useState<AgentId>('antigravity');
  const [comparingTaskId, setComparingTaskId] = useState<string | null>(null);
  const [diffDraft, setDiffDraft] = useState<{ key: string; comments: DiffReviewComment[] }>({ key: '', comments: [] });
  const [diffReviewTargetAgent, setDiffReviewTargetAgent] = useState<AgentId | null>(null);
  const [sendingDiffComments, setSendingDiffComments] = useState(false);
  const [desktopNotify, setDesktopNotify] = useState<boolean>(() => {
    try {
      const saved =
        window.localStorage.getItem('gcdwork:desktop-notify') ?? window.localStorage.getItem('aiwork:desktop-notify');
      if (saved === '1') return typeof Notification !== 'undefined' && Notification.permission === 'granted';
      if (saved === '0') return false;
      return typeof Notification !== 'undefined' && Notification.permission === 'granted';
    } catch {
      return false;
    }
  });
  const [newArtTitle, setNewArtTitle] = useState('');
  const [newArtKind, setNewArtKind] = useState<ArtifactRecord['kind']>('spec');
  const [newArtContent, setNewArtContent] = useState('');
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const quotaPopoverRef = useRef<HTMLDivElement>(null);
  const liveLogListeners = useRef(new Set<(entry: RunLogEntry) => void>());
  const registerLogListener = useCallback((listener: (entry: RunLogEntry) => void) => {
    liveLogListeners.current.add(listener);
    return () => {
      liveLogListeners.current.delete(listener);
    };
  }, []);
  const runtimePending = useRef(false);
  const diffRequest = useRef<AbortController | null>(null);
  const displayedDiffKey = useRef<string | null>(null);
  const billingRequest = useRef<AbortController | null>(null);
  const taskStatusRef = useRef<Map<string, TaskStatus>>(new Map());
  const desktopNotifyRef = useRef(desktopNotify);
  desktopNotifyRef.current = desktopNotify;
  const [loadingOlder, setLoadingOlder] = useState<string | null>(null);
  const serverEventHandler = useRef<(event: ServerEvent) => void>(() => {});

  // Sync theme attribute to <html>
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      window.localStorage.setItem('gcdwork:theme', theme);
    } catch {}
  }, [theme]);

  // Initialize Home Composer draft once settings arrive
  useEffect(() => {
    if (settings && !homeDraft) {
      setHomeDraft(createInitialHomeDraft(settings, projects, selectedProjectId));
    }
  }, [settings, projects, selectedProjectId, homeDraft]);

  // Close quota popover on outside click or Escape
  useEffect(() => {
    if (!showQuotaPopover) return;
    const onClick = (e: MouseEvent) => {
      if (quotaPopoverRef.current && !quotaPopoverRef.current.contains(e.target as Node)) {
        setShowQuotaPopover(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowQuotaPopover(false);
    };
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [showQuotaPopover]);

  const openHomeComposer = useCallback(() => {
    setSelectedTaskId(null);
    setOpenPanel(null);
    setActivePage('workbench');
    window.history.replaceState(null, '', '#workbench');
    setMobileSidebarOpen(false);
  }, []);

  // Global keyboard shortcuts: Ctrl+K (Command Palette), N (Home Composer), Esc (close right panel)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setShowCommandPalette((v) => !v);
        return;
      }
      if (
        e.key === 'Escape' &&
        openPanel &&
        !showCommandPalette &&
        !showProjects &&
        !showSettings &&
        !showDirectDispatch &&
        !confirmDialog &&
        !showQuotaPopover
      ) {
        setOpenPanel(null);
        return;
      }
      if (e.key !== 'n' && e.key !== 'N') return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (showCommandPalette || showProjects || showSettings || showDirectDispatch || confirmDialog) return;
      e.preventDefault();
      openHomeComposer();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    openPanel,
    showCommandPalette,
    showProjects,
    showSettings,
    showDirectDispatch,
    confirmDialog,
    showQuotaPopover,
    openHomeComposer
  ]);

  const notify = useCallback((kind: 'ok' | 'err', text: string) => {
    setToast({ kind, text });
    window.setTimeout(() => {
      setToast((cur) => (cur?.text === text ? null : cur));
    }, 3500);
  }, []);

  const toggleTheme = () => {
    const next: ThemeMode = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    notify('ok', next === 'dark' ? '已切换至 Obsidian 炭黑主题' : '已切换至 Swiss 冷白主题');
  };

  const openAvatarSettings = useCallback(() => {
    setSettingsFocusSection('avatars');
    setShowSettings(true);
  }, []);

  const toggleDesktopNotify = async () => {
    if (typeof Notification === 'undefined') {
      notify('err', '当前浏览器不支持桌面通知。');
      return;
    }
    if (desktopNotify) {
      setDesktopNotify(false);
      try {
        window.localStorage.setItem('gcdwork:desktop-notify', '0');
      } catch {}
      notify('ok', '已关闭桌面通知提醒');
      return;
    }
    let perm = Notification.permission;
    if (perm === 'default') {
      perm = await Notification.requestPermission();
    }
    if (perm === 'granted') {
      setDesktopNotify(true);
      try {
        window.localStorage.setItem('gcdwork:desktop-notify', '1');
      } catch {}
      notify('ok', '已开启桌面通知（审批、熔断与待合并时自动提醒）');
    } else {
      notify('err', '浏览器拒绝了桌面通知权限，请在地址栏权限设置中允许通知。');
    }
  };

  const fireDesktopAlert = useCallback((task: TaskRecord, heading: string, body: string) => {
    if (!desktopNotifyRef.current || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    try {
      const n = new Notification(heading, {
        body: body.slice(0, 180),
        tag: `gcdwork-${task.id}-${task.status}`
      });
      n.onclick = () => {
        window.focus();
        setSelectedTaskId(task.id);
        setActivePage('workbench');
        window.history.replaceState(null, '', '#workbench');
        n.close();
      };
    } catch {
      // Non-fatal
    }
  }, []);

  const refreshProjects = useCallback(async () => {
    try {
      setProjects(await api.listProjects());
    } catch {
      // Non-fatal
    }
  }, []);

  const refreshTopState = async () => {
    try {
      const [h, s, t, p, av] = await Promise.all([
        api.getHealth(),
        api.getSettings(),
        api.listTasks(),
        api.listProjects(),
        api.listAvatars().catch(() => ({} as Record<string, string>))
      ]);
      setHealth(h);
      setSettings(s);
      setTasks(t);
      setProjects(p);
      setAvatars(av);
      const nextMap = new Map<string, TaskStatus>();
      for (const item of t) nextMap.set(item.id, item.status);
      taskStatusRef.current = nextMap;
    } catch (err) {
      notify('err', `无法连接中控后端：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const refreshRuntime = useCallback(async (force = false) => {
    if (runtimePending.current) return;
    runtimePending.current = true;
    try {
      setAgentRuntime(await api.getAgentRuntime(force));
      setQuotaFailed(false);
    } catch {
      setQuotaFailed(true);
    } finally {
      runtimePending.current = false;
    }
  }, []);

  useEffect(() => {
    void refreshTopState();
  }, []);

  useEffect(() => {
    void refreshRuntime();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshRuntime();
    }, 30_000);
    const onVisibilityChange = () => {
      if (!document.hidden) void refreshRuntime();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [refreshRuntime]);

  // Task switch resets task-scoped states cleanly
  useEffect(() => {
    setDetail(null);
    setDetailError(null);
    setPinnedRunId(null);
    setLogAgentFilter('all');
    setMessageText('');
    setVerifyCommandInput('');
    setShowVerifyOutput(false);
    setSelectedDiffAgent(null);
    setFocusDiffFile(null);
    setNewArtTitle('');
    setNewArtContent('');
    if (!selectedTaskId) {
      setOpenPanel(null);
      return;
    }
    const controller = new AbortController();
    const duringLoad = new Map<string, RunRecord>();
    loadingRuns.current = duringLoad;
    void api
      .getTaskDetail(selectedTaskId, controller.signal)
      .then((d) => {
        if (controller.signal.aborted || d.task.id !== selectedTaskId) return;
        const runs = new Map(d.runs.map((run) => [run.id, run]));
        for (const [id, run] of duringLoad) runs.set(id, run);
        loadingRuns.current = null;
        setDetail({ ...d, runs: [...runs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)) });
        setTargetAgent(d.task.leadAgent);
        // Never leave 'arena' open if switching to a shared-branch task!
        setOpenPanel((cur) => (cur === 'arena' && d.task.isolationMode !== 'per_agent' ? null : cur));
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          loadingRuns.current = null;
          setDetailError({ taskId: selectedTaskId, message: err instanceof Error ? err.message : String(err) });
        }
      });
    return () => {
      controller.abort();
      loadingRuns.current = null;
    };
  }, [selectedTaskId]);

  const activeTaskProject = useMemo(() => {
    if (!detail) return null;
    return (
      (detail.task.projectId ? projects.find((p) => p.id === detail.task.projectId) : null) ??
      projects.find((p) => p.repoPath.toLowerCase() === detail.task.repoPath.toLowerCase()) ??
      null
    );
  }, [detail, projects]);

  useEffect(() => {
    if (!detail) return;
    const defaultCmd = detail.task.lastVerification?.command ?? activeTaskProject?.verifyCommand ?? '';
    setVerifyCommandInput((prev) => (prev ? prev : defaultCmd));
  }, [detail?.task.id, activeTaskProject?.verifyCommand, detail?.task.lastVerification?.command]);

  const refreshBilling = useCallback(async () => {
    billingRequest.current?.abort();
    const controller = new AbortController();
    billingRequest.current = controller;
    setBillingLoading(true);
    try {
      const [summary, budget] = await Promise.all([
        api.getBillingSummary(billingRange, billingRunQuery, controller.signal),
        api.getBudgetStatus().catch(() => null)
      ]);
      if (!controller.signal.aborted) {
        setBillingSummary(summary);
        if (budget) setBudgetStatus(budget);
      }
    } catch {
      // Non-fatal
    } finally {
      if (!controller.signal.aborted) setBillingLoading(false);
    }
  }, [billingRange, billingRunQuery]);

  useEffect(() => {
    void refreshBilling();
    return () => billingRequest.current?.abort();
  }, [refreshBilling]);

  const switchPage = (page: 'workbench' | 'billing') => {
    setActivePage(page);
    window.history.replaceState(null, '', page === 'billing' ? '#billing' : '#workbench');
    if (page === 'billing') {
      void refreshBilling();
    }
  };

  const allAgentIds = useMemo(() => getAllAgentIds(settings?.agents), [settings?.agents]);
  const enabledAgentIds = useMemo(() => getEnabledAgentIds(settings?.agents), [settings?.agents]);
  const metaOf = useCallback(
    (id: ParticipantId) => getParticipantMeta(id, settings?.agents),
    [settings?.agents]
  );

  // Per-AI filter & auto-follow for Run Logs panel
  const logAgentTabs = useMemo(() => {
    if (!detail) return [];
    const counts = new Map<AgentId, { count: number; running: boolean }>();
    for (const r of detail.runs) {
      const prev = counts.get(r.agentId) ?? { count: 0, running: false };
      counts.set(r.agentId, { count: prev.count + 1, running: prev.running || r.status === 'running' });
    }
    const orderedIds = Array.from(new Set([...detail.task.assignedAgents, ...counts.keys()])).filter((id) =>
      counts.has(id)
    );
    return orderedIds.map((id) => ({
      id,
      count: counts.get(id)?.count ?? 0,
      running: counts.get(id)?.running ?? false
    }));
  }, [detail]);

  const filteredRuns = useMemo(() => {
    const runs = detail?.runs ?? [];
    if (logAgentFilter === 'all') return runs;
    return runs.filter((r) => r.agentId === logAgentFilter);
  }, [detail?.runs, logAgentFilter]);

  const selectedRun = selectLogRun(filteredRuns, pinnedRunId);
  const anyRunRunning = useMemo(() => (detail?.runs ?? []).some((r) => r.status === 'running'), [detail?.runs]);

  const perAgentWorkspaces = useMemo(() => {
    if (!detail || detail.task.isolationMode !== 'per_agent') return [];
    const order = Array.from(
      new Set([...detail.task.assignedAgents, ...allAgentIds, ...Object.keys(detail.task.agentWorkspaces ?? {})])
    );
    return order
      .map((aid) => detail.task.agentWorkspaces?.[aid])
      .filter((ws): ws is NonNullable<typeof ws> => Boolean(ws));
  }, [detail, allAgentIds]);

  const activePerAgentWorkspaces = useMemo(
    () => perAgentWorkspaces.filter((ws) => ws.status === 'active'),
    [perAgentWorkspaces]
  );

  const effectiveDiffAgent: AgentId | undefined = useMemo(() => {
    if (!detail || detail.task.isolationMode !== 'per_agent') return undefined;
    if (selectedDiffAgent && detail.task.agentWorkspaces?.[selectedDiffAgent]) return selectedDiffAgent;
    return activePerAgentWorkspaces[0]?.agentId ?? perAgentWorkspaces[0]?.agentId ?? detail.task.assignedAgents[0];
  }, [detail, selectedDiffAgent, activePerAgentWorkspaces, perAgentWorkspaces]);

  const currentDiff = taskDiff?.taskId === selectedTaskId && taskDiff?.agentId === effectiveDiffAgent ? taskDiff : null;
  const diff = currentDiff?.report ?? null;
  const diffLoading = currentDiff?.loading ?? false;
  const draftKey = detail ? getDiffCommentsStorageKey(detail.task.id, effectiveDiffAgent) : '';
  const diffComments = diffDraft.key === draftKey ? diffDraft.comments : [];
  const setDiffComments = useCallback(
    (comments: DiffReviewComment[]) => {
      setDiffDraft({ key: draftKey, comments });
    },
    [draftKey]
  );

  const currentWorkspace = useMemo(() => {
    if (!detail || detail.task.isolationMode !== 'per_agent' || !effectiveDiffAgent) return null;
    return detail.task.agentWorkspaces?.[effectiveDiffAgent] ?? null;
  }, [detail, effectiveDiffAgent]);

  const currentVerification =
    detail?.task.isolationMode === 'per_agent'
      ? (currentWorkspace?.lastVerification ?? null)
      : (detail?.task.lastVerification ?? null);

  useEffect(() => {
    if (!detail || detail.task.isolationMode !== 'per_agent') return;
    const candidates = activePerAgentWorkspaces.map((ws) => ws.agentId);
    const judgePool = Array.from(new Set(['antigravity', 'codex', 'claude', 'deepseek', ...allAgentIds]));
    const nonCompetitor = judgePool.find((aid) => !candidates.includes(aid) && settings?.agents[aid]?.enabled);
    if (nonCompetitor) setJudgeAgent(nonCompetitor);
  }, [detail?.task.id, activePerAgentWorkspaces.map((w) => w.agentId).join(','), settings, allAgentIds]);

  useEffect(() => {
    if (!detail?.task.id) {
      setDiffComments([]);
      return;
    }
    setDiffComments(loadDiffComments(detail.task.id, effectiveDiffAgent ?? null));
    if (detail.task.isolationMode === 'per_agent' && effectiveDiffAgent) {
      setDiffReviewTargetAgent(effectiveDiffAgent);
    } else {
      setDiffReviewTargetAgent(detail.task.leadAgent);
    }
  }, [detail?.task.id, detail?.task.isolationMode, detail?.task.leadAgent, effectiveDiffAgent, setDiffComments]);

  const diffReviewTargetOptions = useMemo(() => {
    if (!detail) return [];
    const ids =
      detail.task.isolationMode === 'per_agent' && effectiveDiffAgent
        ? [effectiveDiffAgent]
        : Array.from(new Set([detail.task.leadAgent, ...detail.task.assignedAgents, ...enabledAgentIds])).filter(
            (aid) => settings?.agents[aid]?.enabled ?? true
          );
    return ids.map((id) => {
      const m = metaOf(id);
      return { id, label: m.label, color: m.color };
    });
  }, [detail, effectiveDiffAgent, enabledAgentIds, settings?.agents, metaOf]);

  const handleAddDiffComment = useCallback(
    (draft: Omit<DiffReviewComment, 'id'>) => {
      if (!detail) return;
      const next: DiffReviewComment[] = [...diffComments, { ...draft, id: createDiffCommentId() }];
      setDiffComments(next);
      saveDiffComments(detail.task.id, effectiveDiffAgent ?? null, next);
    },
    [detail, diffComments, effectiveDiffAgent, setDiffComments]
  );

  const handleUpdateDiffComment = useCallback(
    (id: string, comment: string) => {
      if (!detail) return;
      const next = diffComments.map((c) => (c.id === id ? { ...c, comment } : c));
      setDiffComments(next);
      saveDiffComments(detail.task.id, effectiveDiffAgent ?? null, next);
    },
    [detail, diffComments, effectiveDiffAgent, setDiffComments]
  );

  const handleDeleteDiffComment = useCallback(
    (id: string) => {
      if (!detail) return;
      const next = diffComments.filter((c) => c.id !== id);
      setDiffComments(next);
      saveDiffComments(detail.task.id, effectiveDiffAgent ?? null, next);
    },
    [detail, diffComments, effectiveDiffAgent, setDiffComments]
  );

  const handleClearDiffComments = useCallback(() => {
    if (!detail) return;
    setDiffComments([]);
    saveDiffComments(detail.task.id, effectiveDiffAgent ?? null, []);
  }, [detail, effectiveDiffAgent, setDiffComments]);

  const handleSendDiffComments = useCallback(
    async (options: { targetAgent: AgentId; syncArtifact: boolean }) => {
      if (!detail || diffComments.length === 0) return;
      setSendingDiffComments(true);
      try {
        const branchName = currentWorkspace?.branchName ?? detail.task.branchName;
        const targetLabel = metaOf(options.targetAgent).label;
        const bundle = formatDiffReviewBundle({
          comments: diffComments,
          branchName,
          targetAgentLabel: targetLabel
        });
        let artifactId: string | undefined;
        if (options.syncArtifact) {
          const artRes = await api.postArtifact({
            taskId: detail.task.id,
            author: 'human',
            title: `行内代码评审意见 (${bundle.commentCount} 条 · ${targetLabel})`,
            kind: 'review',
            content: bundle.markdown,
            filePaths: bundle.filePaths
          });
          artifactId = artRes.artifact.id;
        }
        const msgRes = await api.sendMessage(detail.task.id, {
          toAgent: options.targetAgent,
          content: bundle.markdown,
          artifactId,
          triggerAgent: true
        });
        const stored = loadDiffComments(detail.task.id, effectiveDiffAgent);
        saveDiffComments(detail.task.id, effectiveDiffAgent, remainingDiffComments(stored, diffComments));
        setDiffDraft((prev) =>
          prev.key === draftKey
            ? { key: draftKey, comments: remainingDiffComments(prev.comments, diffComments) }
            : prev
        );
        if (msgRes.skippedReason) {
          notify('ok', `已打包发送 ${bundle.commentCount} 条批注（未自动唤醒：${msgRes.skippedReason}）`);
        } else {
          notify(
            'ok',
            `已打包 ${bundle.commentCount} 条批注发给 ${targetLabel} 修复${artifactId ? '（已同步写入黑板）' : ''}`
          );
        }
      } catch (err) {
        notify('err', `发送批注失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSendingDiffComments(false);
      }
    },
    [detail, diffComments, draftKey, currentWorkspace?.branchName, effectiveDiffAgent, metaOf, notify]
  );

  const loadDiff = useCallback(async (taskId: string, agentId?: AgentId) => {
    diffRequest.current?.abort();
    const controller = new AbortController();
    diffRequest.current = controller;
    setTaskDiff({ taskId, agentId, report: null, loading: true });
    try {
      const report = await api.getDiff(taskId, controller.signal, agentId);
      if (!controller.signal.aborted) setTaskDiff({ taskId, agentId, report, loading: false });
    } catch (err) {
      if (!controller.signal.aborted) {
        setTaskDiff({
          taskId,
          agentId,
          report: null,
          loading: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
  }, []);

  useEffect(() => {
    displayedDiffKey.current = openPanel === 'diff' && selectedTaskId === detail?.task.id ? draftKey : null;
    if (openPanel === 'diff' && selectedTaskId && detail?.task.id === selectedTaskId) {
      void loadDiff(selectedTaskId, effectiveDiffAgent);
    }
    return () => diffRequest.current?.abort();
  }, [openPanel, selectedTaskId, detail?.task.id, draftKey, effectiveDiffAgent, loadDiff]);

  serverEventHandler.current = (event) => {
    if (event.type === 'project:updated' || event.type === 'project:deleted') {
      void refreshProjects();
      if (event.type === 'project:deleted') {
        setSelectedProjectId((prev) => (prev === event.projectId ? null : prev));
      }
    } else if (event.type === 'task:updated') {
      const prevStatus = taskStatusRef.current.get(event.task.id);
      taskStatusRef.current.set(event.task.id, event.task.status);
      if (prevStatus !== event.task.status) {
        if (event.task.status === 'waiting_approval' || event.task.status === 'halted') {
          const title =
            event.task.pendingApproval?.title ?? (event.task.status === 'halted' ? '任务触发熔断' : '需要人工审批');
          const body = event.task.pendingApproval?.reason ?? event.task.pendingApprovalReason ?? event.task.title;
          fireDesktopAlert(event.task, `gcdwork ${title}：${event.task.title}`, body);
        } else if (event.task.status === 'ready_for_merge') {
          fireDesktopAlert(
            event.task,
            `gcdwork 任务待验收合并：${event.task.title}`,
            'Agent 已标记完成，可点击右侧 Diff 工具栏执行验收并合并。'
          );
        }
      }
      setTasks((prev) => {
        const exists = prev.some((x) => x.id === event.task.id);
        const next = exists ? prev.map((x) => (x.id === event.task.id ? event.task : x)) : [event.task, ...prev];
        return next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      });
      setDetail((prev) => (prev && prev.task.id === event.task.id ? { ...prev, task: event.task } : prev));
      void refreshProjects();
    } else if (event.type === 'task:deleted') {
      taskStatusRef.current.delete(event.taskId);
      setTasks((prev) => prev.filter((x) => x.id !== event.taskId));
      setSelectedTaskId((prev) => (prev === event.taskId ? null : prev));
      void refreshProjects();
    } else if (event.type === 'message:created') {
      setDetail((prev) =>
        prev && prev.task.id === event.message.taskId
          ? { ...prev, messages: [...prev.messages, event.message] }
          : prev
      );
    } else if (event.type === 'artifact:created') {
      setDetail((prev) =>
        prev && prev.task.id === event.artifact.taskId
          ? { ...prev, artifacts: [event.artifact, ...prev.artifacts] }
          : prev
      );
    } else if (event.type === 'lease:updated') {
      setDetail((prev) => (prev && prev.task.id === event.taskId ? { ...prev, leases: event.leases } : prev));
    } else if (event.type === 'run:updated') {
      if (event.run.taskId === selectedTaskId) loadingRuns.current?.set(event.run.id, event.run);
      setDetail((prev) => {
        if (!prev || prev.task.id !== event.run.taskId) return prev;
        const exists = prev.runs.some((r) => r.id === event.run.id);
        const runs = exists
          ? prev.runs.map((r) => (r.id === event.run.id ? event.run : r))
          : [event.run, ...prev.runs];
        return { ...prev, runs };
      });
      void api.getHealth().then(setHealth).catch(() => undefined);
      void refreshBilling();
      if (event.run.status !== 'running') void refreshRuntime(true);
    } else if (event.type === 'run:log') {
      for (const listener of liveLogListeners.current) {
        listener(event.entry);
      }
    } else if (event.type === 'settings:updated') {
      setSettings(event.settings);
      void api.getBudgetStatus().then(setBudgetStatus).catch(() => undefined);
    } else if (event.type === 'budget:alert') {
      setBudgetStatus(event.snapshot);
      notify(event.level === 'exceeded' ? 'err' : 'ok', event.message);
      const related = tasks.find((t) => t.id === event.taskId);
      if (related) {
        fireDesktopAlert(
          related,
          event.level === 'exceeded' ? `gcdwork 触发预算护栏：${related.title}` : `gcdwork 预算预警：${related.title}`,
          event.message
        );
      }
    }
  };

  useEffect(() => connectEventStream((event) => serverEventHandler.current(event), setWsConnected), []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [detail?.messages.at(-1)?.id]);

  const pendingApprovalTasks = useMemo(
    () => tasks.filter((t) => t.status === 'waiting_approval' || t.status === 'halted'),
    [tasks]
  );

  const visibleTasks = useMemo(() => {
    const q = taskSearch.trim().toLowerCase();
    return tasks.filter((t) => {
      if (selectedProjectId && t.projectId !== selectedProjectId) return false;
      if (hideDone && t.status === 'done') return false;
      if (q) {
        const hay = `${t.title} ${t.id} ${t.branchName ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [tasks, selectedProjectId, hideDone, taskSearch]);

  const taskTotals = useMemo(() => {
    return (detail?.runs ?? []).reduce(
      (acc, r) => ({
        tokens: acc.tokens + (r.totalTokens || 0),
        cached: acc.cached + (r.cachedTokens || 0),
        input: acc.input + (r.inputTokens || 0),
        output: acc.output + (r.outputTokens || 0),
        costUsd: acc.costUsd + (r.billingMode === 'api' ? 0 : r.costUsd || 0),
        costCny: acc.costCny + (r.billingMode === 'api' ? r.costCny || 0 : 0)
      }),
      { tokens: 0, cached: 0, input: 0, output: 0, costUsd: 0, costCny: 0 }
    );
  }, [detail]);

  const parsedDiffFiles = useMemo(() => (diff?.diffText ? parseUnifiedDiff(diff.diffText) : []), [diff?.diffText]);

  const handleModelChange = async (id: AgentId, model: string | null) => {
    try {
      const saved = await api.setAgentModel(id, model);
      setSettings((current) => {
        if (!current) return saved;
        return {
          ...current,
          agents: { ...current.agents, [id]: { ...current.agents[id], model: saved.agents[id].model } }
        };
      });
      notify('ok', `${metaOf(id).label} 模型已更新，下次派发生效`);
      return true;
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  const handleSendMessage = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!detail || !messageText.trim()) return;
    const text = messageText.trim();
    setMessageText('');
    try {
      const res = await api.sendMessage(detail.task.id, { toAgent: targetAgent, content: text, triggerAgent: true });
      if (res.wokenAgents && res.wokenAgents.length > 0) {
        notify('ok', `已发送并唤醒：${res.wokenAgents.map((a) => metaOf(a).label).join('、')}`);
      } else if (res.skippedReason) {
        notify('err', `消息已发出，但未唤醒 Agent：${res.skippedReason}`);
      }
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    }
  };

  const loadOlderMessages = async () => {
    if (!detail || !detail.messages[0]) return;
    const taskId = detail.task.id;
    setLoadingOlder(taskId);
    try {
      const page = await api.getOlderMessages(taskId, detail.messages[0].id);
      setDetail((current) => {
        if (current?.task.id !== taskId) return current;
        const seen = new Set(current.messages.map(({ id }) => id));
        return {
          ...current,
          olderMessages: page.olderMessages,
          messages: [...page.messages.filter(({ id }) => !seen.has(id)), ...current.messages]
        };
      });
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingOlder((current) => (current === taskId ? null : current));
    }
  };

  const handleDirectDispatch = async (agentId: AgentId, prompt: string) => {
    if (!detail) return;
    try {
      await api.dispatchAgent(detail.task.id, agentId, prompt);
      setLogAgentFilter(agentId);
      setPinnedRunId(null);
      setOpenPanel('logs');
      notify('ok', `已派发给 ${metaOf(agentId).label}`);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
      throw err;
    }
  };

  const handleApproval = async (decision: 'approve' | 'reject', note: string, resumeAgent: AgentId) => {
    if (!detail) return;
    setApprovalBusy(true);
    try {
      await api.resolveApproval(detail.task.id, decision, note, resumeAgent);
      notify('ok', decision === 'approve' ? `已批准放行给 ${metaOf(resumeAgent).label}` : '已拒绝并暂停任务');
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setApprovalBusy(false);
    }
  };

  const handleVerify = async () => {
    if (!detail) return;
    const taskId = detail.task.id;
    const cmd = verifyCommandInput.trim();
    if (!cmd) {
      notify('err', '请先输入验收命令，或在「管理项目」中配置默认验收命令。');
      return;
    }
    setVerifyingTaskId(taskId);
    try {
      const res = await api.verifyTask(taskId, cmd, effectiveDiffAgent);
      setDetail((prev) => (prev && prev.task.id === taskId ? { ...prev, task: res.task } : prev));
      const scope = effectiveDiffAgent ? `${metaOf(effectiveDiffAgent).label} 分支` : '';
      if (res.ok) {
        notify('ok', `${scope}验收通过 (${(res.verification.durationMs / 1000).toFixed(1)}s)，报告已写入共享黑板`);
      } else {
        setShowVerifyOutput(true);
        notify('err', `${scope}验收未通过 (exit=${res.verification.exitCode ?? 'null'})，请展开输出排查`);
      }
    } catch (err) {
      notify('err', `验收执行失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setVerifyingTaskId((current) => (current === taskId ? null : current));
    }
  };

  const handleCompareBranches = async () => {
    if (!detail) return;
    const taskId = detail.task.id;
    setComparingTaskId(taskId);
    try {
      const res = await api.compareTaskBranches(taskId, judgeAgent);
      notify(
        'ok',
        `已新开干净评审会话，派发 ${metaOf(res.judgeAgent).label} 对比 ${res.candidates.map((a) => metaOf(a).label).join(' vs ')}`
      );
      setLogAgentFilter(res.judgeAgent);
      setPinnedRunId(null);
      setOpenPanel('logs');
    } catch (err) {
      notify('err', `发起对比评审失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setComparingTaskId((current) => (current === taskId ? null : current));
    }
  };

  const requestMerge = (overrideAgentId?: AgentId) => {
    if (!detail) return;
    const isPerAgent = detail.task.isolationMode === 'per_agent';
    const mergeAgent = isPerAgent ? (overrideAgentId ?? effectiveDiffAgent) : undefined;
    const ws = isPerAgent && mergeAgent ? detail.task.agentWorkspaces?.[mergeAgent] : null;
    const targetBranch = isPerAgent ? ws?.branchName : detail.task.branchName;
    const targetBase = (isPerAgent ? ws?.baseBranch : detail.task.baseBranch) ?? detail.task.baseBranch;
    const lastV = isPerAgent ? (ws?.lastVerification ?? null) : detail.task.lastVerification;

    const note: ConfirmDialogState['note'] = lastV
      ? lastV.status === 'passed'
        ? { kind: 'ok', text: `✓ 最近一次验收已通过（${(lastV.durationMs / 1000).toFixed(1)}s · ${lastV.command}）。` }
        : {
            kind: 'warn',
            text: `⚠ 最近一次验收未通过（状态：${lastV.status}，exit=${lastV.exitCode ?? 'null'}），仍确认继续合并吗？`
          }
      : activeTaskProject?.verifyCommand
        ? { kind: 'warn', text: `提示：本项目配置了验收命令（${activeTaskProject.verifyCommand}），但尚未执行「执行验收」。` }
        : undefined;

    setConfirmDialog({
      title: `确认合并分支回 ${targetBase}`,
      description: `即将把分支 ${targetBranch ?? '(当前工作树)'} 合并回 ${targetBase} 并自动清理该工作树。`,
      note,
      confirmLabel: '确认合并',
      tone: lastV && lastV.status !== 'passed' ? 'warning' : 'primary',
      onConfirm: async () => {
        try {
          const res = await api.mergeTask(detail.task.id, undefined, mergeAgent);
          notify('ok', res.message);
          if (displayedDiffKey.current === draftKey) await loadDiff(detail.task.id, mergeAgent);
        } catch (err) {
          notify('err', `合并失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }
    });
  };

  const requestDiscardBranch = (agentId?: AgentId) => {
    if (!detail) return;
    const label = agentId ? `${metaOf(agentId).label} 的工作树` : '当前 Worktree';
    setConfirmDialog({
      title: `确认丢弃 ${label}`,
      description: `确认丢弃 ${label} 的所有未合并改动并移除工作树吗？此操作不可撤销。`,
      confirmLabel: '确认丢弃',
      tone: 'danger',
      onConfirm: async () => {
        try {
          await api.discardWorktree(detail.task.id, agentId ? { agentId } : undefined);
          notify('ok', `已丢弃 ${label}`);
          if (displayedDiffKey.current === draftKey) {
            await loadDiff(detail.task.id, agentId);
          }
        } catch (err) {
          notify('err', err instanceof Error ? err.message : String(err));
        }
      }
    });
  };

  const requestDiscardRemaining = () => {
    if (!detail) return;
    setConfirmDialog({
      title: '清理剩余未合并分支',
      description: `确认一键丢弃剩余 ${activePerAgentWorkspaces.length} 个未合并候选分支吗？`,
      confirmLabel: '一键清理',
      tone: 'warning',
      onConfirm: async () => {
        try {
          const r = await api.discardWorktree(detail.task.id);
          notify('ok', `已清理剩余分支：${(r.discarded ?? []).join('、')}`);
        } catch (err) {
          notify('err', err instanceof Error ? err.message : String(err));
        }
      }
    });
  };

  const handleUpdateAutomation = async (patch: {
    autoVerify?: boolean;
    autoCompare?: boolean;
    judgeAgent?: AgentId | null;
  }) => {
    if (!detail) return;
    try {
      await api.updateTaskAutomation(detail.task.id, patch);
      if (patch.autoVerify !== undefined) {
        notify('ok', patch.autoVerify ? '已开启全员完成后自动验收' : '已关闭自动验收');
      } else if (patch.autoCompare !== undefined) {
        notify('ok', patch.autoCompare ? '已开启自动 AI 对比评审' : '已关闭自动对比评审');
      }
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    }
  };

  const requestDeleteTask = () => {
    if (!detail) return;
    setConfirmDialog({
      title: '确认删除任务',
      description: `确认删除任务「${detail.task.title}」并清理其关联的 Git Worktree 与消息记录吗？此操作不可撤销。`,
      confirmLabel: '确认删除',
      tone: 'danger',
      onConfirm: async () => {
        try {
          await api.deleteTask(detail.task.id);
          notify('ok', '任务已删除');
        } catch (err) {
          notify('err', err instanceof Error ? err.message : String(err));
        }
      }
    });
  };

  const requestShutdown = () => {
    const activeRuns = health?.agents.reduce((sum, a) => sum + a.activeRuns, 0) ?? 0;
    setConfirmDialog({
      title: '安全退出 gcdwork 服务',
      description:
        activeRuns > 0
          ? `当前有 ${activeRuns} 个 Agent 正在运行！退出服务将强行终止这些子进程，确认继续退出吗？`
          : '确认安全退出 gcdwork 本地后台服务吗？退出后可在更新代码或重新构建后再次启动。',
      note:
        activeRuns > 0
          ? { kind: 'warn', text: `警告：将立即向 ${activeRuns} 个运行中的子进程发送终止信号。` }
          : undefined,
      confirmLabel: activeRuns > 0 ? '强行终止并退出' : '确认退出',
      tone: 'danger',
      onConfirm: async () => {
        setShuttingDown(true);
        try {
          await api.shutdownServer(activeRuns > 0);
          setServerStopped(true);
          setWsConnected(false);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('仍在运行') || msg.includes('正在运行')) {
            setConfirmDialog({
              title: '检测到运行中进程',
              description: `${msg}\n\n确认强制终止所有子进程并退出服务吗？`,
              confirmLabel: '强制退出',
              tone: 'danger',
              onConfirm: async () => {
                try {
                  await api.shutdownServer(true);
                  setServerStopped(true);
                  setWsConnected(false);
                } catch (forceErr) {
                  notify('err', forceErr instanceof Error ? forceErr.message : String(forceErr));
                }
              }
            });
          } else {
            notify('err', `退出失败：${msg}`);
          }
        } finally {
          setShuttingDown(false);
        }
      }
    });
  };

  const handlePostArtifact = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || !newArtTitle.trim() || !newArtContent.trim()) return;
    try {
      await api.postArtifact({
        taskId: detail.task.id,
        author: 'human',
        title: newArtTitle.trim(),
        kind: newArtKind,
        content: newArtContent.trim()
      });
      setNewArtTitle('');
      setNewArtContent('');
      notify('ok', '已写入共享黑板');
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    }
  };

  const toggleRightPanel = (key: RightPanelKey) => {
    setOpenPanel((cur) => (cur === key ? null : key));
  };

  const mcpUrl = health?.mcpUrl ?? `http://127.0.0.1:${settings?.port ?? 4388}/mcp`;
  const mcpPort = settings?.port ?? 4388;
  const isPerAgentTask = detail?.task.isolationMode === 'per_agent';
  const taskOverrideCount = Object.values(detail?.task.modelOverrides ?? {}).filter(Boolean).length;

  // Sidebar content reused for desktop permanent pane & <lg slide-over drawer
  const sidebarContent = (
    <div className="flex h-full flex-col bg-[var(--bg-sidebar)]">
      <div className="space-y-2 border-b border-[var(--border-subtle)] p-3">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={openHomeComposer}
            className="aw-btn aw-btn-primary h-8.5 flex-1 justify-between px-3"
          >
            <span className="flex items-center gap-1.5">
              <Plus className="h-3.5 w-3.5" />
              新建编程任务
            </span>
            <kbd
              className="hidden rounded px-1.5 py-0.5 font-mono text-[10px] sm:inline"
              style={{ background: 'color-mix(in srgb, var(--accent-fg) 16%, transparent)' }}
            >
              N
            </kbd>
          </button>
          <button
            type="button"
            onClick={() => setMobileSidebarOpen(false)}
            aria-label="关闭任务列表"
            className="aw-btn h-8.5 w-8.5 p-0 lg:hidden"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Project Dropdown + Manage Projects Button */}
        <div className="flex items-center gap-1.5">
          <select
            aria-label="筛选项目仓库"
            value={selectedProjectId ?? ''}
            onChange={(e) => setSelectedProjectId(e.target.value || null)}
            className="aw-input h-7.5 min-w-0 flex-1 px-2 text-xs"
          >
            <option value="">全部项目 ({tasks.length})</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.taskCount}){p.isGitRepo && p.dirtyCount > 0 ? ` · ${p.dirtyCount}改动` : ''}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => {
              setMobileSidebarOpen(false);
              setShowProjects(true);
            }}
            title="管理项目仓库与验收命令"
            className="aw-btn h-7.5 w-7.5 shrink-0 p-0 text-[var(--text-secondary)]"
          >
            <FolderGit2 className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Search & Hide Done */}
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            value={taskSearch}
            onChange={(e) => setTaskSearch(e.target.value)}
            placeholder="搜索任务标题或分支..."
            className="aw-input h-7.5 w-full pl-8 pr-7 text-xs"
          />
          {taskSearch && (
            <button
              type="button"
              onClick={() => setTaskSearch('')}
              aria-label="清空搜索"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        <label className="flex items-center justify-between pt-0.5 text-[11px] text-[var(--text-muted)] cursor-pointer select-none">
          <span className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={hideDone}
              onChange={(e) => setHideDone(e.target.checked)}
              className="accent-[var(--accent)]"
            />
            隐藏已完成
          </span>
          <span className="font-mono text-[10.5px]">{visibleTasks.length} 个任务</span>
        </label>
      </div>

      {/* Task List */}
      <div className="flex-1 space-y-1 overflow-y-auto p-2">
        {visibleTasks.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center">
            <p className="text-xs text-[var(--text-muted)]">
              {taskSearch ? '无匹配任务' : selectedProjectId ? '该项目下暂无任务' : '还没有任务'}
            </p>
            <button
              type="button"
              onClick={openHomeComposer}
              className="aw-btn aw-btn-active mt-3 px-3 py-1.5 text-xs"
            >
              <Plus className="h-3.5 w-3.5" />
              前往首页创建
            </button>
          </div>
        ) : (
          visibleTasks.map((t) => {
            const st = STATUS_META[t.status];
            const selected = t.id === selectedTaskId;
            const activeWsCount =
              t.isolationMode === 'per_agent'
                ? Object.values(t.agentWorkspaces ?? {}).filter((w) => w?.status === 'active').length
                : 0;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  setSelectedTaskId(t.id);
                  setActivePage('workbench');
                  setMobileSidebarOpen(false);
                }}
                className={`w-full rounded-lg border px-2.5 py-2 text-left transition ${
                  selected
                    ? 'border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xs'
                    : 'border-transparent bg-transparent hover:bg-[var(--bg-hover)]'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="line-clamp-2 text-xs font-semibold text-[var(--text-primary)]">{t.title}</span>
                  <span
                    className="shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-semibold"
                    style={{ color: st.fg, background: st.bg, borderColor: st.border }}
                  >
                    {st.label}
                  </span>
                </div>
                <div className="mt-1.5 flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-muted)]">
                  <span className="inline-flex min-w-0 items-center gap-1 truncate font-mono">
                    {t.isolationMode === 'per_agent' ? (
                      <>
                        <Swords className="h-2.5 w-2.5 shrink-0 text-[var(--success)]" />
                        <span className="truncate">并行赛马 ({activeWsCount})</span>
                      </>
                    ) : (
                      <>
                        <GitBranch className="h-2.5 w-2.5 shrink-0" />
                        <span className="truncate">{t.branchName ?? '直接目录'}</span>
                      </>
                    )}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="inline-flex items-center gap-1">
                      {t.assignedAgents.map((a) => (
                        <span
                          key={a}
                          title={metaOf(a).label}
                          className="h-2 w-2 rounded-full"
                          style={{ background: metaOf(a).color }}
                        />
                      ))}
                    </span>
                    <span className="font-mono text-[10px]">
                      {t.hopCount}/{t.maxHops}
                    </span>
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>
    </div>
  );

  // Right slide-out tool panel metadata & content
  const rightPanelMeta: Record<RightPanelKey, { title: string; subtitle: string; icon: typeof FileCode2 }> = {
    arena: {
      title: '并行赛马对比',
      subtitle: `${activePerAgentWorkspaces.length}/${perAgentWorkspaces.length} 独立分支活跃`,
      icon: Swords
    },
    diff: {
      title: '代码 Diff · 验收 · 合并',
      subtitle:
        isPerAgentTask && currentWorkspace
          ? `${metaOf(currentWorkspace.agentId).label} · ${currentWorkspace.branchName ?? ''}`
          : (detail?.task.branchName ?? '工作树变更'),
      icon: FileCode2
    },
    logs: {
      title: '分 AI 实时运行日志',
      subtitle: `${detail?.runs.length ?? 0} 次运行记录 · 支持按 AI 筛选与自动跟随`,
      icon: Terminal
    },
    blackboard: {
      title: '共享黑板与文件锁',
      subtitle: `${detail?.artifacts.length ?? 0} 产物 · ${detail?.leases.length ?? 0} 活跃锁`,
      icon: Layers
    },
    config: {
      title: '任务配置与模型覆盖',
      subtitle: `${detail?.task.workflowMode ?? ''} · ${isPerAgentTask ? '独立 Worktree 赛马' : '共享分支'}`,
      icon: SlidersHorizontal
    }
  };

  const renderRightPanelBody = () => {
    if (!detail || !openPanel) return null;

    if (openPanel === 'arena' && isPerAgentTask) {
      return (
        <ParallelArenaPanel
          task={detail.task}
          workspaces={perAgentWorkspaces}
          runs={detail.runs}
          artifacts={detail.artifacts}
          agents={settings?.agents}
          avatars={avatars}
          enabledAgentIds={enabledAgentIds}
          judgeAgent={judgeAgent}
          comparing={comparingTaskId === detail.task.id}
          onJudgeAgentChange={setJudgeAgent}
          onCompare={() => void handleCompareBranches()}
          onToggleAutomation={(patch) => void handleUpdateAutomation(patch)}
          onInspectDiff={(agentId) => {
            setSelectedDiffAgent(agentId);
            setOpenPanel('diff');
          }}
          onInspectLogs={(agentId) => {
            setLogAgentFilter(agentId);
            setPinnedRunId(null);
            setOpenPanel('logs');
          }}
          onMergeBranch={(agentId) => requestMerge(agentId)}
          onDiscardBranch={(agentId) => requestDiscardBranch(agentId)}
          onDiscardRemaining={requestDiscardRemaining}
          onOpenBlackboard={() => setOpenPanel('blackboard')}
        />
      );
    }

    if (openPanel === 'diff') {
      return (
        <div className="flex flex-1 min-h-0 flex-col bg-[var(--bg-app)]">
          <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5">
            {/* Row 1: (per_agent only) Branch Pills + Refresh + MergeCheck + Unified/Split + (per_agent only) Judge */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {isPerAgentTask &&
                  (perAgentWorkspaces.length === 0 ? (
                    <span className="text-xs text-[var(--text-muted)]">尚无独立工作树，派发后自动生成</span>
                  ) : (
                    perAgentWorkspaces.map((ws) => {
                      const selected = effectiveDiffAgent === ws.agentId;
                      const meta = metaOf(ws.agentId);
                      const statusTag =
                        ws.status === 'merged' ? '已合并' : ws.status === 'discarded' ? '已丢弃' : '活跃';
                      return (
                        <button
                          key={ws.agentId}
                          type="button"
                          onClick={() => setSelectedDiffAgent(ws.agentId)}
                          className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs transition ${
                            selected
                              ? 'border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)] font-semibold'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
                          }`}
                        >
                          <ParticipantAvatar id={ws.agentId} agents={settings?.agents} avatars={avatars} size={16} />
                          <span>{meta.label}</span>
                          <span className="font-mono text-[10px] text-[var(--text-muted)]">{statusTag}</span>
                          {ws.lastVerification && (
                            <span
                              title={ws.lastVerification.status === 'passed' ? '验收通过' : '验收未通过'}
                              className="h-2 w-2 rounded-full"
                              style={{
                                background:
                                  ws.lastVerification.status === 'passed' ? 'var(--success)' : 'var(--danger)'
                              }}
                            />
                          )}
                        </button>
                      );
                    })
                  ))}

                <button
                  type="button"
                  onClick={() => void loadDiff(detail.task.id, effectiveDiffAgent)}
                  className="aw-btn h-7 px-2.5 text-[11px]"
                >
                  <RefreshCw className={`h-3 w-3 ${diffLoading ? 'animate-spin' : ''}`} />
                  刷新
                </button>

                {diff?.mergeCheck && (
                  <span
                    className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium"
                    style={
                      diff.mergeCheck.clean
                        ? {
                            borderColor: 'var(--success-border)',
                            background: 'var(--success-soft)',
                            color: 'var(--success)'
                          }
                        : {
                            borderColor: 'var(--danger-border)',
                            background: 'var(--danger-soft)',
                            color: 'var(--danger)'
                          }
                    }
                  >
                    {diff.mergeCheck.clean ? (
                      <CheckCircle2 className="h-3 w-3" />
                    ) : (
                      <AlertTriangle className="h-3 w-3" />
                    )}
                    {diff.mergeCheck.message}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setDiffViewMode('unified')}
                    className={`rounded-md px-2 py-0.5 font-medium transition ${
                      diffViewMode === 'unified'
                        ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold'
                        : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    Unified
                  </button>
                  <button
                    type="button"
                    onClick={() => setDiffViewMode('split')}
                    className={`rounded-md px-2 py-0.5 font-medium transition ${
                      diffViewMode === 'split'
                        ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold'
                        : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    Split
                  </button>
                </div>

                {isPerAgentTask && activePerAgentWorkspaces.length >= 2 && (
                  <>
                    <select
                      aria-label="选择 AI 对比裁判"
                      value={judgeAgent}
                      onChange={(e) => setJudgeAgent(e.target.value as AgentId)}
                      className="aw-input h-7 px-2 text-[11px]"
                    >
                      {enabledAgentIds.map((aid) => (
                        <option key={aid} value={aid}>
                          裁判：{metaOf(aid).label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={comparingTaskId === detail.task.id}
                      onClick={() => void handleCompareBranches()}
                      className="aw-btn aw-btn-warning h-7 px-2.5 text-[11px]"
                    >
                      <Scale className="h-3.5 w-3.5" />
                      {comparingTaskId === detail.task.id ? '评审中…' : 'AI 对比评审'}
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Row 2: Verify Runner + Discard / Merge */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2">
              <div className="flex min-w-[210px] flex-1 flex-wrap items-center gap-1.5">
                <ShieldCheck className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
                <input
                  value={verifyCommandInput}
                  onChange={(e) => setVerifyCommandInput(e.target.value)}
                  placeholder="输入验收命令，例如 npm.cmd test"
                  className="aw-input h-7 min-w-[150px] flex-1 px-2.5 font-mono text-[11px]"
                />
                <button
                  type="button"
                  disabled={
                    verifyingTaskId === detail.task.id || (isPerAgentTask && currentWorkspace?.status !== 'active')
                  }
                  onClick={() => void handleVerify()}
                  className="aw-btn h-7 px-2.5 text-[11px]"
                >
                  <RefreshCw className={`h-3 w-3 ${verifyingTaskId === detail.task.id ? 'animate-spin' : ''}`} />
                  {verifyingTaskId === detail.task.id ? '验收中…' : '执行验收'}
                </button>

                {currentVerification && (
                  <button
                    type="button"
                    onClick={() => setShowVerifyOutput((v) => !v)}
                    className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium"
                    style={
                      currentVerification.status === 'passed'
                        ? {
                            borderColor: 'var(--success-border)',
                            background: 'var(--success-soft)',
                            color: 'var(--success)'
                          }
                        : {
                            borderColor: 'var(--danger-border)',
                            background: 'var(--danger-soft)',
                            color: 'var(--danger)'
                          }
                    }
                  >
                    {currentVerification.status === 'passed' ? (
                      <CheckCircle2 className="h-3 w-3" />
                    ) : (
                      <XCircle className="h-3 w-3" />
                    )}
                    {currentVerification.status === 'passed'
                      ? `通过 ${(currentVerification.durationMs / 1000).toFixed(1)}s`
                      : currentVerification.status === 'timeout'
                        ? '超时'
                        : `失败 (${currentVerification.exitCode ?? 'null'})`}
                    {showVerifyOutput ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {((detail.task.isolationMode === 'shared' && detail.task.branchName) ||
                  (isPerAgentTask && currentWorkspace?.status === 'active' && currentWorkspace.branchName)) && (
                  <>
                    {isPerAgentTask && activePerAgentWorkspaces.length >= 2 && effectiveDiffAgent && (
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmDialog({
                            title: '丢弃其余候选分支',
                            description: `确认保留 ${metaOf(effectiveDiffAgent).label} 的分支，并丢弃其余 ${activePerAgentWorkspaces.length - 1} 个活跃分支吗？`,
                            confirmLabel: '确认丢弃其余',
                            tone: 'warning',
                            onConfirm: async () => {
                              try {
                                const r = await api.discardWorktree(detail.task.id, {
                                  discardOthersExcept: effectiveDiffAgent
                                });
                                notify('ok', `已丢弃其余分支：${(r.discarded ?? []).join('、')}`);
                                if (displayedDiffKey.current === draftKey) {
                                  await loadDiff(detail.task.id, effectiveDiffAgent);
                                }
                              } catch (err) {
                                notify('err', err instanceof Error ? err.message : String(err));
                              }
                            }
                          });
                        }}
                        className="aw-btn h-7 px-2.5 text-[11px]"
                      >
                        丢弃其余
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => requestDiscardBranch(effectiveDiffAgent)}
                      className="aw-btn aw-btn-danger h-7 px-2.5 text-[11px]"
                    >
                      丢弃
                    </button>

                    <button
                      type="button"
                      onClick={() => requestMerge(effectiveDiffAgent)}
                      className="aw-btn aw-btn-primary h-7 px-3 text-[11px]"
                    >
                      <GitMerge className="h-3.5 w-3.5" />
                      合并回 {currentWorkspace?.baseBranch ?? detail.task.baseBranch}
                    </button>
                  </>
                )}

                {isPerAgentTask && currentWorkspace?.status === 'merged' && activePerAgentWorkspaces.length > 0 && (
                  <button
                    type="button"
                    onClick={requestDiscardRemaining}
                    className="aw-btn aw-btn-warning h-7 px-2.5 text-[11px]"
                  >
                    清理其余未合并分支 ({activePerAgentWorkspaces.length})
                  </button>
                )}
              </div>
            </div>

            {showVerifyOutput && currentVerification && (
              <div className="space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                  <span className="font-mono">
                    $ {currentVerification.command} · {new Date(currentVerification.ranAt).toLocaleTimeString()}
                  </span>
                  {currentVerification.artifactId && (
                    <button
                      type="button"
                      onClick={() => setOpenPanel('blackboard')}
                      className="text-[var(--info)] hover:underline"
                    >
                      📎 查看黑板报告 {currentVerification.artifactId}
                    </button>
                  )}
                </div>
                <pre className="m-0 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">
                  {currentVerification.output || '(命令无输出)'}
                </pre>
              </div>
            )}
          </div>

          <div className="flex-1 overflow-y-auto p-4">
            {!diff ? (
              <div className="text-xs text-[var(--text-muted)]">{currentDiff?.error ?? '正在加载 Git 变更…'}</div>
            ) : !diff.isGitRepo ? (
              <div className="text-xs text-[var(--text-muted)]">当前目标目录不是 Git 仓库。</div>
            ) : !diff.hasChanges ? (
              <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-8 text-center text-xs text-[var(--text-muted)]">
                当前工作树尚无代码变更。
              </div>
            ) : (
              <DiffViewer
                key={draftKey}
                diffText={diff.diffText}
                statusLines={diff.statusLines}
                mode={diffViewMode}
                focusFilePath={focusDiffFile}
                comments={diffComments}
                onAddComment={handleAddDiffComment}
                onUpdateComment={handleUpdateDiffComment}
                onDeleteComment={handleDeleteDiffComment}
                onClearComments={handleClearDiffComments}
                targetAgents={diffReviewTargetOptions}
                selectedTargetAgent={
                  isPerAgentTask && effectiveDiffAgent
                    ? effectiveDiffAgent
                    : (diffReviewTargetAgent ?? detail.task.leadAgent)
                }
                lockedTargetAgent={isPerAgentTask && Boolean(effectiveDiffAgent)}
                onSelectTargetAgent={setDiffReviewTargetAgent}
                sendingComments={sendingDiffComments}
                onSendComments={handleSendDiffComments}
              />
            )}
          </div>
        </div>
      );
    }

    if (openPanel === 'logs') {
      return (
        <div className="flex flex-1 min-h-0 flex-col bg-[var(--bg-app)]">
          {/* Per-AI Agent Filter Bar + Auto-Follow Toggle */}
          <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setLogAgentFilter('all');
                    setPinnedRunId(null);
                  }}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                    logAgentFilter === 'all'
                      ? 'border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)] font-semibold'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
                  }`}
                >
                  <span>全部 AI</span>
                  <span className="font-mono text-[10px] text-[var(--text-muted)]">{detail.runs.length}</span>
                </button>

                {logAgentTabs.map((tab) => {
                  const active = logAgentFilter === tab.id;
                  const meta = metaOf(tab.id);
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => {
                        setLogAgentFilter(tab.id);
                        setPinnedRunId(null);
                      }}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                        active
                          ? 'border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)] font-semibold'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
                      }`}
                    >
                      <ParticipantAvatar id={tab.id} agents={settings?.agents} avatars={avatars} size={16} />
                      <span>{meta.label}</span>
                      <span className="font-mono text-[10px] text-[var(--text-muted)]">{tab.count}</span>
                      {tab.running && (
                        <span className="h-1.5 w-1.5 rounded-full animate-pulse" style={{ background: 'var(--info)' }} />
                      )}
                    </button>
                  );
                })}
              </div>

              {filteredRuns.length > 0 && (
                <button
                  type="button"
                  aria-pressed={!pinnedRunId}
                  onClick={() => setPinnedRunId(null)}
                  title="默认自动跟随当前筛选下最新/活跃的运行；点击下方任意运行可固定查看其日志。"
                  className={`aw-btn h-7 shrink-0 px-2.5 text-[11px] ${pinnedRunId ? '' : 'aw-btn-active'}`}
                >
                  {pinnedRunId ? '恢复自动跟随' : '正在自动跟随'}
                </button>
              )}
            </div>

            {/* Compact Run Selector Strip */}
            {filteredRuns.length > 0 && (
              <div className="no-scrollbar flex gap-2 overflow-x-auto pb-0.5">
                {filteredRuns.map((r) => {
                  const active = selectedRun?.id === r.id;
                  const meta = metaOf(r.agentId);
                  return (
                    <div
                      key={r.id}
                      onClick={() => setPinnedRunId(r.id)}
                      className={`min-w-[196px] max-w-[230px] shrink-0 cursor-pointer rounded-xl border p-2 transition ${
                        active
                          ? 'border-[var(--border-strong)] bg-[var(--bg-active)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-app)] hover:border-[var(--border-strong)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="flex min-w-0 items-center gap-1.5 text-[11px] font-semibold text-[var(--text-primary)]">
                          <ParticipantAvatar id={r.agentId} agents={settings?.agents} avatars={avatars} size={18} />
                          <span className="truncate">{meta.label}</span>
                        </span>
                        <span
                          className="shrink-0 font-mono text-[10px]"
                          style={{
                            color:
                              r.status === 'running'
                                ? 'var(--info)'
                                : r.status === 'failed' || r.status === 'timeout'
                                  ? 'var(--danger)'
                                  : 'var(--text-muted)'
                          }}
                        >
                          {r.status}
                        </span>
                      </div>
                      <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-[var(--text-muted)]">
                        <span className="truncate font-mono">{r.modelUsed ?? r.trigger}</span>
                        <span className="shrink-0 font-mono">{new Date(r.startedAt).toLocaleTimeString()}</span>
                      </div>
                      {(r.totalTokens > 0 || r.durationMs > 0) && (
                        <div className="mt-1 flex items-center justify-between border-t border-[var(--border-subtle)] pt-1 font-mono text-[10px] text-[var(--text-secondary)]">
                          <span>
                            {formatTokens(r.totalTokens)} · {formatDuration(r.durationMs)}
                          </span>
                          <span>
                            {r.billingMode === 'api' ? formatMoney(r.costCny, 'CNY') : formatMoney(r.costUsd, 'USD')}
                          </span>
                        </div>
                      )}
                      {r.status === 'running' && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void api
                              .cancelRun(r.id)
                              .then(() => notify('ok', '已发送停止信号'))
                              .catch((err) => notify('err', err instanceof Error ? err.message : String(err)));
                          }}
                          className="aw-btn aw-btn-danger mt-1.5 h-6 w-full text-[10.5px]"
                        >
                          <Square className="h-2.5 w-2.5" />
                          强行终止进程
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {filteredRuns.length === 0 ? (
            <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--text-muted)]">
              暂无运行记录
            </div>
          ) : (
            <RunLogsPane
              runId={selectedRun?.id ?? null}
              runStatus={selectedRun?.status}
              registerLogListener={registerLogListener}
            />
          )}
        </div>
      );
    }

    if (openPanel === 'blackboard') {
      return (
        <div className="flex flex-1 min-h-0 flex-col overflow-y-auto bg-[var(--bg-app)] p-4 space-y-5">
          {/* Active File Leases */}
          <div className="space-y-2">
            <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              <Lock className="h-3.5 w-3.5" />
              活跃文件租约锁 ({detail.leases.length})
            </h3>
            {detail.leases.length === 0 ? (
              <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-2 text-xs text-[var(--text-muted)]">
                当前无活跃文件锁
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {detail.leases.map((lease) => {
                  const meta = metaOf(lease.agentId);
                  return (
                    <div
                      key={lease.id}
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                          <ParticipantAvatar id={lease.agentId} agents={settings?.agents} avatars={avatars} size={18} />
                          {meta.label}
                        </span>
                        <span className="truncate text-[10px] text-[var(--text-muted)]">{lease.reason}</span>
                      </div>
                      <div className="mt-1.5 truncate font-mono text-[11px] text-[var(--text-secondary)]">
                        {lease.pathPattern}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Shared Artifacts */}
          <div className="space-y-3">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              共享黑板产物（{detail.artifacts.length}）
            </h3>
            {detail.artifacts.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-xs text-[var(--text-muted)]">
                暂无产物。Agent 调用 MCP 的 <code className="font-mono">post_artifact</code> 或下方手动发布后会显示在这里。
              </div>
            ) : (
              detail.artifacts.map((art) => (
                <div
                  key={art.id}
                  className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-3.5 py-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="rounded border border-[var(--border-strong)] bg-[var(--bg-app)] px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-[var(--text-primary)]">
                        {art.kind}
                      </span>
                      <span className="truncate text-xs font-semibold text-[var(--text-primary)]">{art.title}</span>
                    </div>
                    <span className="font-mono text-[10px] text-[var(--text-muted)]">
                      {art.id} · {art.author}
                    </span>
                  </div>
                  <div className="max-h-80 overflow-y-auto p-3.5">
                    <MarkdownView content={art.content} />
                  </div>
                </div>
              ))
            )}
          </div>

          {/* Manual Post Artifact Form */}
          <form
            onSubmit={handlePostArtifact}
            className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
          >
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              手动发布黑板文档
            </h3>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <input
                value={newArtTitle}
                onChange={(e) => setNewArtTitle(e.target.value)}
                placeholder="标题，例如：接口契约 v1"
                className="aw-input px-3 py-1.5 text-xs sm:col-span-2"
              />
              <select
                value={newArtKind}
                onChange={(e) => setNewArtKind(e.target.value as ArtifactRecord['kind'])}
                className="aw-input px-2.5 py-1.5 text-xs"
              >
                <option value="spec">设计方案 (spec)</option>
                <option value="contract">接口契约 (contract)</option>
                <option value="review">审查意见 (review)</option>
                <option value="note">补充说明 (note)</option>
              </select>
            </div>
            <textarea
              rows={4}
              value={newArtContent}
              onChange={(e) => setNewArtContent(e.target.value)}
              placeholder="支持 Markdown，输入共享给所有 Agent 的规范、接口定义或背景信息..."
              className="aw-input w-full px-3 py-2 text-xs"
            />
            <div className="flex justify-end">
              <button type="submit" className="aw-btn aw-btn-primary px-4 py-1.5 text-xs">
                发布到共享黑板
              </button>
            </div>
          </form>
        </div>
      );
    }

    if (openPanel === 'config') {
      return (
        <div className="flex flex-1 min-h-0 flex-col overflow-y-auto bg-[var(--bg-app)] p-4 space-y-4">
          {/* Task Overview Card */}
          <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 text-xs">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">任务概览</div>
            <div className="grid grid-cols-2 gap-2 text-[11.5px]">
              <div>
                <span className="text-[var(--text-muted)]">任务 ID：</span>
                <span className="font-mono text-[var(--text-primary)]">{detail.task.id}</span>
              </div>
              <div>
                <span className="text-[var(--text-muted)]">接力进度：</span>
                <span className="font-mono text-[var(--text-primary)]">
                  {detail.task.hopCount}/{detail.task.maxHops}
                </span>
              </div>
              <div className="col-span-2 truncate">
                <span className="text-[var(--text-muted)]">代码仓库：</span>
                <span className="font-mono text-[var(--text-secondary)]">{detail.task.repoPath}</span>
              </div>
              {detail.task.branchName && (
                <div className="col-span-2 truncate">
                  <span className="text-[var(--text-muted)]">任务分支：</span>
                  <span className="font-mono text-[var(--text-primary)]">{detail.task.branchName}</span>
                </div>
              )}
              {taskTotals.tokens > 0 && (
                <div className="col-span-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2 font-mono text-[11px] text-[var(--text-secondary)]">
                  累计 {taskTotals.tokens.toLocaleString()} tok（未缓存 {taskTotals.input.toLocaleString()} · 缓存{' '}
                  {taskTotals.cached.toLocaleString()} · 输出 {taskTotals.output.toLocaleString()}）
                </div>
              )}
            </div>
          </div>

          {/* Task-Level Per-Agent Model Overrides */}
          {settings && (
            <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
              <div>
                <div className="text-xs font-semibold text-[var(--text-primary)]">本任务角色模型覆盖</div>
                <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  仅影响本任务的下一次派发，不改动全局默认模型。
                </p>
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {enabledAgentIds
                  .filter((aid) => settings.agents[aid])
                  .map((aid) => {
                    const globalModel =
                      settings.agents[aid].model ?? agentRuntime?.[aid]?.defaultModel ?? '配置默认';
                    const options = agentRuntime?.[aid]?.models ?? [];
                    const currentOverride = detail.task.modelOverrides?.[aid] ?? '';
                    return (
                      <div key={aid}>
                        <label className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
                          <ParticipantAvatar id={aid} agents={settings.agents} avatars={avatars} size={16} />
                          {metaOf(aid).label}
                        </label>
                        <select
                          value={currentOverride}
                          onChange={async (e) => {
                            const val = e.target.value || null;
                            try {
                              const res = await api.updateTaskModels(detail.task.id, { [aid]: val });
                              setDetail((prev) =>
                                prev?.task.id === res.task.id ? { ...prev, task: res.task } : prev
                              );
                              notify(
                                'ok',
                                val
                                  ? `${metaOf(aid).label} 本任务已切换为 ${val}`
                                  : `${metaOf(aid).label} 已恢复跟随全局模型`
                              );
                            } catch (err) {
                              notify('err', err instanceof Error ? err.message : String(err));
                            }
                          }}
                          className="aw-input w-full px-2.5 py-1.5 text-[11px]"
                        >
                          <option value="">跟随全局 ({globalModel})</option>
                          {currentOverride && !options.some((m) => m.id === currentOverride) && (
                            <option value={currentOverride}>{currentOverride}</option>
                          )}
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
            </div>
          )}

          {/* Per-agent automation controls (ONLY shown on per_agent tasks) */}
          {isPerAgentTask && (
            <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
              <div className="text-xs font-semibold text-[var(--text-primary)]">并行赛马自动收口开关</div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void handleUpdateAutomation({ autoVerify: !detail.task.automation?.autoVerify })}
                  className={`aw-btn h-7.5 px-3 text-xs ${detail.task.automation?.autoVerify ? 'aw-btn-success' : ''}`}
                >
                  {detail.task.automation?.autoVerify ? '✓ 自动验收已开' : '开启自动验收'}
                </button>
                <button
                  type="button"
                  onClick={() => void handleUpdateAutomation({ autoCompare: !detail.task.automation?.autoCompare })}
                  className={`aw-btn h-7.5 px-3 text-xs ${detail.task.automation?.autoCompare ? 'aw-btn-warning' : ''}`}
                >
                  {detail.task.automation?.autoCompare ? '✓ 自动裁判已开' : '开启自动裁判'}
                </button>
              </div>
            </div>
          )}

          {/* Quick Jump to Changed Files if diff is loaded */}
          {parsedDiffFiles.length > 0 && (
            <div className="space-y-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                已加载变更文件 ({parsedDiffFiles.length})
              </div>
              {parsedDiffFiles.slice(0, 10).map((f) => (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => {
                    setFocusDiffFile(f.path);
                    setOpenPanel('diff');
                  }}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <span className="truncate font-mono">
                    <strong
                      className="mr-1.5"
                      style={{
                        color: f.badge === 'A' ? 'var(--success)' : f.badge === 'D' ? 'var(--danger)' : 'var(--warning)'
                      }}
                    >
                      {f.badge}
                    </strong>
                    {f.path}
                  </span>
                  <span className="shrink-0 font-mono text-[10.5px] text-[var(--success)]">+{f.additions}</span>
                </button>
              ))}
            </div>
          )}

          {/* Task Operations */}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => setShowDirectDispatch(true)}
              className="aw-btn aw-btn-primary h-8 px-3.5 text-xs"
            >
              <Play className="h-3.5 w-3.5" />
              直接派发 Agent
            </button>
            <button
              type="button"
              onClick={() => setShowProjects(true)}
              className="aw-btn h-8 px-3 text-xs"
            >
              <FolderGit2 className="h-3.5 w-3.5" />
              管理项目规则
            </button>
            <button
              type="button"
              onClick={requestDeleteTask}
              className="aw-btn aw-btn-danger ml-auto h-8 px-3 text-xs"
            >
              <Trash2 className="h-3.5 w-3.5" />
              删除任务
            </button>
          </div>
        </div>
      );
    }

    return null;
  };

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-app)] text-[var(--text-primary)]">
      {/* ==================== Slim 48px Topbar ==================== */}
      <header className="relative z-30 flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-3 sm:px-4">
        {/* Left: Mobile Menu + Brand (returns to Home Composer) + Segmented Workbench/Billing + MCP + Ctrl+K */}
        <div className="flex min-w-0 items-center gap-2">
          {activePage === 'workbench' && (
            <button
              type="button"
              onClick={() => setMobileSidebarOpen(true)}
              aria-label="打开任务侧栏"
              className="aw-btn h-7.5 w-7.5 p-0 text-[var(--text-secondary)] lg:hidden"
            >
              <Menu className="h-4 w-4" />
            </button>
          )}

          <button
            type="button"
            onClick={openHomeComposer}
            title="返回首页新建任务"
            className="flex items-center gap-2 rounded-lg pr-1.5 transition hover:opacity-85 cursor-pointer"
          >
            <div
              className="grid h-6.5 w-6.5 shrink-0 place-items-center rounded-lg text-[11px] font-extrabold tracking-tighter"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              GW
            </div>
            <span className="hidden text-sm font-bold tracking-tight text-[var(--text-primary)] sm:inline">gcdwork</span>
          </button>

          <nav
            aria-label="主导航"
            className="inline-flex shrink-0 items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5 text-xs"
          >
            <button
              type="button"
              onClick={() => switchPage('workbench')}
              aria-label="中控工作台"
              title="中控工作台"
              className={`flex items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 font-medium transition ${
                activePage === 'workbench'
                  ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold shadow-2xs'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <LayoutDashboard className="h-3.5 w-3.5 shrink-0" />
              <span className="hidden sm:inline">工作台</span>
            </button>
            <button
              type="button"
              onClick={() => switchPage('billing')}
              aria-label="实时消耗账单"
              title="实时消耗账单"
              className={`flex items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 font-medium transition ${
                activePage === 'billing'
                  ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold shadow-2xs'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <ReceiptText className="h-3.5 w-3.5 shrink-0" />
              <span className="hidden sm:inline">账单</span>
              {(billingSummary?.totals.runningCount ?? 0) > 0 && (
                <span className="h-1.5 w-1.5 rounded-full animate-pulse" style={{ background: 'var(--success)' }} />
              )}
            </button>
          </nav>

          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(mcpUrl);
              notify('ok', `已复制 MCP 总线地址：${mcpUrl}`);
            }}
            title={`MCP 总线：${mcpUrl}（点击复制）`}
            className="hidden shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] md:inline-flex"
          >
            {wsConnected ? (
              <Wifi className="h-3 w-3 shrink-0" style={{ color: 'var(--success)' }} />
            ) : (
              <WifiOff className="h-3 w-3 shrink-0" style={{ color: 'var(--danger)' }} />
            )}
            <span className="font-mono">{wsConnected ? `在线 · ${mcpPort}` : '重连中'}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowCommandPalette(true)}
            title="快速搜索与命令面板 (Ctrl+K)"
            className="aw-btn hidden h-7 px-2 text-[11px] text-[var(--text-muted)] 2xl:inline-flex"
          >
            <Command className="h-3 w-3" />
            <span className="font-mono">Ctrl+K</span>
          </button>
        </div>

        {/* Center: Exact v2 Agent Telemetry Strip & Floating Quota Popover */}
        {settings && (
          <div className="flex shrink-0 items-center" ref={quotaPopoverRef}>
            <div className="hidden items-center gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5 xl:flex">
              {enabledAgentIds.slice(0, 4).map((id) => {
                const cfg = settings.agents[id];
                if (!cfg) return null;
                const h = health?.agents.find((a) => a.id === id);
                const summary = summarizeAgentQuota(agentRuntime?.[id]);
                const running = (h?.activeRuns ?? 0) > 0;
                const ready = cfg.enabled && h?.available;
                const meta = metaOf(id);
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setShowQuotaPopover((v) => !v)}
                    title={`${cfg.name}（点击展开模型与完整额度）`}
                    className={`flex items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 text-[11.5px] transition ${
                      showQuotaPopover
                        ? 'bg-[var(--bg-surface)] text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <span
                      className={`h-2 w-2 rounded-full ${running ? 'animate-pulse' : ''}`}
                      style={{
                        background: running ? 'var(--info)' : ready ? meta.color : 'var(--text-muted)'
                      }}
                    />
                    <span className="font-medium">{meta.label}</span>
                    {summary.percent != null && (
                      <span className="hidden h-1 w-7 overflow-hidden rounded-full bg-[var(--border-subtle)] 2xl:inline-block">
                        <span
                          className="block h-full rounded-full"
                          style={{
                            width: `${summary.percent}%`,
                            background: summary.percent <= 15 ? 'var(--warning)' : meta.color
                          }}
                        />
                      </span>
                    )}
                    <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">{summary.label}</span>
                  </button>
                );
              })}
              {enabledAgentIds.length > 4 && (
                <button
                  type="button"
                  onClick={() => setShowQuotaPopover((v) => !v)}
                  className="rounded-md px-2 py-1 font-mono text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                >
                  +{enabledAgentIds.length - 4}
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowQuotaPopover((v) => !v)}
                aria-label="展开 Agent 额度详情"
                className="rounded-md px-1.5 py-1 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
              >
                <ChevronDown className={`h-3.5 w-3.5 transition ${showQuotaPopover ? 'rotate-180' : ''}`} />
              </button>
            </div>

            <button
              type="button"
              onClick={() => setShowQuotaPopover((v) => !v)}
              className="aw-btn h-7.5 px-2.5 text-[11.5px] xl:hidden"
            >
              <span className="flex items-center gap-1">
                {enabledAgentIds.slice(0, 4).map((id) => (
                  <span key={id} className="h-1.5 w-1.5 rounded-full" style={{ background: metaOf(id).color }} />
                ))}
              </span>
              <span>Agent 额度</span>
              <ChevronDown className={`h-3 w-3 text-[var(--text-muted)] transition ${showQuotaPopover ? 'rotate-180' : ''}`} />
            </button>

            {showQuotaPopover && (
              <div className="aw-popover fixed left-3 right-3 top-13 z-50 mx-auto max-h-[80vh] max-w-4xl overflow-y-auto rounded-xl p-4 sm:left-1/2 sm:right-auto sm:w-[740px] sm:-translate-x-1/2">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-[var(--text-primary)]">Agent 模型与实时额度</span>
                    <span className="text-[11px] text-[var(--text-muted)]">可在此直接切换各角色默认模型</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void refreshRuntime(true)}
                      className="aw-btn px-2 py-1 text-[11px]"
                    >
                      <RefreshCw className="h-3 w-3" />
                      立即刷新
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowQuotaPopover(false)}
                      aria-label="收起额度面板"
                      className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
                  {allAgentIds
                    .filter((id) => settings.agents[id])
                    .map((id) => (
                      <AgentOverview
                        key={id}
                        config={settings.agents[id]}
                        health={health?.agents.find((agent) => agent.id === id)}
                        runtime={agentRuntime?.[id]}
                        disconnected={quotaFailed}
                        onModelChange={(model) => handleModelChange(id, model)}
                      />
                    ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Right: Approvals + Utility Controls */}
        <div className="flex shrink-0 items-center gap-1.5">
          {pendingApprovalTasks.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setSelectedTaskId(pendingApprovalTasks[0].id);
                switchPage('workbench');
              }}
              title="点击跳转到待审批任务"
              className="aw-btn aw-btn-warning h-7.5 px-2.5 text-[11.5px]"
            >
              <span className="h-2 w-2 rounded-full animate-pulse" style={{ background: 'var(--warning)' }} />
              <span>待审批 ({pendingApprovalTasks.length})</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => void toggleDesktopNotify()}
            title={desktopNotify ? '桌面通知已开启（点击关闭）' : '开启桌面通知（审批/熔断/待合并自动提醒）'}
            aria-label={desktopNotify ? '关闭桌面通知' : '开启桌面通知'}
            className={`aw-btn h-7.5 w-7.5 p-0 ${desktopNotify ? 'aw-btn-active' : 'text-[var(--text-secondary)]'}`}
          >
            {desktopNotify ? <Bell className="h-3.5 w-3.5" /> : <BellOff className="h-3.5 w-3.5" />}
          </button>

          <button
            type="button"
            onClick={toggleTheme}
            title={theme === 'dark' ? '当前：Obsidian 炭黑（点击切换 Swiss 冷白）' : '当前：Swiss 冷白（点击切换 Obsidian 炭黑）'}
            aria-label="切换亮暗主题"
            className="aw-btn h-7.5 w-7.5 p-0 text-[var(--text-secondary)]"
          >
            {theme === 'dark' ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </button>

          <button
            type="button"
            onClick={() => {
              void refreshTopState();
              void refreshRuntime(true);
            }}
            title="刷新 Agent 状态和额度"
            aria-label="刷新 Agent 状态和额度"
            className="aw-btn hidden h-7.5 w-7.5 p-0 text-[var(--text-secondary)] sm:inline-flex"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => {
              setSettingsFocusSection(null);
              setShowSettings(true);
            }}
            title="工作台与 Agent 设置（含头像、熔断、预算）"
            className="aw-btn h-7.5 px-2.5 text-[var(--text-secondary)]"
          >
            <Settings className="h-3.5 w-3.5" />
            <span className="hidden lg:inline">设置</span>
          </button>

          <button
            type="button"
            onClick={requestShutdown}
            disabled={shuttingDown}
            title="安全退出 gcdwork 后台服务"
            className="aw-btn aw-btn-danger h-7.5 px-2.5"
          >
            <Power className="h-3.5 w-3.5" />
            <span className="hidden xl:inline">{shuttingDown ? '退出中…' : '退出'}</span>
          </button>
        </div>
      </header>

      {/* ==================== PAGE BODY ==================== */}
      {activePage === 'billing' ? (
        <BillingPage
          summary={billingSummary}
          budgetStatus={budgetStatus}
          agents={settings?.agents}
          loading={billingLoading}
          range={billingRange}
          runQuery={billingRunQuery}
          onRunQueryChange={setBillingRunQuery}
          onRangeChange={(next) => {
            setBillingRange(next);
            setBillingRunQuery((current) => ({ ...current, page: 1 }));
          }}
          onRefresh={() => void refreshBilling()}
          onOpenTask={(taskId) => {
            setSelectedTaskId(taskId);
            switchPage('workbench');
          }}
          onCancelRun={(runId) => {
            void api
              .cancelRun(runId)
              .then(() => {
                notify('ok', '已发送停止信号');
                void refreshBilling();
              })
              .catch((err) => notify('err', err instanceof Error ? err.message : String(err)));
          }}
          onToggleBudget={
            settings
              ? async (enabled) => {
                  try {
                    const saved = await api.saveSettings({
                      ...settings,
                      budget: { ...settings.budget, enabled }
                    });
                    setSettings(saved);
                    setBudgetStatus(await api.getBudgetStatus());
                    notify('ok', enabled ? '已开启预算与消耗护栏' : '已关闭预算与消耗护栏');
                  } catch (err) {
                    notify('err', err instanceof Error ? err.message : String(err));
                  }
                }
              : undefined
          }
          onOpenBudgetSettings={() => {
            setSettingsFocusSection(null);
            setShowSettings(true);
          }}
        />
      ) : (
        <div className="flex flex-1 min-h-0 overflow-hidden">
          {/* Desktop Persistent Left Sidebar */}
          <aside className="hidden w-[260px] shrink-0 border-r border-[var(--border-subtle)] lg:block">
            {sidebarContent}
          </aside>

          {/* Mobile / Tablet Slide-Over Sidebar Drawer */}
          {mobileSidebarOpen && (
            <div
              className="fixed inset-0 z-40 flex backdrop-blur-xs lg:hidden"
              style={{ background: 'var(--bg-backdrop)' }}
              onClick={(e) => {
                if (e.target === e.currentTarget) setMobileSidebarOpen(false);
              }}
            >
              <div className="h-full w-[280px] max-w-[85vw] border-r border-[var(--border-strong)] shadow-2xl">
                {sidebarContent}
              </div>
            </div>
          )}

          {/* Main Workspace Area */}
          <main className="flex flex-1 min-w-0 overflow-hidden bg-[var(--bg-app)]">
            {!selectedTaskId ? (
              settings && homeDraft ? (
                <HomeComposer
                  projects={projects}
                  activeProjectId={selectedProjectId}
                  settings={settings}
                  health={health}
                  agentRuntime={agentRuntime}
                  budgetStatus={budgetStatus}
                  avatars={avatars}
                  draft={homeDraft}
                  onDraftChange={(updater) => setHomeDraft((prev) => (prev ? updater(prev) : prev))}
                  onWorkspacePrepared={(project, notice) => {
                    void refreshProjects();
                    if (project) setSelectedProjectId(project.id);
                    if (notice) notify('ok', notice);
                  }}
                  onOpenProjects={() => setShowProjects(true)}
                  onOpenQuota={() => setShowQuotaPopover(true)}
                  onOpenBilling={() => switchPage('billing')}
                  onCreate={async (payload) => {
                    const res = await api.createTask(payload);
                    setSelectedTaskId(res.task.id);
                    void refreshProjects();
                    if (res.startError) notify('err', `任务已创建，自动派发失败：${res.startError}`);
                    else notify('ok', `已创建任务 ${res.task.id}`);
                  }}
                />
              ) : (
                <div role="status" className="m-auto p-6 text-xs text-[var(--text-muted)]">
                  正在连接 gcdwork 工作台…
                </div>
              )
            ) : !detail ? (
              <div role="status" className="m-auto p-6 text-xs text-[var(--text-muted)]">
                {detailError?.taskId === selectedTaskId ? detailError.message : '正在读取任务详情…'}
              </div>
            ) : (
              /* ==================== TASK WORKSPACE: QQ CHAT (LEFT) + POP-OUT PANEL (RIGHT) + MINI RAIL (FAR RIGHT) ==================== */
              <div className="flex flex-1 min-w-0 overflow-hidden">
                {/* 1. Primary QQ-Style Chat Column (narrows smoothly when right panel is open) */}
                <section className="flex flex-1 min-w-0 flex-col overflow-hidden bg-[var(--bg-app)]">
                  {/* Compact Task Header */}
                  <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                      <h2 className="truncate text-sm font-semibold tracking-tight text-[var(--text-primary)]">
                        {detail.task.title}
                      </h2>
                      <span
                        className="shrink-0 rounded-full border px-2 py-0.5 text-[10.5px] font-semibold"
                        style={{
                          color: STATUS_META[detail.task.status].fg,
                          background: STATUS_META[detail.task.status].bg,
                          borderColor: STATUS_META[detail.task.status].border
                        }}
                      >
                        {STATUS_META[detail.task.status].label}
                      </span>
                      {activeTaskProject && (
                        <span className="hidden items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] sm:inline-flex">
                          <FolderGit2 className="h-3 w-3 text-[var(--text-muted)]" />
                          {activeTaskProject.name}
                        </span>
                      )}
                      <span className="hidden items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)] md:inline-flex">
                        {isPerAgentTask ? (
                          <Swords className="h-3 w-3 text-[var(--success)]" />
                        ) : (
                          <GitBranch className="h-3 w-3 text-[var(--text-muted)]" />
                        )}
                        {isPerAgentTask
                          ? `并行赛马 · ${activePerAgentWorkspaces.length}/${perAgentWorkspaces.length} 活跃`
                          : (detail.task.branchName ?? '直接目录')}
                      </span>
                      <span className="hidden font-mono text-[11px] text-[var(--text-muted)] xl:inline">
                        接力 {detail.task.hopCount}/{detail.task.maxHops}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {taskTotals.tokens > 0 && (
                        <div
                          className="hidden shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1 font-mono text-[10.5px] text-[var(--text-muted)] tabular-nums xl:block"
                          title={`累计 ${taskTotals.tokens.toLocaleString()} Token（含每次调用的缓存读取）\n未缓存输入 ${taskTotals.input.toLocaleString()} · 缓存读取 ${taskTotals.cached.toLocaleString()} · 输出 ${taskTotals.output.toLocaleString()}`}
                        >
                          {formatTokens(taskTotals.tokens)} tok
                          {taskTotals.cached > 0 &&
                            ` · 含缓存 ${((100 * taskTotals.cached) / taskTotals.tokens).toFixed(1)}%`}
                          {taskTotals.costUsd > 0 ? ` · ${formatMoney(taskTotals.costUsd, 'USD')}` : ''}
                          {taskTotals.costCny > 0 ? ` · ${formatMoney(taskTotals.costCny, 'CNY')}` : ''}
                        </div>
                      )}

                      <button
                        type="button"
                        onClick={() => setShowDirectDispatch(true)}
                        className="aw-btn aw-btn-primary h-7.5 px-2.5 text-[11.5px]"
                      >
                        <Play className="h-3 w-3" />
                        <span className="hidden sm:inline">直接派发</span>
                      </button>

                      <button
                        type="button"
                        onClick={requestDeleteTask}
                        title="删除任务"
                        aria-label="删除任务"
                        className="aw-btn aw-btn-danger h-7.5 w-7.5 p-0"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Pinned Structured Approval / Circuit-Breaker Card */}
                  {(detail.task.status === 'waiting_approval' || detail.task.status === 'halted') && (
                    <div className="shrink-0 max-h-[42vh] overflow-y-auto border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-4 py-3">
                      <ApprovalCard
                        task={detail.task}
                        agents={settings?.agents}
                        busy={approvalBusy}
                        onResolve={handleApproval}
                      />
                    </div>
                  )}

                  {/* QQ-Style Full-Width Left/Right Chat Stream */}
                  <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
                    <div className="mx-auto flex w-full max-w-[1160px] flex-col gap-4">
                      {detail.olderMessages && (
                        <button
                          type="button"
                          disabled={loadingOlder === detail.task.id}
                          onClick={() => void loadOlderMessages()}
                          className="aw-btn mx-auto block px-3.5 py-1.5 text-xs"
                        >
                          {loadingOlder === detail.task.id ? '正在加载…' : '加载更多早期消息'}
                        </button>
                      )}

                      {detail.messages.length === 0 && (
                        <div className="my-12 rounded-2xl border border-dashed border-[var(--border-subtle)] p-8 text-center text-xs text-[var(--text-muted)]">
                          暂无对话记录。你可以在下方选择目标 Agent 发送指令，或点击右上角「直接派发」。
                        </div>
                      )}

                      {detail.messages.map((m) => {
                        const fromMeta = metaOf(m.fromAgent);
                        const toMeta = metaOf(m.toAgent);
                        const isSystem = m.fromAgent === 'system';
                        const isHuman = m.fromAgent === 'human';
                        const isApproval = m.kind === 'approval_request';

                        if (isSystem) {
                          return (
                            <div key={m.id} className="flex justify-center py-0.5">
                              <div className="max-w-[86%] rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-1.5 text-[11px] text-[var(--text-secondary)]">
                                <div className="flex flex-wrap items-center justify-center gap-1.5 text-[10px] text-[var(--text-muted)] mb-0.5">
                                  <span className="font-mono">{m.kind}</span>
                                  <span>·</span>
                                  <span className="font-mono">{new Date(m.createdAt).toLocaleTimeString()}</span>
                                  {m.artifactId && (
                                    <button
                                      type="button"
                                      onClick={() => setOpenPanel('blackboard')}
                                      className="font-mono text-[var(--info)] hover:underline"
                                    >
                                      📎 {m.artifactId}
                                    </button>
                                  )}
                                </div>
                                <div className="text-center">
                                  <MarkdownView content={m.content} />
                                </div>
                              </div>
                            </div>
                          );
                        }

                        if (isHuman) {
                          return (
                            <div key={m.id} className="flex flex-row-reverse items-start gap-2.5">
                              <ParticipantAvatar
                                id="human"
                                agents={settings?.agents}
                                avatars={avatars}
                                size={34}
                                onClick={openAvatarSettings}
                                className="mt-0.5"
                              />
                              <div className="flex min-w-0 max-w-[82%] flex-col items-end">
                                <div className="mb-1 flex flex-wrap items-center justify-end gap-1.5 text-[11px]">
                                  <span className="font-mono text-[10px] text-[var(--text-muted)]">
                                    {new Date(m.createdAt).toLocaleTimeString()}
                                  </span>
                                  {m.artifactId && (
                                    <button
                                      type="button"
                                      onClick={() => setOpenPanel('blackboard')}
                                      className="rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-primary)] hover:underline"
                                    >
                                      📎 {m.artifactId}
                                    </button>
                                  )}
                                  <span
                                    className="rounded border px-1.5 py-0.2 text-[10px] font-medium"
                                    style={{
                                      color: toMeta.color,
                                      background: toMeta.soft,
                                      borderColor: toMeta.border
                                    }}
                                  >
                                    @{toMeta.label}
                                  </span>
                                  <span className="font-semibold text-[var(--text-primary)]">{fromMeta.label}</span>
                                </div>
                                <div className="aw-bubble-me px-3.5 py-2.5 text-xs">
                                  <div className="aw-bubble-me-prose">
                                    <MarkdownView content={m.content} />
                                  </div>
                                </div>
                              </div>
                            </div>
                          );
                        }

                        return (
                          <div key={m.id} className="flex items-start gap-2.5">
                            <ParticipantAvatar
                              id={m.fromAgent}
                              agents={settings?.agents}
                              avatars={avatars}
                              size={34}
                              onClick={openAvatarSettings}
                              className="mt-0.5"
                            />
                            <div className="flex min-w-0 max-w-[82%] flex-col items-start">
                              <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                                <span className="font-semibold text-[var(--text-primary)]">{fromMeta.label}</span>
                                <span className="text-[var(--text-muted)]">→</span>
                                <span
                                  className="rounded border px-1.5 py-0.2 text-[10px] font-medium"
                                  style={{
                                    color: toMeta.color,
                                    background: toMeta.soft,
                                    borderColor: toMeta.border
                                  }}
                                >
                                  {toMeta.label}
                                </span>
                                <span className="rounded bg-[var(--bg-hover)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-muted)]">
                                  {m.kind}
                                </span>
                                {m.artifactId && (
                                  <button
                                    type="button"
                                    onClick={() => setOpenPanel('blackboard')}
                                    className="rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-primary)] hover:underline"
                                  >
                                    📎 {m.artifactId}
                                  </button>
                                )}
                                <span className="font-mono text-[10px] text-[var(--text-muted)]">
                                  {new Date(m.createdAt).toLocaleTimeString()}
                                </span>
                              </div>
                              <div
                                className="aw-bubble-agent px-3.5 py-2.5 text-xs"
                                style={
                                  isApproval
                                    ? {
                                        borderColor: 'var(--warning-border)',
                                        background: 'var(--warning-soft)'
                                      }
                                    : undefined
                                }
                              >
                                <MarkdownView content={m.content} />
                              </div>
                            </div>
                          </div>
                        );
                      })}
                      <div ref={messagesEndRef} />
                    </div>
                  </div>

                  {/* Bottom IM Chat Composer */}
                  <div className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-app)] px-4 py-3 sm:px-6">
                    <form
                      onSubmit={handleSendMessage}
                      className="aw-composer mx-auto max-w-[1160px] rounded-2xl p-2.5"
                    >
                      <div className="mb-2 flex flex-wrap items-center gap-1.5">
                        <ParticipantAvatar
                          id="human"
                          agents={settings?.agents}
                          avatars={avatars}
                          size={22}
                          onClick={openAvatarSettings}
                        />
                        <span className="text-[11px] text-[var(--text-muted)]">发给：</span>
                        {([...enabledAgentIds, 'all'] as ParticipantId[]).map((pid) => {
                          const active = targetAgent === pid;
                          const meta = metaOf(pid);
                          return (
                            <button
                              key={pid}
                              type="button"
                              onClick={() => setTargetAgent(pid)}
                              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
                                active
                                  ? 'border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)] font-semibold'
                                  : 'border-[var(--border-subtle)] bg-transparent text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                              }`}
                            >
                              {pid !== 'all' && (
                                <ParticipantAvatar id={pid} agents={settings?.agents} avatars={avatars} size={15} />
                              )}
                              {meta.label}
                            </button>
                          );
                        })}
                        <span className="ml-auto hidden text-[10.5px] text-[var(--text-muted)] sm:inline">
                          Ctrl + Enter 发送唤醒
                        </span>
                      </div>

                      <div className="flex items-end gap-2">
                        <textarea
                          rows={2}
                          value={messageText}
                          onChange={(e) => setMessageText(e.target.value)}
                          onKeyDown={(e) => {
                            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                              e.preventDefault();
                              void handleSendMessage();
                            }
                          }}
                          placeholder={`给 ${metaOf(targetAgent).label} 发消息或评审意见，发送后自动唤醒执行…`}
                          className="max-h-32 min-h-[38px] flex-1 resize-none border-0 bg-transparent px-1 py-1 text-xs leading-relaxed text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none"
                        />
                        <button
                          type="submit"
                          disabled={!messageText.trim()}
                          className="aw-btn aw-btn-primary h-8.5 shrink-0 px-3.5"
                        >
                          <Send className="h-3.5 w-3.5" />
                          <span className="hidden sm:inline">发送唤醒</span>
                        </button>
                      </div>
                    </form>
                  </div>
                </section>

                {/* 2. Right-Anchored Slide-Out Work Panel (Desktop inline split pushing chat left) */}
                {openPanel && (
                  <>
                    <aside
                      aria-label={rightPanelMeta[openPanel].title}
                      className="aw-pane-slide-right hidden lg:flex w-[56%] min-w-[420px] max-w-[820px] shrink-0 flex-col border-l border-[var(--border-subtle)] bg-[var(--bg-app)]"
                    >
                      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5">
                        <div className="flex min-w-0 items-center gap-2">
                          {(() => {
                            const Icon = rightPanelMeta[openPanel].icon;
                            return <Icon className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />;
                          })()}
                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold text-[var(--text-primary)]">
                              {rightPanelMeta[openPanel].title}
                            </div>
                            <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                              {rightPanelMeta[openPanel].subtitle}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setOpenPanel(null)}
                          title="收起右侧面板 (Esc)"
                          aria-label="收起右侧面板"
                          className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <X className="h-4 w-4" />
                        </button>
                      </div>
                      {renderRightPanelBody()}
                    </aside>

                    {/* Mobile / Tablet Slide-Over Right Panel (<lg) */}
                    <div
                      className="fixed inset-0 z-40 flex justify-end backdrop-blur-xs lg:hidden"
                      style={{ background: 'var(--bg-backdrop)' }}
                      onClick={(e) => {
                        if (e.target === e.currentTarget) setOpenPanel(null);
                      }}
                    >
                      <div className="aw-pane-slide-right flex h-full w-full max-w-[92vw] flex-col border-l border-[var(--border-strong)] bg-[var(--bg-app)] shadow-2xl">
                        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5">
                          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                            {rightPanelMeta[openPanel].title}
                          </span>
                          <button
                            type="button"
                            onClick={() => setOpenPanel(null)}
                            aria-label="关闭面板"
                            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                          >
                            <X className="h-4 w-4" />
                          </button>
                        </div>
                        {renderRightPanelBody()}
                      </div>
                    </div>
                  </>
                )}

                {/* 3. Far-Right Compact Context-Aware Mini Tool Rail */}
                <aside
                  aria-label="任务工具栏"
                  className="flex w-[56px] shrink-0 flex-col items-center justify-between border-l border-[var(--border-subtle)] bg-[var(--bg-sidebar)] py-3"
                >
                  <div className="flex flex-col items-center gap-1.5">
                    {/* ONLY rendered on per_agent parallel race tasks! Zero race buttons on shared tasks! */}
                    {isPerAgentTask && (
                      <button
                        type="button"
                        onClick={() => toggleRightPanel('arena')}
                        title="并行赛马面板（多分支对比与 AI 裁判）"
                        className={`aw-rail-btn ${openPanel === 'arena' ? 'aw-rail-btn-active' : ''}`}
                      >
                        <Swords className="h-4 w-4" />
                        <span>赛马</span>
                        {perAgentWorkspaces.length > 0 && (
                          <span className="absolute right-1 top-1 rounded-full bg-[var(--success-soft)] px-1 font-mono text-[9px] font-semibold text-[var(--success)]">
                            {activePerAgentWorkspaces.length}
                          </span>
                        )}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => toggleRightPanel('diff')}
                      title="代码 Diff · 验收 · 行内批注 · 合并"
                      className={`aw-rail-btn ${openPanel === 'diff' ? 'aw-rail-btn-active' : ''}`}
                    >
                      <FileCode2 className="h-4 w-4" />
                      <span>Diff</span>
                      {diffComments.length > 0 ? (
                        <span className="absolute right-1 top-1 rounded-full bg-[var(--accent)] px-1 font-mono text-[9px] font-semibold text-[var(--accent-fg)]">
                          {diffComments.length}
                        </span>
                      ) : currentVerification ? (
                        <span
                          className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full"
                          style={{
                            background: currentVerification.status === 'passed' ? 'var(--success)' : 'var(--danger)'
                          }}
                        />
                      ) : null}
                    </button>

                    <button
                      type="button"
                      onClick={() => toggleRightPanel('logs')}
                      title="实时运行日志（支持分 AI 筛选与自动跟随）"
                      className={`aw-rail-btn ${openPanel === 'logs' ? 'aw-rail-btn-active' : ''}`}
                    >
                      <Terminal className="h-4 w-4" />
                      <span>日志</span>
                      {anyRunRunning ? (
                        <span
                          className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full animate-pulse"
                          style={{ background: 'var(--info)' }}
                        />
                      ) : detail.runs.length > 0 ? (
                        <span className="absolute right-1 top-1 rounded-full bg-[var(--bg-active)] px-1 font-mono text-[9px] text-[var(--text-secondary)]">
                          {detail.runs.length}
                        </span>
                      ) : null}
                    </button>

                    <button
                      type="button"
                      onClick={() => toggleRightPanel('blackboard')}
                      title="共享黑板产物与文件租约锁"
                      className={`aw-rail-btn ${openPanel === 'blackboard' ? 'aw-rail-btn-active' : ''}`}
                    >
                      <Layers className="h-4 w-4" />
                      <span>黑板</span>
                      {detail.artifacts.length > 0 && (
                        <span className="absolute right-1 top-1 rounded-full bg-[var(--bg-active)] px-1 font-mono text-[9px] text-[var(--text-secondary)]">
                          {detail.artifacts.length}
                        </span>
                      )}
                      {detail.leases.length > 0 && (
                        <span
                          className="absolute left-1.5 top-1.5 h-1.5 w-1.5 rounded-full"
                          style={{ background: 'var(--warning)' }}
                        />
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => toggleRightPanel('config')}
                      title="任务概览与角色模型覆盖"
                      className={`aw-rail-btn ${openPanel === 'config' ? 'aw-rail-btn-active' : ''}`}
                    >
                      <SlidersHorizontal className="h-4 w-4" />
                      <span>任务</span>
                      {taskOverrideCount > 0 && (
                        <span className="absolute right-1 top-1 rounded-full bg-[var(--accent)] px-1 font-mono text-[9px] font-semibold text-[var(--accent-fg)]">
                          {taskOverrideCount}
                        </span>
                      )}
                    </button>
                  </div>

                  {openPanel && (
                    <button
                      type="button"
                      onClick={() => setOpenPanel(null)}
                      title="收起右侧面板"
                      className="aw-rail-btn"
                    >
                      <PanelRightClose className="h-4 w-4" />
                      <span>收起</span>
                    </button>
                  )}
                </aside>
              </div>
            )}
          </main>
        </div>
      )}

      {/* ==================== Toast Notification ==================== */}
      {toast && (
        <div
          className="aw-popover fixed bottom-5 right-5 z-[70] flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-medium"
          style={{
            borderColor: toast.kind === 'ok' ? 'var(--success-border)' : 'var(--danger-border)',
            color: toast.kind === 'ok' ? 'var(--success)' : 'var(--danger)'
          }}
        >
          {toast.kind === 'ok' ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="text-[var(--text-primary)]">{toast.text}</span>
        </div>
      )}

      {/* ==================== Modals & Drawers ==================== */}
      {showCommandPalette && (
        <CommandPalette
          tasks={tasks}
          theme={theme}
          onClose={() => setShowCommandPalette(false)}
          onGoHome={openHomeComposer}
          onSelectTask={(id) => {
            setSelectedTaskId(id);
            switchPage('workbench');
          }}
          onOpenBilling={() => switchPage('billing')}
          onOpenProjects={() => setShowProjects(true)}
          onOpenSettings={() => {
            setSettingsFocusSection(null);
            setShowSettings(true);
          }}
          onOpenQuota={() => setShowQuotaPopover(true)}
          onToggleTheme={toggleTheme}
        />
      )}

      {showDirectDispatch && detail && settings && (
        <DirectDispatchModal
          agents={settings.agents}
          defaultAgent={detail.task.leadAgent}
          onClose={() => setShowDirectDispatch(false)}
          onDispatch={handleDirectDispatch}
        />
      )}

      {confirmDialog && (
        <ConfirmModal
          dialog={confirmDialog}
          onClose={() => setConfirmDialog((current) => (current === confirmDialog ? null : current))}
        />
      )}

      {showProjects && (
        <ProjectsModal
          projects={projects}
          agents={settings?.agents}
          onClose={() => setShowProjects(false)}
          onCreate={async (payload) => {
            const created = await api.createProject(payload);
            await refreshProjects();
            setSelectedProjectId(created.id);
            notify('ok', `已添加项目「${created.name}」`);
          }}
          onUpdate={async (id, payload) => {
            const updated = await api.updateProject(id, payload);
            await refreshProjects();
            notify('ok', `已更新项目「${updated.name}」`);
          }}
          onDelete={async (id) => {
            await api.deleteProject(id);
            await refreshProjects();
            notify('ok', '已移除项目收藏');
          }}
        />
      )}

      {serverStopped && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 backdrop-blur-sm"
          style={{ background: 'var(--bg-backdrop)' }}
        >
          <div className="aw-popover w-full max-w-md rounded-2xl p-6 text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] text-[var(--text-primary)]">
              <Power className="h-6 w-6" />
            </div>
            <h2 className="mt-4 text-base font-semibold text-[var(--text-primary)]">gcdwork 服务已安全退出</h2>
            <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
              所有后台 Agent 子进程已清理，数据库状态已安全落盘。现在可以更新代码或重新构建。
            </p>
            <div className="mt-4 space-y-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3 text-left text-[11px] text-[var(--text-secondary)]">
              <div>
                • 双击项目根目录下的 <code className="font-mono text-[var(--text-primary)]">启动gcdwork.cmd</code> 立即启动
              </div>
              <div>
                • 双击项目根目录下的 <code className="font-mono text-[var(--text-primary)]">更新并重启gcdwork.cmd</code> 构建并重启
              </div>
              <div>
                • 或终端运行 <code className="font-mono text-[var(--text-primary)]">npm.cmd run restart</code>
              </div>
            </div>
            <button
              type="button"
              onClick={async () => {
                try {
                  await api.getHealth();
                  setServerStopped(false);
                  void refreshTopState();
                  void refreshRuntime(true);
                } catch {
                  notify('err', '服务尚未重新启动，请先运行启动脚本。');
                }
              }}
              className="aw-btn aw-btn-primary mt-5 px-4 py-2"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              重新连接
            </button>
          </div>
        </div>
      )}

      {showSettings && settings && (
        <SettingsDrawer
          settings={settings}
          mcpUrl={mcpUrl}
          theme={theme}
          avatars={avatars}
          focusSection={settingsFocusSection}
          onThemeChange={setTheme}
          onUploadAvatar={async (participantId, dataUrl) => {
            const res = await api.uploadAvatar(participantId, dataUrl);
            setAvatars(res.avatars);
            notify('ok', `已更新 ${metaOf(participantId).label} 的自定义头像`);
          }}
          onDeleteAvatar={async (participantId) => {
            const res = await api.deleteAvatar(participantId);
            setAvatars(res.avatars);
            notify('ok', `已恢复 ${metaOf(participantId).label} 的默认头像`);
          }}
          onClose={() => {
            setShowSettings(false);
            setSettingsFocusSection(null);
          }}
          onSave={async (next) => {
            setSettings(await api.saveSettings(next));
            void refreshRuntime(true);
            const h = await api.getHealth();
            setHealth(h);
            notify('ok', '配置已保存');
          }}
          onCreateAgent={async (payload) => {
            const res = await api.createAgent(payload);
            setSettings(res.settings);
            void refreshRuntime(true);
            void api.getHealth().then(setHealth).catch(() => undefined);
            notify('ok', `已添加自定义 Agent「${res.agent.name}」`);
            return res.settings;
          }}
          onDeleteAgent={async (id) => {
            const res = await api.deleteAgent(id);
            setSettings(res.settings);
            void refreshRuntime(true);
            void api.getHealth().then(setHealth).catch(() => undefined);
            notify('ok', `已删除自定义 Agent「${id}」`);
            return res.settings;
          }}
        />
      )}
    </div>
  );
}
