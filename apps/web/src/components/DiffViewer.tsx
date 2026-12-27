import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  FileDiff,
  FilePlus2,
  MessageSquarePlus,
  Pencil,
  Send,
  Trash2,
  X
} from 'lucide-react';
import { extractLineSnippet, type DiffReviewComment } from '../diffReview';
import type { AgentId } from '../types';

export interface ParsedDiffLine {
  type: 'hunk' | 'ctx' | 'add' | 'del';
  oldLn: number | null;
  newLn: number | null;
  text: string;
}

export interface ParsedDiffFile {
  path: string;
  badge: 'M' | 'A' | 'D' | 'R';
  additions: number;
  deletions: number;
  lines: ParsedDiffLine[];
}

function decodeGitPath(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"')) return value;
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  const escapes: Record<string, string> = { t: '\t', n: '\n', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v' };
  for (const token of value.slice(1, -1).match(/\\[0-7]{1,3}|\\.|[^\\]+/gs) ?? []) {
    if (/^\\[0-7]/.test(token)) bytes.push(parseInt(token.slice(1), 8));
    else bytes.push(...encoder.encode(token.startsWith('\\') ? (escapes[token[1]] ?? token.slice(1)) : token));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

export function parseUnifiedDiff(diffText: string): ParsedDiffFile[] {
  if (!diffText.trim()) return [];
  const rawLines = diffText.replace(/\r\n/g, '\n').split('\n');
  const files: ParsedDiffFile[] = [];
  let current: ParsedDiffFile | null = null;
  let inHunk = false;
  let oldCursor = 0;
  let newCursor = 0;

  for (const line of rawLines) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git ("(?:\\.|[^"\\])*"|a\/.*?) ("(?:\\.|[^"\\])*"|b\/.*)$/);
      const filePath = m ? decodeGitPath(m[2]).replace(/^b\//, '') : line.replace(/^diff --git\s+/, '');
      current = { path: filePath, badge: 'M', additions: 0, deletions: 0, lines: [] };
      files.push(current);
      inHunk = false;
      continue;
    }

    if (!current) {
      if (line.startsWith('+++ b/')) {
        current = { path: line.slice(6), badge: 'M', additions: 0, deletions: 0, lines: [] };
        files.push(current);
      }
      continue;
    }

    if (line.startsWith('new file mode')) {
      current.badge = 'A';
      continue;
    }
    if (line.startsWith('deleted file mode')) {
      current.badge = 'D';
      continue;
    }
    if (line.startsWith('rename to ')) {
      current.badge = 'R';
      current.path = decodeGitPath(line.slice(10));
      continue;
    }
    // Inside a hunk, these prefixes can be actual added or deleted lines.
    if (!inHunk && (line.startsWith('--- ') || line.startsWith('+++ '))) continue;

    if (
      line.startsWith('index ') ||
      line.startsWith('old mode') ||
      line.startsWith('new mode') ||
      line.startsWith('similarity index') ||
      line.startsWith('rename from ')
    ) {
      continue;
    }

    if (line.startsWith('@@')) {
      const hm = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      inHunk = true;
      oldCursor = hm ? Number(hm[1]) : 1;
      newCursor = hm ? Number(hm[2]) : 1;
      current.lines.push({ type: 'hunk', oldLn: null, newLn: null, text: line });
      continue;
    }

    if (!inHunk || !line) continue;
    if (line.startsWith('+')) {
      current.additions++;
      current.lines.push({ type: 'add', oldLn: null, newLn: newCursor++, text: line });
    } else if (line.startsWith('-')) {
      current.deletions++;
      current.lines.push({ type: 'del', oldLn: oldCursor++, newLn: null, text: line });
    } else if (line.startsWith('\\ No newline')) {
      current.lines.push({ type: 'ctx', oldLn: null, newLn: null, text: line });
    } else {
      current.lines.push({ type: 'ctx', oldLn: oldCursor++, newLn: newCursor++, text: line });
    }
  }

  return files;
}

interface SplitRow {
  left: ParsedDiffLine | null;
  leftIndex: number | null;
  right: ParsedDiffLine | null;
  rightIndex: number | null;
  hunkText?: string;
}

function toSplitRows(lines: ParsedDiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.type === 'hunk') {
      rows.push({ left: null, leftIndex: null, right: null, rightIndex: null, hunkText: l.text });
      i++;
      continue;
    }
    if (l.type === 'ctx') {
      rows.push({ left: l, leftIndex: i, right: l, rightIndex: i });
      i++;
      continue;
    }
    const dels: Array<{ line: ParsedDiffLine; idx: number }> = [];
    const adds: Array<{ line: ParsedDiffLine; idx: number }> = [];
    while (i < lines.length && lines[i].type === 'del') {
      dels.push({ line: lines[i], idx: i });
      i++;
    }
    while (i < lines.length && lines[i].type === 'add') {
      adds.push({ line: lines[i], idx: i });
      i++;
    }
    const maxLen = Math.max(dels.length, adds.length);
    for (let k = 0; k < maxLen; k++) {
      rows.push({
        left: dels[k]?.line ?? null,
        leftIndex: dels[k]?.idx ?? null,
        right: adds[k]?.line ?? null,
        rightIndex: adds[k]?.idx ?? null
      });
    }
  }
  return rows;
}

