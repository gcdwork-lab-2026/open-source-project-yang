import { useEffect, useRef, useState } from 'react';
import { X, Save, Copy, Check, ShieldAlert, Moon, Sun, Plus, Trash2, Upload, RotateCcw, Image as ImageIcon } from 'lucide-react';
import { ADAPTER_KIND_LABELS } from '../agentMeta';
import { ParticipantAvatar } from './ParticipantAvatar';
import type { AdapterKind, AgentConfig, AgentId, BillingMode, WorkbenchSettings } from '../types';

interface Props {
  settings: WorkbenchSettings;
  mcpUrl: string;
  theme: 'dark' | 'light';
  avatars: Record<string, string>;
  focusSection?: 'avatars' | null;
  onThemeChange: (next: 'dark' | 'light') => void;
  onUploadAvatar: (participantId: string, dataUrl: string) => Promise<void>;
  onDeleteAvatar: (participantId: string) => Promise<void>;
  onClose: () => void;
  onSave: (next: WorkbenchSettings) => Promise<void>;
  onCreateAgent: (payload: {
    id: string;
    name: string;
    role: string;
    adapterKind: AdapterKind;
    billingMode: BillingMode;
    binaryPath?: string;
    model?: string | null;
    color?: string;
    apiBaseUrl?: string | null;
    apiKeyEnvVar?: string | null;
    argsTemplate?: string[] | null;
    inputMode?: 'stdin' | 'arg';
  }) => Promise<WorkbenchSettings>;
  onDeleteAgent: (id: AgentId) => Promise<WorkbenchSettings>;
}

const CUSTOM_COLORS = ['#8b5cf6', '#ec4899', '#14b8a6', '#f97316', '#22c55e', '#3b82f6'];

