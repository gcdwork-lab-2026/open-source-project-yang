export interface DiffLineLike {
  type: 'hunk' | 'ctx' | 'add' | 'del';
  oldLn: number | null;
  newLn: number | null;
  text: string;
}

export interface DiffReviewComment {
  id: string;
  filePath: string;
  side: 'new' | 'old';
  lineNumber: number;
  codeSnippet: string;
  comment: string;
}

export function remainingDiffComments(current: DiffReviewComment[], sent: DiffReviewComment[]): DiffReviewComment[] {
  const sentText = new Map(sent.map(item => [item.id, item.comment]));
  return current.filter(item => sentText.get(item.id) !== item.comment);
}

export function getDiffCommentsStorageKey(taskId: string, agentId?: string | null): string {
  return `gcdwork:diff-comments:${taskId}:${agentId ?? 'shared'}`;
}

export function loadDiffComments(taskId: string, agentId?: string | null): DiffReviewComment[] {
  try {
    if (typeof sessionStorage === 'undefined') return [];
    const raw = sessionStorage.getItem(getDiffCommentsStorageKey(taskId, agentId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is DiffReviewComment =>
        Boolean(item) &&
        typeof item.id === 'string' &&
        typeof item.filePath === 'string' &&
        (item.side === 'new' || item.side === 'old') &&
        typeof item.lineNumber === 'number' &&
        typeof item.codeSnippet === 'string' &&
        typeof item.comment === 'string'
    );
  } catch {
    return [];
  }
}

export function saveDiffComments(
  taskId: string,
  agentId: string | null | undefined,
  comments: DiffReviewComment[]
): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    const key = getDiffCommentsStorageKey(taskId, agentId);
    if (comments.length === 0) {
      sessionStorage.removeItem(key);
    } else {
      sessionStorage.setItem(key, JSON.stringify(comments));
    }
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

export function extractLineSnippet(lines: DiffLineLike[], targetIndex: number, maxChars = 500): string {
  if (targetIndex < 0 || targetIndex >= lines.length) return '';
  const picked: string[] = [];
  for (let i = Math.max(0, targetIndex - 1); i <= Math.min(lines.length - 1, targetIndex + 1); i++) {
    const line = lines[i];
    if (!line || line.type === 'hunk') continue;
    picked.push(line.text);
  }
  const combined = picked.join('\n').trimEnd();
  if (combined.length <= maxChars) return combined;
  return `${combined.slice(0, maxChars - 1)}…`;
}

export function createDiffCommentId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `cm-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `cm-${Math.random().toString(36).slice(2, 10)}`;
}

export interface FormatDiffReviewBundleParams {
  comments: DiffReviewComment[];
  branchName?: string | null;
  targetAgentLabel?: string | null;
}

export interface FormattedDiffReviewBundle {
  markdown: string;
  filePaths: string[];
  fileCount: number;
  commentCount: number;
}

export function formatDiffReviewBundle(params: FormatDiffReviewBundleParams): FormattedDiffReviewBundle {
  const { comments, branchName } = params;
  const grouped = new Map<string, DiffReviewComment[]>();
  for (const item of comments) {
    const list = grouped.get(item.filePath) ?? [];
    list.push(item);
    grouped.set(item.filePath, list);
  }

  const filePaths = Array.from(grouped.keys());
  const headerLines = [
    `## 代码审查打回意见（共 ${comments.length} 条 · 涉及 ${filePaths.length} 个文件）`
  ];
  if (branchName) {
    headerLines.push(`- 目标分支：\`${branchName}\``);
  }
  headerLines.push('- 请按以下行内评审批注逐条定位并修改，验证通过后回复修复摘要。');

  const sections: string[] = [headerLines.join('\n')];

  for (const [filePath, list] of grouped.entries()) {
    const sorted = [...list].sort((a, b) => {
      if (a.lineNumber !== b.lineNumber) return a.lineNumber - b.lineNumber;
      if (a.side === b.side) return 0;
      return a.side === 'old' ? -1 : 1;
    });

    const itemsMd = sorted.map((item, idx) => {
      const sideLabel = item.side === 'old' ? '旧代码' : '新代码';
      const quotedComment = item.comment
        .trim()
        .split(/\r?\n/)
        .map((line) => `  > ${line}`)
        .join('\n');
      const snippetBlock = item.codeSnippet.trim()
        ? `  \`\`\`\n${item.codeSnippet
            .split(/\r?\n/)
            .map((l) => `  ${l}`)
            .join('\n')}\n  \`\`\`\n`
        : '';
      return `${idx + 1}. **\`${filePath}:L${item.lineNumber}\`（${sideLabel}）**\n${snippetBlock}${quotedComment}`;
    });

    sections.push(`### \`${filePath}\`\n${itemsMd.join('\n\n')}`);
  }

  return {
    markdown: sections.join('\n\n'),
    filePaths,
    fileCount: filePaths.length,
    commentCount: comments.length
  };
}