interface LineAnchor {
  filePath: string;
  side: 'new' | 'old';
  lineNumber: number;
  codeSnippet: string;
}

function anchorKey(filePath: string, side: 'new' | 'old', lineNumber: number): string {
  return `${filePath}::${side}::${lineNumber}`;
}

function lineElementId(filePath: string, side: 'new' | 'old', lineNumber: number): string {
  return `diff-line-${encodeURIComponent(filePath)}-${side}-${lineNumber}`;
}

export interface TargetAgentOption {
  id: AgentId;
  label: string;
  color: string;
}

interface Props {
  diffText: string;
  statusLines: string[];
  mode: 'unified' | 'split';
  focusFilePath?: string | null;
  comments?: DiffReviewComment[];
  onAddComment?: (draft: Omit<DiffReviewComment, 'id'>) => void;
  onUpdateComment?: (id: string, comment: string) => void;
  onDeleteComment?: (id: string) => void;
  onClearComments?: () => void;
  targetAgents?: TargetAgentOption[];
  selectedTargetAgent?: AgentId | null;
  lockedTargetAgent?: boolean;
  onSelectTargetAgent?: (agentId: AgentId) => void;
  sendingComments?: boolean;
  onSendComments?: (options: { targetAgent: AgentId; syncArtifact: boolean }) => Promise<void>;
}

const BADGE_STYLE: Record<ParsedDiffFile['badge'], { bg: string; color: string }> = {
  M: { bg: 'var(--warning-soft)', color: 'var(--warning)' },
  A: { bg: 'var(--success-soft)', color: 'var(--success)' },
  D: { bg: 'var(--danger-soft)', color: 'var(--danger)' },
  R: { bg: 'var(--info-soft)', color: 'var(--info)' }
};