export function SettingsDrawer({
  settings,
  mcpUrl,
  theme,
  avatars,
  focusSection,
  onThemeChange,
  onUploadAvatar,
  onDeleteAvatar,
  onClose,
  onSave,
  onCreateAgent,
  onDeleteAgent
}: Props) {
  const [draft, setDraft] = useState<WorkbenchSettings>(() => structuredClone(settings));
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [avatarBusyId, setAvatarBusyId] = useState<string | null>(null);
  const avatarsSectionRef = useRef<HTMLDivElement>(null);

  // Add Custom Agent inline form state
  const [showAddAgent, setShowAddAgent] = useState(false);
  const [newId, setNewId] = useState('');
  const [newName, setNewName] = useState('');
  const [newKind, setNewKind] = useState<AdapterKind>('generic_cli');
  const [newBilling, setNewBilling] = useState<BillingMode>('api');
  const [newBinary, setNewBinary] = useState('');
  const [newBaseUrl, setNewBaseUrl] = useState('http://127.0.0.1:11434/v1');
  const [newKeyEnv, setNewKeyEnv] = useState('');
  const [newModel, setNewModel] = useState('');
  const [newArgsTemplate, setNewArgsTemplate] = useState('');
  const [newRole, setNewRole] = useState('并行开发与专项排查');
  const [newColor, setNewColor] = useState(CUSTOM_COLORS[0]);
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  useEffect(() => {
    if (focusSection === 'avatars') {
      avatarsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [focusSection]);

  const handleAvatarFilePicked = (participantId: string, file: File | null) => {
    if (!file) return;
    const allowed = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
    if (!allowed.includes(file.type)) {
      setError('仅支持 PNG、JPG、WebP 或 GIF 图片作为头像。');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setError('头像图片大小不能超过 2MB。');
      return;
    }
    setError(null);
    setAvatarBusyId(participantId);
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const dataUrl = typeof reader.result === 'string' ? reader.result : '';
        if (!dataUrl) throw new Error('读取图片失败');
        await onUploadAvatar(participantId, dataUrl);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setAvatarBusyId(null);
      }
    };
    reader.onerror = () => {
      setError('读取本地图片失败');
      setAvatarBusyId(null);
    };
    reader.readAsDataURL(file);
  };

  const handleResetAvatar = async (participantId: string) => {
    setError(null);
    setAvatarBusyId(participantId);
    try {
      await onDeleteAvatar(participantId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAvatarBusyId(null);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving && !creatingAgent) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, saving, creatingAgent]);

  const updateAgent = <K extends keyof AgentConfig>(id: AgentId, field: K, value: AgentConfig[K]) => {
    setDraft((prev) => ({
      ...prev,
      agents: {
        ...prev.agents,
        [id]: { ...prev.agents[id], [field]: value }
      }
    }));
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave(draft);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleCreateCustomAgent = async () => {
    setError(null);
    setCreatingAgent(true);
    try {
      const parsedTemplate = newArgsTemplate.trim()
        ? newArgsTemplate.trim().split(/\s+/).filter(Boolean)
        : null;
      const saved = await onCreateAgent({
        id: newId.trim().toLowerCase(),
        name: newName.trim(),
        role: newRole.trim() || '自定义协作 Agent',
        adapterKind: newKind,
        billingMode: newBilling,
        binaryPath: newKind === 'openai_compatible' ? '' : newBinary.trim(),
        model: newModel.trim() || null,
        color: newColor,
        apiBaseUrl: newKind === 'openai_compatible' ? newBaseUrl.trim() : null,
        apiKeyEnvVar: newKind === 'openai_compatible' ? (newKeyEnv.trim() || null) : null,
        argsTemplate: newKind === 'generic_cli' ? parsedTemplate : null,
        inputMode: 'stdin'
      });
      setDraft(structuredClone(saved));
      setNewId('');
      setNewName('');
      setNewBinary('');
      setNewKeyEnv('');
      setNewModel('');
      setNewArgsTemplate('');
      setShowAddAgent(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingAgent(false);
    }
  };

  const handleDeleteCustomAgent = async (id: AgentId) => {
    setError(null);
    setDeletingId(id);
    try {
      const saved = await onDeleteAgent(id);
      setDraft(structuredClone(saved));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingId(null);
    }
  };

  const copyMcp = () => {
    void navigator.clipboard?.writeText(mcpUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const agentList = Object.values(draft.agents);

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end backdrop-blur-xs"
      style={{ background: 'var(--bg-backdrop)' }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving && !creatingAgent) onClose();
      }}
    >
      <div className="flex h-full w-full max-w-lg flex-col border-l border-[var(--border-strong)] bg-[var(--bg-elevated)] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">工作台与 Agent 配置</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-5">
          {error && (
            <div
              role="alert"
              className="rounded-lg border px-3 py-2 text-xs"
              style={{
                borderColor: 'var(--danger-border)',
                background: 'var(--danger-soft)',
                color: 'var(--danger)'
              }}
            >
              {error}
            </div>
          )}

          {/* Theme Appearance Switcher */}
          <div className="space-y-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">界面外观主题</h3>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => onThemeChange('dark')}
                className={`flex items-center gap-2.5 rounded-xl border p-3 text-left transition ${
                  theme === 'dark'
                    ? 'border-[var(--border-strong)] bg-[var(--bg-active)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                }`}
              >
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-white/15 bg-[#111113] text-white">
                  <Moon className="h-4 w-4" />
                </span>
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[var(--text-primary)]">Obsidian 炭黑</div>
                  <div className="text-[10.5px] text-[var(--text-muted)]">单色炭黑暗色工作室</div>
                </div>
              </button>
              <button
                type="button"
                onClick={() => onThemeChange('light')}
                className={`flex items-center gap-2.5 rounded-xl border p-3 text-left transition ${
                  theme === 'light'
                    ? 'border-[var(--border-strong)] bg-[var(--bg-active)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                }`}
              >
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-zinc-300 bg-[#FAFAFA] text-[#111113]">
                  <Sun className="h-4 w-4" />
                </span>
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[var(--text-primary)]">Swiss 冷白</div>
                  <div className="text-[10.5px] text-[var(--text-muted)]">单色纸感清爽亮色</div>
                </div>
              </button>
            </div>
          </div>

          {/* Custom Local Image Avatars Section */}
          <div
            ref={avatarsSectionRef}
            className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-3.5"
          >
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-primary)]">
                  <ImageIcon className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                  对话头像自定义（本地图片）
                </h3>
                <p className="mt-0.5 text-[10.5px] text-[var(--text-muted)]">
                  支持 PNG / JPG / WebP / GIF（≤ 2MB），保存在本地并实时同步到聊天流、日志与赛马卡片。
                </p>
              </div>
            </div>

            <div className="space-y-2">
              {[
                { id: 'human', name: '我 (中控)', subtitle: '右侧气泡头像' },
                ...agentList.map((a) => ({ id: a.id, name: a.name, subtitle: a.role }))
              ].map((item) => {
                const hasCustom = Boolean(avatars[item.id]);
                const busyThis = avatarBusyId === item.id;
                const inputId = `avatar-upload-${item.id}`;
                return (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <ParticipantAvatar
                        id={item.id}
                        agents={draft.agents}
                        avatars={avatars}
                        size={34}
                      />
                      <div className="min-w-0">
                        <div className="truncate text-xs font-semibold text-[var(--text-primary)]">{item.name}</div>
                        <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                          {hasCustom ? '已使用自定义图片' : item.subtitle}
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <input
                        id={inputId}
                        type="file"
                        accept="image/png,image/jpeg,image/webp,image/gif"
                        className="hidden"
                        disabled={busyThis}
                        onChange={(e) => {
                          const file = e.target.files?.[0] ?? null;
                          e.target.value = '';
                          handleAvatarFilePicked(item.id, file);
                        }}
                      />
                      <label
                        htmlFor={inputId}
                        className={`aw-btn h-7 cursor-pointer px-2.5 text-[11px] ${busyThis ? 'opacity-50 pointer-events-none' : ''}`}
                      >
                        <Upload className="h-3 w-3" />
                        {busyThis ? '上传中…' : hasCustom ? '更换' : '上传图片'}
                      </label>
                      {hasCustom && (
                        <button
                          type="button"
                          disabled={busyThis}
                          onClick={() => void handleResetAvatar(item.id)}
                          title="恢复默认字母头像"
                          className="aw-btn h-7 px-2 text-[11px] text-[var(--text-secondary)]"
                        >
                          <RotateCcw className="h-3 w-3" />
                          重置
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-3.5">
            <div className="text-xs font-semibold text-[var(--text-primary)]">共享 Streamable HTTP MCP 总线地址</div>
            <div className="mt-1.5 flex items-center gap-2">
              <code className="flex-1 truncate rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]">
                {mcpUrl}
              </code>
              <button type="button" onClick={copyMcp} className="aw-btn px-2.5 py-1.5">
                {copied ? <Check className="h-3.5 w-3.5 text-[var(--success)]" /> : <Copy className="h-3.5 w-3.5" />}
                {copied ? '已复制' : '复制'}
              </button>
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-[var(--text-muted)]">
              Codex、Antigravity、DeepSeek 与 Claude Code 均自动挂载此 MCP 总线；自定义 CLI 可通过环境变量接入或使用零依赖 CLI 总线兜底。
            </p>
          </div>

          <div className="space-y-3">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              全局默认与防死循环熔断
            </h3>
            <div>
              <label className="mb-1 block text-xs text-[var(--text-secondary)]">默认代码仓库路径</label>
              <input
                value={draft.defaultRepoPath}
                onChange={(e) => setDraft({ ...draft, defaultRepoPath: e.target.value })}
                className="aw-input w-full px-3 py-1.5 font-mono text-xs"
              />
            </div>

            <div className="grid grid-cols-3 gap-2.5">
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">最大互聊轮数</label>
                <input
                  type="number"
                  min={1}
                  max={30}
                  value={draft.maxAgentHops}
                  onChange={(e) => setDraft({ ...draft, maxAgentHops: Number(e.target.value) })}
                  className="aw-input w-full px-2.5 py-1.5 text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">连续失败熔断</label>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={draft.maxConsecutiveFailures}
                  onChange={(e) => setDraft({ ...draft, maxConsecutiveFailures: Number(e.target.value) })}
                  className="aw-input w-full px-2.5 py-1.5 text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">单次超时 (秒)</label>
                <input
                  type="number"
                  min={30}
                  max={3600}
                  value={draft.runTimeoutSec}
                  onChange={(e) => setDraft({ ...draft, runTimeoutSec: Number(e.target.value) })}
                  className="aw-input w-full px-2.5 py-1.5 text-xs"
                />
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
              <input
                type="checkbox"
                checked={draft.autoWakeup}
                onChange={(e) => setDraft({ ...draft, autoWakeup: e.target.checked })}
                className="accent-[var(--accent)]"
              />
              启用「推拉自动唤醒」：共享工作树模式下 Agent A 给 Agent B 发消息后自动唤醒 B
            </label>
            <label className="flex cursor-pointer items-start gap-2 text-xs text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={draft.enableFinishTurn}
                onChange={(e) => setDraft({ ...draft, enableFinishTurn: e.target.checked })}
                className="mt-0.5 accent-[var(--accent)]"
              />
              <span>
                启用结构化收尾（试用）
                <span className="mt-1 block text-[11px] text-[var(--text-muted)]">
                  内置 CLI 可用 finish_turn 一次提交产物、消息和状态。运行成功后生效，不自动合并。保存后从下一次运行开始应用。
                </span>
              </span>
            </label>
          </div>

          {/* Budget Guardrails Section (M5) */}
          <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-3.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-primary)]">
                  预算与消耗护栏
                </h3>
                <p className="mt-0.5 text-[10.5px] text-[var(--text-muted)]">
                  达预警比例时发出系统提醒；超额自动挂起进入审批卡或仅预警
                </p>
              </div>
              <label className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(draft.budget?.enabled)}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      budget: {
                        ...(draft.budget ?? {
                          enabled: false,
                          taskMaxTokens: null,
                          taskMaxCostCny: 20,
                          dailyMaxCostCny: 50,
                          countSubscriptionCost: false,
                          softWarnRatio: 0.8,
                          actionOnExceed: 'pause_approval'
                        }),
                        enabled: e.target.checked
                      }
                    })
                  }
                  className="accent-[var(--accent)]"
                />
                启用护栏
              </label>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="mb-1 block text-[10.5px] text-[var(--text-muted)]" title="含缓存命中 Token；留空则仅按金额护栏拦截">
                  单任务 Token（留空不限）
                </label>
                <input
                  type="number"
                  min={1000}
                  step={10000}
                  placeholder="不限"
                  value={draft.budget?.taskMaxTokens ?? ''}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      budget: {
                        ...draft.budget,
                        taskMaxTokens: e.target.value === '' ? null : Math.max(1000, Number(e.target.value))
                      }
                    })
                  }
                  className="aw-input w-full px-2 py-1.5 font-mono text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block text-[10.5px] text-[var(--text-muted)]">单任务上限 (¥)</label>
                <input
                  type="number"
                  min={0.1}
                  step={1}
                  placeholder="不限"
                  value={draft.budget?.taskMaxCostCny ?? ''}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      budget: {
                        ...draft.budget,
                        taskMaxCostCny: e.target.value === '' ? null : Math.max(0.1, Number(e.target.value))
                      }
                    })
                  }
                  className="aw-input w-full px-2 py-1.5 font-mono text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block text-[10.5px] text-[var(--text-muted)]">每日全站上限 (¥)</label>
                <input
                  type="number"
                  min={0.1}
                  step={5}
                  placeholder="不限"
                  value={draft.budget?.dailyMaxCostCny ?? ''}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      budget: {
                        ...draft.budget,
                        dailyMaxCostCny: e.target.value === '' ? null : Math.max(0.1, Number(e.target.value))
                      }
                    })
                  }
                  className="aw-input w-full px-2 py-1.5 font-mono text-xs"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block text-[10.5px] text-[var(--text-muted)]">超额处理策略</label>
                <select
                  value={draft.budget?.actionOnExceed ?? 'pause_approval'}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      budget: {
                        ...draft.budget,
                        actionOnExceed: e.target.value as 'pause_approval' | 'warn_only'
                      }
                    })
                  }
                  className="aw-input w-full px-2 py-1.5 text-xs"
                >
                  <option value="pause_approval">暂停并弹出预算审批卡</option>
                  <option value="warn_only">仅发送提醒，不阻断执行</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[10.5px] text-[var(--text-muted)]">软预警比例 (%)</label>
                <input
                  type="number"
                  min={50}
                  max={99}
                  value={Math.round((draft.budget?.softWarnRatio ?? 0.8) * 100)}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      budget: {
                        ...draft.budget,
                        softWarnRatio: Math.min(0.99, Math.max(0.5, Number(e.target.value) / 100))
                      }
                    })
                  }
                  className="aw-input w-full px-2 py-1.5 font-mono text-xs"
                />
              </div>
            </div>

            <label className="flex items-center gap-2 text-[11.5px] text-[var(--text-secondary)] cursor-pointer">
              <input
                type="checkbox"
                checked={Boolean(draft.budget?.countSubscriptionCost)}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    budget: {
                      ...draft.budget,
                      countSubscriptionCost: e.target.checked
                    }
                  })
                }
                className="accent-[var(--accent)]"
              />
              金额上限计入订阅折算估值（关闭则仅统计 DeepSeek / 自定义 API 实付）
            </label>
          </div>

          {/* Dynamic Agent Registry Section */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Agent 适配器管理 ({agentList.length})
              </h3>
              <button
                type="button"
                onClick={() => setShowAddAgent((v) => !v)}
                className="aw-btn aw-btn-active px-2.5 py-1 text-[11px]"
              >
                <Plus className="h-3 w-3" />
                {showAddAgent ? '收起表单' : '添加自定义 Agent'}
              </button>
            </div>

            {showAddAgent && (
              <div className="space-y-2.5 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] p-3.5">
                <div className="text-xs font-semibold text-[var(--text-primary)]">注册第 5+ 个自定义 Agent</div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Agent ID（小写英文）</label>
                    <input
                      value={newId}
                      onChange={(e) => setNewId(e.target.value)}
                      placeholder="例如：ollama-qwen"
                      className="aw-input w-full px-2.5 py-1.5 font-mono text-xs"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">显示名称</label>
                    <input
                      value={newName}
                      onChange={(e) => setNewName(e.target.value)}
                      placeholder="例如：本地 Qwen"
                      className="aw-input w-full px-2.5 py-1.5 text-xs"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">适配器类型</label>
                    <select
                      value={newKind}
                      onChange={(e) => {
                        const next = e.target.value as AdapterKind;
                        setNewKind(next);
                        setNewBilling(next === 'claude_code' ? 'subscription' : 'api');
                      }}
                      className="aw-input w-full px-2.5 py-1.5 text-xs"
                    >
                      <option value="generic_cli">自定义 CLI Agent</option>
                      <option value="openai_compatible">OpenAI-Compatible API</option>
                      <option value="claude_code">Claude Code CLI</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">计费口径</label>
                    <select
                      value={newBilling}
                      onChange={(e) => setNewBilling(e.target.value as BillingMode)}
                      className="aw-input w-full px-2.5 py-1.5 text-xs"
                    >
                      <option value="api">API 实付</option>
                      <option value="subscription">订阅额度</option>
                    </select>
                  </div>
                </div>

                {newKind === 'openai_compatible' ? (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">API Base URL</label>
                      <input
                        value={newBaseUrl}
                        onChange={(e) => setNewBaseUrl(e.target.value)}
                        placeholder="http://127.0.0.1:11434/v1"
                        className="aw-input w-full px-2.5 py-1.5 font-mono text-[11px]"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                        密钥环境变量名（可选，不存明文）
                      </label>
                      <input
                        value={newKeyEnv}
                        onChange={(e) => setNewKeyEnv(e.target.value)}
                        placeholder="例如：OPENAI_API_KEY"
                        className="aw-input w-full px-2.5 py-1.5 font-mono text-[11px]"
                      />
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div>
                      <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">CLI 命令或绝对路径</label>
                      <input
                        value={newBinary}
                        onChange={(e) => setNewBinary(e.target.value)}
                        placeholder="例如：opencode 或 D:\tools\my-agent.cmd"
                        className="aw-input w-full px-2.5 py-1.5 font-mono text-[11px]"
                      />
                    </div>
                    {newKind === 'generic_cli' && (
                      <div>
                        <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                          参数模板（空格分隔，支持 {'{{model}} {{workdir}} {{prompt}}'}，留空走 stdin）
                        </label>
                        <input
                          value={newArgsTemplate}
                          onChange={(e) => setNewArgsTemplate(e.target.value)}
                          placeholder="例如：run --model {{model}}"
                          className="aw-input w-full px-2.5 py-1.5 font-mono text-[11px]"
                        />
                      </div>
                    )}
                  </div>
                )}

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">默认模型（可选）</label>
                    <input
                      value={newModel}
                      onChange={(e) => setNewModel(e.target.value)}
                      placeholder="例如：qwen2.5-coder:32b"
                      className="aw-input w-full px-2.5 py-1.5 font-mono text-[11px]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">标识色</label>
                    <div className="flex items-center gap-1.5 pt-1">
                      {CUSTOM_COLORS.map((c) => (
                        <button
                          key={c}
                          type="button"
                          onClick={() => setNewColor(c)}
                          className="h-5 w-5 rounded-full border-2 transition"
                          style={{
                            backgroundColor: c,
                            borderColor: newColor === c ? 'var(--text-primary)' : 'transparent'
                          }}
                        />
                      ))}
                    </div>
                  </div>
                </div>

                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">角色说明</label>
                  <input
                    value={newRole}
                    onChange={(e) => setNewRole(e.target.value)}
                    className="aw-input w-full px-2.5 py-1.5 text-xs"
                  />
                </div>

                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setShowAddAgent(false)}
                    disabled={creatingAgent}
                    className="aw-btn px-2.5 py-1 text-xs"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={creatingAgent || !newId.trim() || !newName.trim()}
                    onClick={() => void handleCreateCustomAgent()}
                    className="aw-btn aw-btn-primary px-3 py-1 text-xs"
                  >
                    {creatingAgent ? '添加中…' : '确认添加'}
                  </button>
                </div>
              </div>
            )}

            {agentList.map((a) => (
              <div
                key={a.id}
                className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-3.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: a.color }} />
                    <span className="truncate text-xs font-semibold text-[var(--text-primary)]">{a.name}</span>
                    <span className="shrink-0 rounded bg-[var(--bg-app)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                      {ADAPTER_KIND_LABELS[a.adapterKind] ?? a.adapterKind}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <label className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={a.enabled}
                        onChange={(e) => updateAgent(a.id, 'enabled', e.target.checked)}
                        className="accent-[var(--accent)]"
                      />
                      启用
                    </label>
                    {!a.builtin && (
                      <button
                        type="button"
                        disabled={deletingId === a.id}
                        onClick={() => void handleDeleteCustomAgent(a.id)}
                        title="删除自定义 Agent"
                        className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {a.adapterKind === 'openai_compatible' ? (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-[11px] text-[var(--text-muted)]">API Base URL</label>
                      <input
                        value={a.apiBaseUrl ?? ''}
                        onChange={(e) => updateAgent(a.id, 'apiBaseUrl', e.target.value)}
                        className="aw-input w-full px-2.5 py-1.5 font-mono text-[11px]"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-[var(--text-muted)]">密钥环境变量名</label>
                      <input
                        value={a.apiKeyEnvVar ?? ''}
                        onChange={(e) => updateAgent(a.id, 'apiKeyEnvVar', e.target.value || null)}
                        placeholder="留空则无鉴权头"
                        className="aw-input w-full px-2.5 py-1.5 font-mono text-[11px]"
                      />
                    </div>
                  </div>
                ) : (
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--text-muted)]">CLI 路径</label>
                    <input
                      value={a.binaryPath}
                      onChange={(e) => updateAgent(a.id, 'binaryPath', e.target.value)}
                      className="aw-input w-full px-2.5 py-1.5 font-mono text-[11px]"
                    />
                  </div>
                )}

                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">角色分工说明</label>
                  <input
                    value={a.role}
                    onChange={(e) => updateAgent(a.id, 'role', e.target.value)}
                    className="aw-input w-full px-2.5 py-1.5 text-xs"
                  />
                </div>
              </div>
            ))}
          </div>

          <div
            className="flex gap-2 rounded-xl border p-3 text-[11px]"
            style={{
              borderColor: 'var(--warning-border)',
              background: 'var(--warning-soft)',
              color: 'var(--warning)'
            }}
          >
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="text-[var(--text-primary)]">
              OpenAI-Compatible 适配器仅保存<strong>环境变量名</strong>（如 <code className="font-mono">OPENAI_API_KEY</code>），绝不在本地数据库写入明文密钥。
            </div>
          </div>
        </div>

        <div className="flex justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-5 py-3">
          <button type="button" onClick={onClose} className="aw-btn px-3.5 py-1.5">
            关闭
          </button>
          <button type="button" onClick={handleSave} disabled={saving} className="aw-btn aw-btn-primary px-4 py-1.5">
            <Save className="h-3.5 w-3.5" />
            {saving ? '保存中...' : '保存设置'}
          </button>
        </div>
      </div>
    </div>
  );
}
