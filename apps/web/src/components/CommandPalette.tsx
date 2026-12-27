import { useEffect, useMemo, useRef, useState } from 'react';
import {
  FolderGit2,
  GitBranch,
  Moon,
  Plus,
  ReceiptText,
  Search,
  Settings,
  Sparkles,
  Sun,
  X
} from 'lucide-react';
import type { TaskRecord, TaskStatus } from '../types';

interface Props {
  tasks: TaskRecord[];
  theme: 'dark' | 'light';
  onClose: () => void;
  onGoHome: () => void;
  onSelectTask: (taskId: string) => void;
  onOpenBilling: () => void;
  onOpenProjects: () => void;
  onOpenSettings: () => void;
  onOpenQuota: () => void;
  onToggleTheme: () => void;
}

const STATUS_LABELS: Record<TaskStatus, string> = {
  queued: '排队中',
  in_progress: '执行中',
  waiting_approval: '待审批',
  ready_for_merge: '待合并',
  done: '已完成',
  blocked: '已阻塞',
  halted: '已熔断'
};

interface PaletteItem {
  id: string;
  group: 'action' | 'task';
  title: string;
  subtitle: string;
  badge?: string;
  icon: typeof Plus;
  onRun: () => void;
}

export function CommandPalette({
  tasks,
  theme,
  onClose,
  onGoHome,
  onSelectTask,
  onOpenBilling,
  onOpenProjects,
  onOpenSettings,
  onOpenQuota,
  onToggleTheme
}: Props) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const items = useMemo<PaletteItem[]>(() => {
    const actions: PaletteItem[] = [
      {
        id: 'act-home',
        group: 'action',
        title: '新建编程任务（返回首页命令台）',
        subtitle: '选择文件夹、配置协作模式或套用模板',
        badge: 'N',
        icon: Plus,
        onRun: onGoHome
      },
      {
        id: 'act-projects',
        group: 'action',
        title: '管理项目仓库与验证规则',
        subtitle: '配置项目路径、验收命令、系统规范与 Worktree 共享目录',
        icon: FolderGit2,
        onRun: onOpenProjects
      },
      {
        id: 'act-billing',
        group: 'action',
        title: '查看实时消耗账单与预算护栏',
        subtitle: '按 Agent / 任务统计 Token、缓存命中率与费用',
        icon: ReceiptText,
        onRun: onOpenBilling
      },
      {
        id: 'act-quota',
        group: 'action',
        title: '展开 Agent 模型与实时额度面板',
        subtitle: '切换默认模型并查看各 CLI 实时额度',
        icon: Sparkles,
        onRun: onOpenQuota
      },
      {
        id: 'act-settings',
        group: 'action',
        title: '打开工作台设置（头像 / 熔断 / 预算 / Agent）',
        subtitle: '自定义本地图片头像、防死循环熔断与自定义适配器',
        icon: Settings,
        onRun: onOpenSettings
      },
      {
        id: 'act-theme',
        group: 'action',
        title: theme === 'dark' ? '切换至 Swiss 冷白亮色主题' : '切换至 Obsidian 炭黑暗色主题',
        subtitle: '统一单色工作室外观切换',
        icon: theme === 'dark' ? Sun : Moon,
        onRun: onToggleTheme
      }
    ];

    const taskItems: PaletteItem[] = tasks.slice(0, 30).map((t) => ({
      id: `task-${t.id}`,
      group: 'task',
      title: t.title,
      subtitle: `${t.isolationMode === 'per_agent' ? '并行赛马' : (t.branchName ?? '共享分支')} · ${t.id}`,
      badge: STATUS_LABELS[t.status],
      icon: GitBranch,
      onRun: () => onSelectTask(t.id)
    }));

    const q = query.trim().toLowerCase();
    const all = [...actions, ...taskItems];
    if (!q) return all.slice(0, 14);
    return all
      .filter(
        (item) =>
          item.title.toLowerCase().includes(q) ||
          item.subtitle.toLowerCase().includes(q) ||
          (item.badge?.toLowerCase().includes(q) ?? false)
      )
      .slice(0, 14);
  }, [tasks, query, theme, onGoHome, onOpenProjects, onOpenBilling, onOpenQuota, onOpenSettings, onToggleTheme, onSelectTask]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((i) => (items.length ? (i + 1) % items.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
      } else if (e.key === 'Enter' && items[activeIndex]) {
        e.preventDefault();
        items[activeIndex].onRun();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [items, activeIndex, onClose]);

  return (
    <div
      className="fixed inset-0 z-[65] flex items-start justify-center px-4 pt-[12vh] backdrop-blur-xs"
      style={{ background: 'var(--bg-backdrop)' }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="aw-popover w-full max-w-xl overflow-hidden rounded-2xl">
        <div className="flex items-center gap-2.5 border-b border-[var(--border-subtle)] px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索任务、切换工作区或执行快捷操作..."
            className="flex-1 border-0 bg-transparent text-sm text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭命令面板"
            className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-[55vh] overflow-y-auto p-2">
          {items.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-[var(--text-muted)]">没有匹配的命令或任务</div>
          ) : (
            items.map((item, idx) => {
              const Icon = item.icon;
              const active = idx === activeIndex;
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => {
                    item.onRun();
                    onClose();
                  }}
                  className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left transition ${
                    active ? 'bg-[var(--bg-active)]' : 'hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]">
                      <Icon className="h-3.5 w-3.5" />
                    </span>
                    <div className="min-w-0">
                      <div className="truncate text-xs font-medium text-[var(--text-primary)]">{item.title}</div>
                      <div className="truncate text-[11px] text-[var(--text-muted)]">{item.subtitle}</div>
                    </div>
                  </div>
                  {item.badge && (
                    <span className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-4 py-2 text-[10.5px] text-[var(--text-muted)]">
          <span>↑↓ 选择 · Enter 确认 · Esc 关闭</span>
          <span className="font-mono">Ctrl + K</span>
        </div>
      </div>
    </div>
  );
}