export function DiffViewer({
  diffText,
  statusLines,
  mode,
  focusFilePath,
  comments = [],
  onAddComment,
  onUpdateComment,
  onDeleteComment,
  onClearComments,
  targetAgents = [],
  selectedTargetAgent = null,
  lockedTargetAgent = false,
  onSelectTargetAgent,
  sendingComments = false,
  onSendComments
}: Props) {
  const files = useMemo(() => parseUnifiedDiff(diffText), [diffText]);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  // Inline comment interaction state
  const reviewEnabled = Boolean(onAddComment);
  const [selectedAnchor, setSelectedAnchor] = useState<LineAnchor | null>(null);
  const [composerAnchor, setComposerAnchor] = useState<LineAnchor | null>(null);
  const [composerText, setComposerText] = useState('');
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const [trayExpanded, setTrayExpanded] = useState(false);
  const [syncArtifact, setSyncArtifact] = useState(false);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (composerAnchor) {
      window.setTimeout(() => composerRef.current?.focus(), 0);
    }
  }, [composerAnchor]);

  // Keyboard shortcut: pressing `c` on a selected diff line opens inline comment composer
  useEffect(() => {
    if (!reviewEnabled || !selectedAnchor) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'c' && e.key !== 'C') return;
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
      e.preventDefault();
      setComposerAnchor(selectedAnchor);
      setComposerText('');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [reviewEnabled, selectedAnchor]);

  useEffect(() => {
    if (!focusFilePath) return;
    setCollapsed((prev) => ({ ...prev, [focusFilePath]: false }));
    const target = document.getElementById(`diff-file-${encodeURIComponent(focusFilePath)}`);
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [focusFilePath]);

  const untrackedFiles = useMemo(
    () =>
      statusLines
        .filter((s) => s.startsWith('?? '))
        .map((s) => decodeGitPath(s.slice(3).trim()))
        .filter((p) => !files.some((f) => f.path === p)),
    [statusLines, files]
  );

  // Index comments by anchorKey and by filePath for fast O(1) rendering
  const commentsByAnchor = useMemo(() => {
    const map = new Map<string, DiffReviewComment[]>();
    for (const c of comments) {
      const k = anchorKey(c.filePath, c.side, c.lineNumber);
      const list = map.get(k) ?? [];
      list.push(c);
      map.set(k, list);
    }
    return map;
  }, [comments]);

  const commentCountByFile = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of comments) {
      map.set(c.filePath, (map.get(c.filePath) ?? 0) + 1);
    }
    return map;
  }, [comments]);

  const commentedFileCount = commentCountByFile.size;

  const openComposer = (anchor: LineAnchor) => {
    if (!reviewEnabled) return;
    setSelectedAnchor(anchor);
    setComposerAnchor(anchor);
    setComposerText('');
  };

  const submitComposer = () => {
    if (!composerAnchor || !onAddComment) return;
    const text = composerText.trim();
    if (!text) return;
    onAddComment({
      filePath: composerAnchor.filePath,
      side: composerAnchor.side,
      lineNumber: composerAnchor.lineNumber,
      codeSnippet: composerAnchor.codeSnippet,
      comment: text
    });
    setComposerText('');
    setComposerAnchor(null);
  };

  const submitEdit = (id: string) => {
    const trimmed = editingText.trim();
    if (!trimmed || !onUpdateComment) return;
    onUpdateComment(id, trimmed);
    setEditingCommentId(null);
    setEditingText('');
  };

  const jumpToComment = (c: DiffReviewComment) => {
    setCollapsed((prev) => ({ ...prev, [c.filePath]: false }));
    setSelectedAnchor({
      filePath: c.filePath,
      side: c.side,
      lineNumber: c.lineNumber,
      codeSnippet: c.codeSnippet
    });
    window.setTimeout(() => {
      const lineEl =
        document.getElementById(lineElementId(c.filePath, c.side, c.lineNumber)) ??
        document.getElementById(`diff-file-${encodeURIComponent(c.filePath)}`);
      lineEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 30);
  };

  const copyPath = (p: string) => {
    void navigator.clipboard?.writeText(p);
    setCopiedPath(p);
    window.setTimeout(() => setCopiedPath((cur) => (cur === p ? null : cur)), 1400);
  };

  const toggleAll = (collapse: boolean) => {
    const next: Record<string, boolean> = {};
    for (const f of files) next[f.path] = collapse;
    setCollapsed(next);
  };

  const activeTargetObj =
    targetAgents.find((t) => t.id === selectedTargetAgent) ?? targetAgents[0] ?? null;

  const renderInlineComposerRow = (colSpan: number, anchor: LineAnchor) => (
    <tr className="border-y border-[var(--accent-border)] bg-[var(--bg-sidebar)]">
      <td colSpan={colSpan} className="p-3 font-sans">
        <div className="space-y-2 rounded-xl border border-[var(--accent-border)] bg-[var(--bg-surface)] p-3 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
              <MessageSquarePlus className="h-3.5 w-3.5 text-[var(--accent)]" />
              行内批注 ·{' '}
              <code className="rounded bg-[var(--bg-code)] px-1.5 py-0.5 font-mono text-[10.5px]">
                {anchor.filePath}:L{anchor.lineNumber}
              </code>
              <span className="rounded bg-[var(--bg-sidebar)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                {anchor.side === 'old' ? '旧代码' : '新代码'}
              </span>
            </span>
            <span className="text-[10.5px] text-[var(--text-muted)]">Ctrl+Enter 存入托盘 · Esc 取消</span>
          </div>
          <textarea
            ref={composerRef}
            rows={2}
            value={composerText}
            onChange={(e) => setComposerText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                submitComposer();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setComposerAnchor(null);
                setComposerText('');
              }
            }}
            placeholder="输入问题说明或修改建议（支持 Markdown，可连续批注多行后一次性打包发给 Agent）..."
            className="aw-input w-full px-2.5 py-1.5 text-xs leading-relaxed"
          />
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={() => {
                setComposerAnchor(null);
                setComposerText('');
              }}
              className="aw-btn px-2.5 py-1 text-[11px]"
            >
              取消
            </button>
            <button
              type="button"
              disabled={!composerText.trim()}
              onClick={submitComposer}
              className="aw-btn aw-btn-primary px-3 py-1 text-[11px]"
            >
              存入批注托盘
            </button>
          </div>
        </div>
      </td>
    </tr>
  );

  const renderSavedCommentsRow = (colSpan: number, list: DiffReviewComment[]) => (
    <tr className="border-y border-[var(--border-subtle)] bg-[var(--bg-sidebar)]">
      <td colSpan={colSpan} className="px-3 py-2 font-sans">
        <div className="space-y-1.5">
          {list.map((c) => {
            const isEditing = editingCommentId === c.id;
            return (
              <div
                key={c.id}
                className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2 text-xs shadow-2xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
                    <span
                      className="rounded px-1.5 py-0.5 font-mono font-medium"
                      style={{
                        background: c.side === 'old' ? 'var(--danger-soft)' : 'var(--accent-soft)',
                        color: c.side === 'old' ? 'var(--danger)' : 'var(--text-primary)'
                      }}
                    >
                      {c.side === 'old' ? `旧代码 L${c.lineNumber}` : `新代码 L${c.lineNumber}`}
                    </span>
                    <span>已入待发托盘</span>
                  </div>
                  {!isEditing && (
                    <div className="flex items-center gap-1">
                      {onUpdateComment && (
                        <button
                          type="button"
                          onClick={() => {
                            setEditingCommentId(c.id);
                            setEditingText(c.comment);
                          }}
                          title="编辑批注"
                          aria-label="编辑批注"
                          className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <Pencil className="h-3 w-3" />
                        </button>
                      )}
                      {onDeleteComment && (
                        <button
                          type="button"
                          onClick={() => onDeleteComment(c.id)}
                          title="删除批注"
                          aria-label="删除批注"
                          className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  )}
                </div>
                {isEditing ? (
                  <div className="mt-2 space-y-2">
                    <textarea
                      rows={2}
                      value={editingText}
                      onChange={(e) => setEditingText(e.target.value)}
                      onKeyDown={(e) => {
                        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                          e.preventDefault();
                          submitEdit(c.id);
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setEditingCommentId(null);
                        }
                      }}
                      className="aw-input w-full px-2.5 py-1.5 text-xs"
                    />
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setEditingCommentId(null)}
                        className="aw-btn px-2 py-0.5 text-[11px]"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={!editingText.trim()}
                        onClick={() => submitEdit(c.id)}
                        className="aw-btn aw-btn-primary px-2.5 py-0.5 text-[11px]"
                      >
                        保存修改
                      </button>
                    </div>
                  </div>
                ) : (
                  <p className="mt-1 whitespace-pre-wrap leading-relaxed text-[var(--text-primary)]">{c.comment}</p>
                )}
              </div>
            );
          })}
        </div>
      </td>
    </tr>
  );

  if (files.length === 0 && untrackedFiles.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-xs text-[var(--text-muted)]">
        {diffText.trim() ? (
          <pre className="text-left font-mono text-xs whitespace-pre-wrap text-[var(--text-secondary)]">{diffText}</pre>
        ) : (
          '当前工作树暂无可展示的文本差异（合并时将自动纳入所有新建/修改文件）。'
        )}
      </div>
    );
  }

  return (
    <div className="relative space-y-3">
      {/* Compact File Summary Bar + Review Hint */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--text-secondary)]">
        <div className="flex flex-wrap items-center gap-2">
          <FileDiff className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          <span>共 {files.length} 个差异文件</span>
          <span className="font-mono text-[11px] font-semibold text-[var(--success)]">
            +{files.reduce((s, f) => s + f.additions, 0)}
          </span>
          <span className="font-mono text-[11px] font-semibold text-[var(--danger)]">
            -{files.reduce((s, f) => s + f.deletions, 0)}
          </span>
          {reviewEnabled && (
            <span className="hidden text-[11px] text-[var(--text-muted)] sm:inline">
              · 悬停行号点 <code className="rounded bg-[var(--bg-code)] px-1 font-mono">+</code> 或选中行按{' '}
              <code className="rounded bg-[var(--bg-code)] px-1 font-mono">c</code> 添加行内批注
            </span>
          )}
        </div>
        {files.length > 1 && (
          <div className="flex items-center gap-1.5">
            <button type="button" onClick={() => toggleAll(false)} className="aw-btn px-2 py-1 text-[11px]">
              全部展开
            </button>
            <button type="button" onClick={() => toggleAll(true)} className="aw-btn px-2 py-1 text-[11px]">
              全部折叠
            </button>
          </div>
        )}
      </div>

      {/* Untracked new files not yet in git diff */}
      {untrackedFiles.length > 0 && (
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
            <FilePlus2 className="h-3.5 w-3.5 text-[var(--success)]" />
            未跟踪的新建文件 ({untrackedFiles.length})
            <span className="font-normal text-[11px] text-[var(--text-muted)]">（合并时将自动纳入提交）</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {untrackedFiles.map((p) => (
              <span
                key={p}
                className="inline-flex items-center gap-1.5 rounded-md border border-[var(--success-border)] bg-[var(--success-soft)] px-2 py-0.5 font-mono text-[11px] text-[var(--success)]"
              >
                A · {p}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Collapsible Per-File Diff Cards */}
      {files.map((file) => {
        const isCollapsed = Boolean(collapsed[file.path]);
        const badgeStyle = BADGE_STYLE[file.badge];
        const splitRows = mode === 'split' && !isCollapsed ? toSplitRows(file.lines) : [];
        const fileCommentCount = commentCountByFile.get(file.path) ?? 0;

        return (
          <div
            key={file.path}
            id={`diff-file-${encodeURIComponent(file.path)}`}
            className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
          >
            <div
              role="button"
              tabIndex={0}
              onClick={() => setCollapsed((prev) => ({ ...prev, [file.path]: !prev[file.path] }))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setCollapsed((prev) => ({ ...prev, [file.path]: !prev[file.path] }));
                }
              }}
              className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-3 py-2 cursor-pointer select-none hover:bg-[var(--bg-hover)]"
            >
              <div className="flex min-w-0 items-center gap-2">
                {isCollapsed ? (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                )}
                <span
                  className="grid h-4.5 w-4.5 shrink-0 place-items-center rounded text-[10px] font-bold"
                  style={{ background: badgeStyle.bg, color: badgeStyle.color }}
                >
                  {file.badge}
                </span>
                <span className="truncate font-mono text-xs font-semibold text-[var(--text-primary)]" title={file.path}>
                  {file.path}
                </span>
                {fileCommentCount > 0 && (
                  <span
                    className="shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium"
                    style={{
                      borderColor: 'var(--accent-border)',
                      background: 'var(--accent-soft)',
                      color: 'var(--text-primary)'
                    }}
                  >
                    {fileCommentCount} 条批注
                  </span>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-2.5">
                <span className="font-mono text-[11px] tabular-nums">
                  <span className="font-semibold text-[var(--success)]">+{file.additions}</span>{' '}
                  <span className="font-semibold text-[var(--danger)]">-{file.deletions}</span>
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    copyPath(file.path);
                  }}
                  title="复制文件路径"
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                >
                  {copiedPath === file.path ? (
                    <Check className="h-3 w-3 text-[var(--success)]" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  <span className="hidden sm:inline">{copiedPath === file.path ? '已复制' : '复制路径'}</span>
                </button>
              </div>
            </div>

            {!isCollapsed && (
              <div className="overflow-x-auto">
                {mode === 'unified' ? (
                  <table className="w-full border-collapse font-mono text-[12px] leading-[1.55]">
                    <tbody>
                      {file.lines.map((line, i) => {
                        if (line.type === 'hunk') {
                          return (
                            <tr key={i} style={{ background: 'var(--accent-soft)' }}>
                              <td colSpan={3} className="px-3 py-1 text-[11px] text-[var(--text-secondary)]">
                                {line.text}
                              </td>
                            </tr>
                          );
                        }
                        const side: 'new' | 'old' = line.newLn != null ? 'new' : 'old';
                        const lineNum = line.newLn ?? line.oldLn;
                        const canComment = reviewEnabled && lineNum != null;
                        const anchor: LineAnchor | null = canComment
                          ? {
                              filePath: file.path,
                              side,
                              lineNumber: lineNum,
                              codeSnippet: extractLineSnippet(file.lines, i)
                            }
                          : null;
                        const isSelected =
                          Boolean(anchor) &&
                          selectedAnchor?.filePath === anchor?.filePath &&
                          selectedAnchor?.side === anchor?.side &&
                          selectedAnchor?.lineNumber === anchor?.lineNumber;
                        const isComposing =
                          Boolean(anchor) &&
                          composerAnchor?.filePath === anchor?.filePath &&
                          composerAnchor?.side === anchor?.side &&
                          composerAnchor?.lineNumber === anchor?.lineNumber;

                        // Collect comments attached to this row (both `new` and `old` for context lines)
                        const rowComments: DiffReviewComment[] = [];
                        if (line.oldLn != null) {
                          rowComments.push(...(commentsByAnchor.get(anchorKey(file.path, 'old', line.oldLn)) ?? []));
                        }
                        if (line.newLn != null) {
                          rowComments.push(...(commentsByAnchor.get(anchorKey(file.path, 'new', line.newLn)) ?? []));
                        }

                        const rowStyle =
                          line.type === 'add'
                            ? { background: 'var(--diff-add-bg)', color: 'var(--diff-add-text)' }
                            : line.type === 'del'
                              ? { background: 'var(--diff-del-bg)', color: 'var(--diff-del-text)' }
                              : { color: 'var(--text-primary)' };
                        const gutterBg =
                          line.type === 'add'
                            ? 'var(--diff-add-gutter)'
                            : line.type === 'del'
                              ? 'var(--diff-del-gutter)'
                              : 'transparent';

                        return (
                          <Fragment key={i}>
                            <tr
                              id={lineNum != null ? lineElementId(file.path, side, lineNum) : undefined}
                              style={rowStyle}
                              onClick={() => {
                                if (anchor) setSelectedAnchor(anchor);
                              }}
                              className={`group ${isSelected ? 'ring-1 ring-inset ring-[var(--accent)]' : ''}`}
                            >
                              <td
                                className="w-11 select-none border-r border-[var(--border-subtle)] px-2 py-0.5 text-right text-[11px] text-[var(--text-muted)]"
                                style={{ background: gutterBg }}
                              >
                                {line.oldLn ?? ''}
                              </td>
                              <td
                                className="relative w-14 select-none border-r border-[var(--border-subtle)] px-2 py-0.5 text-right text-[11px] text-[var(--text-muted)]"
                                style={{ background: gutterBg }}
                              >
                                {canComment && anchor && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      openComposer(anchor);
                                    }}
                                    title={`在 ${file.path}:L${lineNum} 添加批注 (快捷键 c)`}
                                    aria-label={`在 ${file.path} 第 ${lineNum} 行添加批注`}
                                    className={`absolute left-1 top-1/2 -translate-y-1/2 grid h-4 w-4 place-items-center rounded bg-[var(--accent)] text-[11px] font-bold text-white shadow-2xs transition ${
                                      isSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus:opacity-100'
                                    }`}
                                  >
                                    +
                                  </button>
                                )}
                                {line.newLn ?? ''}
                              </td>
                              <td className="px-3 py-0.5 whitespace-pre-wrap break-all">{line.text || ' '}</td>
                            </tr>
                            {rowComments.length > 0 && renderSavedCommentsRow(3, rowComments)}
                            {isComposing && anchor && renderInlineComposerRow(3, anchor)}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                ) : (
                  <table className="w-full min-w-[680px] border-collapse font-mono text-[12px] leading-[1.55] table-fixed">
                    <tbody>
                      {splitRows.map((row, i) => {
                        if (row.hunkText) {
                          return (
                            <tr key={i} style={{ background: 'var(--accent-soft)' }}>
                              <td colSpan={4} className="px-3 py-1 text-[11px] text-[var(--text-secondary)]">
                                {row.hunkText}
                              </td>
                            </tr>
                          );
                        }
                        const leftDel = row.left?.type === 'del';
                        const rightAdd = row.right?.type === 'add';
                        const leftAnchor: LineAnchor | null =
                          reviewEnabled && row.left?.oldLn != null && row.leftIndex != null
                            ? {
                                filePath: file.path,
                                side: 'old',
                                lineNumber: row.left.oldLn,
                                codeSnippet: extractLineSnippet(file.lines, row.leftIndex)
                              }
                            : null;
                        const rightAnchor: LineAnchor | null =
                          reviewEnabled && row.right?.newLn != null && row.rightIndex != null
                            ? {
                                filePath: file.path,
                                side: 'new',
                                lineNumber: row.right.newLn,
                                codeSnippet: extractLineSnippet(file.lines, row.rightIndex)
                              }
                            : null;

                        const leftSelected =
                          Boolean(leftAnchor) &&
                          selectedAnchor?.filePath === leftAnchor?.filePath &&
                          selectedAnchor?.side === 'old' &&
                          selectedAnchor?.lineNumber === leftAnchor?.lineNumber;
                        const rightSelected =
                          Boolean(rightAnchor) &&
                          selectedAnchor?.filePath === rightAnchor?.filePath &&
                          selectedAnchor?.side === 'new' &&
                          selectedAnchor?.lineNumber === rightAnchor?.lineNumber;

                        const composingOnLeft =
                          Boolean(leftAnchor) &&
                          composerAnchor?.filePath === leftAnchor?.filePath &&
                          composerAnchor?.side === 'old' &&
                          composerAnchor?.lineNumber === leftAnchor?.lineNumber;
                        const composingOnRight =
                          Boolean(rightAnchor) &&
                          composerAnchor?.filePath === rightAnchor?.filePath &&
                          composerAnchor?.side === 'new' &&
                          composerAnchor?.lineNumber === rightAnchor?.lineNumber;

                        const rowComments: DiffReviewComment[] = [];
                        if (row.left?.oldLn != null) {
                          rowComments.push(...(commentsByAnchor.get(anchorKey(file.path, 'old', row.left.oldLn)) ?? []));
                        }
                        if (row.right?.newLn != null) {
                          rowComments.push(...(commentsByAnchor.get(anchorKey(file.path, 'new', row.right.newLn)) ?? []));
                        }

                        return (
                          <Fragment key={i}>
                            <tr className="group">
                              <td
                                id={row.left?.oldLn != null ? lineElementId(file.path, 'old', row.left.oldLn) : undefined}
                                className="relative w-14 select-none border-r border-[var(--border-subtle)] px-2 py-0.5 text-right text-[11px] text-[var(--text-muted)]"
                                style={{ background: leftDel ? 'var(--diff-del-gutter)' : 'transparent' }}
                              >
                                {leftAnchor && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      openComposer(leftAnchor);
                                    }}
                                    title={`在旧代码 ${file.path}:L${leftAnchor.lineNumber} 添加批注`}
                                    aria-label={`在旧代码 ${file.path} 第 ${leftAnchor.lineNumber} 行添加批注`}
                                    className={`absolute left-1 top-1/2 -translate-y-1/2 grid h-4 w-4 place-items-center rounded bg-[var(--accent)] text-[11px] font-bold text-white shadow-2xs transition ${
                                      leftSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus:opacity-100'
                                    }`}
                                  >
                                    +
                                  </button>
                                )}
                                {row.left?.oldLn ?? ''}
                              </td>
                              <td
                                onClick={() => {
                                  if (leftAnchor) setSelectedAnchor(leftAnchor);
                                }}
                                className={`w-1/2 border-r border-[var(--border-subtle)] px-2.5 py-0.5 whitespace-pre-wrap break-all ${
                                  leftSelected ? 'ring-1 ring-inset ring-[var(--accent)]' : ''
                                }`}
                                style={
                                  leftDel
                                    ? { background: 'var(--diff-del-bg)', color: 'var(--diff-del-text)' }
                                    : { color: 'var(--text-primary)' }
                                }
                              >
                                {row.left?.text ?? ''}
                              </td>
                              <td
                                id={row.right?.newLn != null ? lineElementId(file.path, 'new', row.right.newLn) : undefined}
                                className="relative w-14 select-none border-r border-[var(--border-subtle)] px-2 py-0.5 text-right text-[11px] text-[var(--text-muted)]"
                                style={{ background: rightAdd ? 'var(--diff-add-gutter)' : 'transparent' }}
                              >
                                {rightAnchor && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      openComposer(rightAnchor);
                                    }}
                                    title={`在新代码 ${file.path}:L${rightAnchor.lineNumber} 添加批注`}
                                    aria-label={`在新代码 ${file.path} 第 ${rightAnchor.lineNumber} 行添加批注`}
                                    className={`absolute left-1 top-1/2 -translate-y-1/2 grid h-4 w-4 place-items-center rounded bg-[var(--accent)] text-[11px] font-bold text-white shadow-2xs transition ${
                                      rightSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus:opacity-100'
                                    }`}
                                  >
                                    +
                                  </button>
                                )}
                                {row.right?.newLn ?? ''}
                              </td>
                              <td
                                onClick={() => {
                                  if (rightAnchor) setSelectedAnchor(rightAnchor);
                                }}
                                className={`w-1/2 px-2.5 py-0.5 whitespace-pre-wrap break-all ${
                                  rightSelected ? 'ring-1 ring-inset ring-[var(--accent)]' : ''
                                }`}
                                style={
                                  rightAdd
                                    ? { background: 'var(--diff-add-bg)', color: 'var(--diff-add-text)' }
                                    : { color: 'var(--text-primary)' }
                                }
                              >
                                {row.right?.text ?? ''}
                              </td>
                            </tr>
                            {rowComments.length > 0 && renderSavedCommentsRow(4, rowComments)}
                            {composingOnLeft && leftAnchor && renderInlineComposerRow(4, leftAnchor)}
                            {composingOnRight && rightAnchor && renderInlineComposerRow(4, rightAnchor)}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            )}
          </div>
        );
      })}

      {/* Floating Bottom Comment Tray */}
      {reviewEnabled && comments.length > 0 && onSendComments && (
        <div className="sticky bottom-2 z-20 pt-2">
          <div className="aw-popover overflow-hidden rounded-xl border border-[var(--accent-border)] shadow-lg">
            {/* Expandable Queued Comments List */}
            {trayExpanded && (
              <div className="max-h-56 divide-y divide-[var(--border-subtle)] overflow-y-auto border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)]">
                {comments.map((c) => (
                  <div
                    key={c.id}
                    className="flex items-start justify-between gap-2 px-3.5 py-2 text-xs hover:bg-[var(--bg-hover)]"
                  >
                    <button
                      type="button"
                      onClick={() => jumpToComment(c)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate font-mono text-[11px] font-semibold text-[var(--text-primary)]">
                          {c.filePath}:L{c.lineNumber}
                        </span>
                        <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                          {c.side === 'old' ? '旧代码' : '新代码'}
                        </span>
                      </div>
                      <p className="mt-0.5 line-clamp-2 text-[11.5px] text-[var(--text-secondary)]">{c.comment}</p>
                    </button>
                    {onDeleteComment && (
                      <button
                        type="button"
                        onClick={() => onDeleteComment(c.id)}
                        title="移出托盘"
                        aria-label={`移出批注 ${c.filePath}:${c.lineNumber}`}
                        className="shrink-0 rounded p-1 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Tray Action Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--bg-surface)] px-3.5 py-2.5">
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setTrayExpanded((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-xs font-semibold text-[var(--text-primary)] hover:opacity-90"
                >
                  <MessageSquarePlus className="h-3.5 w-3.5 text-[var(--accent)]" />
                  <span>
                    待发送批注 ({comments.length} 条 · {commentedFileCount} 个文件)
                  </span>
                  {trayExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
                </button>

                {lockedTargetAgent && activeTargetObj ? (
                  <span className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)]">
                    <span className="h-2 w-2 rounded-full" style={{ background: activeTargetObj.color }} />
                    <span>打回目标：{activeTargetObj.label}</span>
                  </span>
                ) : targetAgents.length > 0 ? (
                  <select
                    aria-label="选择打回修复目标 Agent"
                    value={activeTargetObj?.id ?? ''}
                    onChange={(e) => onSelectTargetAgent?.(e.target.value as AgentId)}
                    className="aw-input h-7 px-2 text-[11.5px]"
                  >
                    {targetAgents.map((t) => (
                      <option key={t.id} value={t.id}>
                        打回给：{t.label}
                      </option>
                    ))}
                  </select>
                ) : null}

                <label className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={syncArtifact}
                    onChange={(e) => setSyncArtifact(e.target.checked)}
                    className="accent-[var(--accent)]"
                  />
                  同步写入共享黑板 (review)
                </label>
              </div>

              <div className="flex items-center gap-1.5">
                {onClearComments && (
                  <button
                    type="button"
                    disabled={sendingComments}
                    onClick={onClearComments}
                    className="aw-btn h-7 px-2.5 text-[11.5px]"
                  >
                    清空
                  </button>
                )}
                <button
                  type="button"
                  disabled={sendingComments || !activeTargetObj}
                  onClick={() => {
                    if (!activeTargetObj) return;
                    void onSendComments({ targetAgent: activeTargetObj.id, syncArtifact });
                  }}
                  className="aw-btn aw-btn-primary h-7 px-3 text-[11.5px]"
                >
                  <Send className="h-3 w-3" />
                  {sendingComments
                    ? '发送中…'
                    : activeTargetObj
                      ? `一键打包发给 ${activeTargetObj.label} 修复`
                      : '一键打包发送'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
