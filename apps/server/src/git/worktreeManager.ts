import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { killProcessTree } from '../adapters/agentAdapters.js';

const execFileAsync = promisify(execFile);

export interface WorktreeBootstrapOptions {
  worktreeInclude?: string | null;
  sharedDirs?: string | null;
  worktreeSetupCmd?: string | null;
  setupTimeoutMs?: number;
}

export interface WorktreeBootstrapSummary {
  copiedFiles: string[];
  linkedDirs: string[];
  setupExecuted: boolean;
  warnings: string[];
}

export interface WorktreeInfo {
  isGitRepo: boolean;
  worktreePath: string;
  branchName: string | null;
  baseBranch: string | null;
  warning?: string;
  bootstrap?: WorktreeBootstrapSummary;
}

export interface DiffReport {
  isGitRepo: boolean;
  branchName: string | null;
  baseBranch: string | null;
  statusLines: string[];
  diffStat: string;
  diffText: string;
  hasChanges: boolean;
  mergeCheck?: {
    clean: boolean;
    message: string;
  };
}

export interface DirectoryInspection {
  path: string;
  exists: boolean;
  isDirectory: boolean;
  isEmpty: boolean;
  existingFileCount: number;
  isGitRepo: boolean;
  hasCommits: boolean;
  currentBranch: string | null;
  dirtyCount: number;
  gitRoot: string | null;
}

export interface GitInitResult extends DirectoryInspection {
  createdDir: boolean;
  initializedGit: boolean;
  createdInitialCommit: boolean;
  notice: string | null;
}

export class GitWorktreeManager {
  // Serializes mutating git calls per repo to avoid Windows .git/index.lock collisions
  private locks = new Map<string, Promise<void>>();

  private async withRepoLock<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
    const key = path.resolve(repoPath).toLowerCase();
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    this.locks.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  private async git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<{ stdout: string; stderr: string }> {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      env,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true
    });
    return { stdout: stdout.trimEnd(), stderr: stderr.trimEnd() };
  }

  async isTaskWorktree(repoPath: string, worktreePath: string, branchName: string): Promise<boolean> {
    try {
      const root = fs.realpathSync(repoPath);
      const worktree = fs.realpathSync(worktreePath);
      if (!path.relative(root, worktree)) return false;
      const [base, linked, top, branch] = await Promise.all([
        this.git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
        this.git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
        this.git(worktree, ['rev-parse', '--show-toplevel']),
        this.git(worktree, ['symbolic-ref', '--quiet', 'HEAD'])
      ]);
      return !path.relative(fs.realpathSync(base.stdout), fs.realpathSync(linked.stdout)) &&
        !path.relative(fs.realpathSync(top.stdout), worktree) && branch.stdout === `refs/heads/${branchName}`;
    } catch {
      return false;
    }
  }

  async isGitRepo(repoPath: string): Promise<boolean> {
    if (!fs.existsSync(repoPath)) return false;
    try {
      const { stdout } = await this.git(repoPath, ['rev-parse', '--is-inside-work-tree']);
      return stdout.trim() === 'true';
    } catch {
      return false;
    }
  }

  async hasCommits(repoPath: string): Promise<boolean> {
    try {
      await this.git(repoPath, ['rev-parse', '--verify', 'HEAD']);
      return true;
    } catch {
      return false;
    }
  }

  async getCurrentBranch(repoPath: string): Promise<string> {
    try {
      const { stdout } = await this.git(repoPath, ['symbolic-ref', '--quiet', 'HEAD']);
      if (stdout.startsWith('refs/heads/')) return stdout.slice('refs/heads/'.length);
    } catch (err) {
      if ((err as { code?: number }).code === 1) return 'HEAD';
    }
    throw new Error('无法确定当前 Git 分支，请检查仓库状态。');
  }

  private async requireBaseBranch(repoPath: string, branch: string): Promise<string> {
    if (!branch || branch === 'HEAD') {
      throw new Error('无法将分离的 HEAD 作为目标分支，请先切换到本地分支。');
    }
    const ref = `refs/heads/${branch}`;
    try {
      await this.git(repoPath, ['show-ref', '--verify', '--quiet', ref]);
    } catch {
      throw new Error(`无法确认目标分支 ${branch} 存在，请检查本地分支。`);
    }
    return ref;
  }

  async inspectRepo(repoPath: string): Promise<{
    exists: boolean;
    isGitRepo: boolean;
    hasCommits: boolean;
    currentBranch: string | null;
    dirtyCount: number;
  }> {
    const info = await this.inspectDirectory(repoPath);
    return {
      exists: info.exists && info.isDirectory,
      isGitRepo: info.isGitRepo,
      hasCommits: info.hasCommits,
      currentBranch: info.currentBranch,
      dirtyCount: info.dirtyCount
    };
  }

  private validateWorkspaceTarget(rawPath: string): string {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      throw new Error('请先输入或选择一个有效的本地文件夹路径。');
    }
    const resolved = path.resolve(trimmed);
    const parsed = path.parse(resolved);
    if (parsed.root === resolved) {
      throw new Error('不支持将磁盘根目录作为项目目录，请选择或新建一个具体的项目子文件夹。');
    }
    const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const homeDir = path.resolve(os.homedir());
    if (norm(resolved) === norm(homeDir)) {
      throw new Error('不支持将用户主目录直接初始化为 Git 仓库，请选择或新建具体的项目子文件夹。');
    }
    if (process.platform === 'win32') {
      const blocked = [
        process.env.SystemRoot,
        process.env.ProgramFiles,
        process.env['ProgramFiles(x86)']
      ]
        .filter((v): v is string => Boolean(v))
        .map((v) => norm(path.resolve(v)));
      if (blocked.includes(norm(resolved))) {
        throw new Error('不支持将系统目录作为项目工作区。');
      }
      if (!fs.existsSync(parsed.root)) {
        throw new Error(`目标磁盘驱动器不存在：${parsed.root}`);
      }
    }
    const st = fs.statSync(resolved, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) {
      throw new Error('目标路径是一个文件而非文件夹，请重新选择目录。');
    }
    return resolved;
  }

  async inspectDirectory(rawPath: string): Promise<DirectoryInspection> {
    const resolved = path.resolve(rawPath.trim());
    const st = fs.statSync(resolved, { throwIfNoEntry: false });
    if (!st) {
      return {
        path: resolved,
        exists: false,
        isDirectory: false,
        isEmpty: true,
        existingFileCount: 0,
        isGitRepo: false,
        hasCommits: false,
        currentBranch: null,
        dirtyCount: 0,
        gitRoot: null
      };
    }
    if (!st.isDirectory()) {
      return {
        path: resolved,
        exists: true,
        isDirectory: false,
        isEmpty: false,
        existingFileCount: 0,
        isGitRepo: false,
        hasCommits: false,
        currentBranch: null,
        dirtyCount: 0,
        gitRoot: null
      };
    }
    let existingFileCount = 0;
    try {
      existingFileCount = fs.readdirSync(resolved).filter((name) => name !== '.git').length;
    } catch {
      existingFileCount = 0;
    }
    const isGit = await this.isGitRepo(resolved);
    if (!isGit) {
      return {
        path: resolved,
        exists: true,
        isDirectory: true,
        isEmpty: existingFileCount === 0,
        existingFileCount,
        isGitRepo: false,
        hasCommits: false,
        currentBranch: null,
        dirtyCount: 0,
        gitRoot: null
      };
    }
    const hasCommits = await this.hasCommits(resolved);
    const currentBranch = hasCommits ? await this.getCurrentBranch(resolved) : '(no commits)';
    let gitRoot: string | null = null;
    try {
      gitRoot = path.resolve((await this.git(resolved, ['rev-parse', '--show-toplevel'])).stdout);
    } catch {
      gitRoot = null;
    }
    let dirtyCount = 0;
    try {
      const { stdout } = await this.git(resolved, ['status', '--porcelain']);
      dirtyCount = stdout ? stdout.split(/\r?\n/).filter(Boolean).length : 0;
    } catch {
      dirtyCount = 0;
    }
    return {
      path: resolved,
      exists: true,
      isDirectory: true,
      isEmpty: existingFileCount === 0,
      existingFileCount,
      isGitRepo: true,
      hasCommits,
      currentBranch,
      dirtyCount,
      gitRoot
    };
  }

  async ensureGitRepoInitialized(rawPath: string): Promise<GitInitResult> {
    const resolved = this.validateWorkspaceTarget(rawPath);
    return this.withRepoLock(resolved, async () => {
      let createdDir = false;
      let initializedGit = false;
      let createdInitialCommit = false;

      if (!fs.existsSync(resolved)) {
        fs.mkdirSync(resolved, { recursive: true });
        createdDir = true;
      }

      const existingFileCount = fs.readdirSync(resolved).filter((name) => name !== '.git').length;
      if (!(await this.isGitRepo(resolved))) {
        try {
          await this.git(resolved, ['init', '-b', 'main']);
        } catch {
          await this.git(resolved, ['init']);
          await this.git(resolved, ['symbolic-ref', 'HEAD', 'refs/heads/main']).catch(() => undefined);
        }
        initializedGit = true;
      }

      await this.ensureWorktreesExcluded(resolved);

      if (!(await this.hasCommits(resolved))) {
        const hasUserName = await this.git(resolved, ['config', 'user.name'])
          .then((r) => Boolean(r.stdout.trim()))
          .catch(() => false);
        const hasUserEmail = await this.git(resolved, ['config', 'user.email'])
          .then((r) => Boolean(r.stdout.trim()))
          .catch(() => false);
        const identityArgs = [
          ...(hasUserName ? [] : ['-c', 'user.name=gcdwork']),
          ...(hasUserEmail ? [] : ['-c', 'user.email=gcdwork@local'])
        ];
        await this.git(resolved, [...identityArgs, 'commit', '--allow-empty', '-m', 'chore: initial commit']);
        createdInitialCommit = true;
      }

      const inspected = await this.inspectDirectory(resolved);
      let notice: string | null = null;
      if (initializedGit && existingFileCount > 0) {
        notice = `已自动初始化 Git 仓库（${inspected.currentBranch ?? 'main'}）并生成初始提交。该目录已有 ${existingFileCount} 个未跟踪项目，如需同步进独立 Worktree 请先提交。`;
      } else if (createdDir && initializedGit) {
        notice = `已新建项目文件夹并自动初始化 Git 仓库（${inspected.currentBranch ?? 'main'}），现已支持 Worktree 隔离。`;
      } else if (initializedGit) {
        notice = `未检测到 Git，已自动初始化仓库（${inspected.currentBranch ?? 'main'}）并生成初始提交。`;
      } else if (createdInitialCommit) {
        notice = `检测到空 Git 仓库尚无提交，已自动创建初始提交（${inspected.currentBranch ?? 'main'}）。`;
      }

      return {
        ...inspected,
        createdDir,
        initializedGit,
        createdInitialCommit,
        notice
      };
    });
  }

  async ensureWorktree(
    repoPath: string,
    taskId: string,
    agentId?: string,
    bootstrapOptions?: WorktreeBootstrapOptions
  ): Promise<WorktreeInfo> {
    const resolvedRepo = path.resolve(repoPath);
    if (!(await this.isGitRepo(resolvedRepo))) {
      return {
        isGitRepo: false,
        worktreePath: resolvedRepo,
        branchName: null,
        baseBranch: null,
        warning: '目标目录不是 Git 仓库，将直接在原目录运行（无 Worktree 隔离）。'
      };
    }

    if (!(await this.hasCommits(resolvedRepo))) {
      return {
        isGitRepo: true,
        worktreePath: resolvedRepo,
        branchName: null,
        baseBranch: null,
        warning: 'Git 仓库尚无初始提交（HEAD 不存在），暂无法创建 Worktree，将直接在原目录运行。'
      };
    }

    return this.withRepoLock(resolvedRepo, async () => {
      const baseBranch = await this.getCurrentBranch(resolvedRepo);
      const baseRef = await this.requireBaseBranch(resolvedRepo, baseBranch);
      const branchName = agentId ? `gcdwork/${taskId}/${agentId}` : `gcdwork/${taskId}`;
      const worktreesRoot = path.join(resolvedRepo, '.worktrees');
      const worktreePath = agentId ? path.join(worktreesRoot, taskId, agentId) : path.join(worktreesRoot, taskId);

      if (fs.existsSync(worktreePath)) {
        if (!await this.isTaskWorktree(resolvedRepo, worktreePath, branchName)) throw new Error('任务目录已存在，但与当前任务分支不匹配。');
        return { isGitRepo: true, worktreePath, branchName, baseBranch };
      }

      await this.ensureWorktreesExcluded(resolvedRepo);
      fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
      // Check if branch already exists
      let branchExists = false;
      try {
        await this.git(resolvedRepo, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`]);
        branchExists = true;
      } catch {
        branchExists = false;
      }

      if (branchExists) {
        await this.git(resolvedRepo, ['worktree', 'add', worktreePath, branchName]);
      } else {
        await this.git(resolvedRepo, ['worktree', 'add', '-b', branchName, worktreePath, baseRef]);
      }

      const bootstrap = await this.bootstrapWorktree(resolvedRepo, worktreePath, branchName, bootstrapOptions);
      const warning = bootstrap.warnings.length > 0 ? bootstrap.warnings.join('；') : undefined;
      return { isGitRepo: true, worktreePath, branchName, baseBranch, warning, bootstrap };
    });
  }

  private async ensureWorktreesExcluded(resolvedRepo: string): Promise<void> {
    try {
      const commonDir = (await this.git(resolvedRepo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout;
      const infoDir = path.join(commonDir, 'info');
      const excludeFile = path.join(infoDir, 'exclude');
      fs.mkdirSync(infoDir, { recursive: true });
      const existing = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
      const lines = existing.split(/\r?\n/).map((l) => l.trim());
      if (lines.includes('.worktrees/') || lines.includes('.worktrees')) return;
      const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(excludeFile, `${prefix}.worktrees/\n`, 'utf8');
    } catch {
      // Best effort; do not block worktree creation if .git/info/exclude is read-only
    }
  }

  private parseRelativeEntryList(raw: string | null | undefined): string[] {
    if (!raw) return [];
    const items: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmedLine = line.trim();
      if (!trimmedLine || trimmedLine.startsWith('#')) continue;
      for (const part of trimmedLine.split(',')) {
        const cleaned = part.trim();
        if (cleaned && !cleaned.startsWith('#')) items.push(cleaned);
      }
    }
    return items;
  }

  private normalizeRepoRelativeEntry(raw: string): string | null {
    const trimmed = raw.trim().replace(/\\/g, '/');
    if (!trimmed || trimmed.includes('\0')) return null;
    if (path.posix.isAbsolute(trimmed) || path.win32.isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed)) {
      return null;
    }
    const normalized = path.posix.normalize(trimmed).replace(/\/+$/, '');
    if (
      !normalized ||
      normalized === '.' ||
      normalized === '..' ||
      normalized.startsWith('../') ||
      normalized === '.git' ||
      normalized.startsWith('.git/') ||
      normalized === '.worktrees' ||
      normalized.startsWith('.worktrees/')
    ) {
      return null;
    }
    return normalized;
  }

  private isStrictlyInside(rootDir: string, candidatePath: string): boolean {
    const rootNorm = process.platform === 'win32' ? path.resolve(rootDir).toLowerCase() : path.resolve(rootDir);
    const candNorm = process.platform === 'win32' ? path.resolve(candidatePath).toLowerCase() : path.resolve(candidatePath);
    const rel = path.relative(rootNorm, candNorm);
    return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
  }

  private async isGitIgnored(resolvedRepo: string, relPath: string): Promise<boolean> {
    try {
      await this.git(resolvedRepo, ['check-ignore', '--quiet', '--', relPath]);
      return true;
    } catch {
      return false;
    }
  }

  private async getWorktreeAdminDir(worktreePath: string): Promise<string | null> {
    try {
      const { stdout } = await this.git(worktreePath, ['rev-parse', '--path-format=absolute', '--git-dir']);
      return stdout || null;
    } catch {
      return null;
    }
  }

  private async bootstrapWorktree(
    resolvedRepo: string,
    worktreePath: string,
    branchName: string,
    options?: WorktreeBootstrapOptions
  ): Promise<WorktreeBootstrapSummary> {
    const summary: WorktreeBootstrapSummary = {
      copiedFiles: [],
      linkedDirs: [],
      setupExecuted: false,
      warnings: []
    };

    const repoReal = fs.realpathSync(resolvedRepo);
    const worktreeReal = fs.realpathSync(worktreePath);

    // 1. Copy gitignored files from .worktreeinclude + project.worktreeInclude
    const includeEntries: string[] = [];
    const includeFile = path.join(resolvedRepo, '.worktreeinclude');
    try {
      const st = fs.lstatSync(includeFile);
      if (st.isFile() && st.size <= 64 * 1024) {
        includeEntries.push(...this.parseRelativeEntryList(fs.readFileSync(includeFile, 'utf8')));
      }
    } catch {
      // No .worktreeinclude file in repo
    }
    includeEntries.push(...this.parseRelativeEntryList(options?.worktreeInclude));

    const seenIncludes = new Set<string>();
    for (const rawEntry of includeEntries) {
      const rel = this.normalizeRepoRelativeEntry(rawEntry);
      if (!rel) {
        summary.warnings.push(`Worktree 初始化跳过非法路径（禁止绝对路径或目录穿越）：${rawEntry}`);
        continue;
      }
      if (seenIncludes.has(rel)) continue;
      seenIncludes.add(rel);

      const src = path.resolve(resolvedRepo, rel);
      const dst = path.resolve(worktreePath, rel);
      if (!this.isStrictlyInside(resolvedRepo, src) || !this.isStrictlyInside(worktreePath, dst)) {
        summary.warnings.push(`Worktree 初始化跳过越界路径：${rawEntry}`);
        continue;
      }

      const srcStat = fs.lstatSync(src, { throwIfNoEntry: false });
      if (!srcStat) continue;
      if (srcStat.isSymbolicLink()) {
        try {
          if (!this.isStrictlyInside(repoReal, fs.realpathSync(src))) {
            summary.warnings.push(`Worktree 初始化跳过指向仓库外的符号链接：${rel}`);
            continue;
          }
        } catch {
          continue;
        }
      }
      if (fs.lstatSync(dst, { throwIfNoEntry: false })) {
        continue; // Already exists in worktree (e.g., Git tracked file)
      }
      if (!(await this.isGitIgnored(resolvedRepo, rel))) {
        summary.warnings.push(`跳过未在 .gitignore 中忽略的复制项「${rel}」（避免污染 Git Diff）`);
        continue;
      }
      try {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        if (srcStat.isDirectory()) {
          fs.cpSync(src, dst, { recursive: true, dereference: false });
        } else {
          fs.copyFileSync(src, dst);
        }
        summary.copiedFiles.push(rel);
      } catch (err) {
        summary.warnings.push(`复制忽略文件「${rel}」失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 2. Share gitignored dependency directories via Windows Directory Junction / POSIX dir symlink
    const sharedEntries = this.parseRelativeEntryList(options?.sharedDirs);
    const seenShared = new Set<string>();
    for (const rawEntry of sharedEntries) {
      const rel = this.normalizeRepoRelativeEntry(rawEntry);
      if (!rel) {
        summary.warnings.push(`共享目录跳过非法路径（禁止绝对路径或目录穿越）：${rawEntry}`);
        continue;
      }
      if (seenShared.has(rel)) continue;
      seenShared.add(rel);

      const src = path.resolve(resolvedRepo, rel);
      const dst = path.resolve(worktreePath, rel);
      if (!this.isStrictlyInside(resolvedRepo, src) || !this.isStrictlyInside(worktreePath, dst)) {
        summary.warnings.push(`共享目录跳过越界路径：${rawEntry}`);
        continue;
      }
      const srcStat = fs.lstatSync(src, { throwIfNoEntry: false });
      if (!srcStat) continue;
      if (!srcStat.isDirectory()) {
        summary.warnings.push(`共享目录「${rel}」在主仓库中不是目录，已跳过`);
        continue;
      }
      try {
        if (!this.isStrictlyInside(repoReal, fs.realpathSync(src))) {
          summary.warnings.push(`共享目录「${rel}」指向仓库外部，已拒绝挂接`);
          continue;
        }
      } catch {
        continue;
      }
      if (!(await this.isGitIgnored(resolvedRepo, rel))) {
        summary.warnings.push(`共享目录「${rel}」未被 .gitignore 忽略，已拒绝挂接`);
        continue;
      }
      if (fs.lstatSync(dst, { throwIfNoEntry: false })) {
        continue;
      }
      try {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
        summary.linkedDirs.push(rel);
      } catch (err) {
        summary.warnings.push(`挂接共享目录「${rel}」失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (summary.linkedDirs.length > 0) {
      const adminDir = await this.getWorktreeAdminDir(worktreeReal);
      if (adminDir) {
        try {
          fs.writeFileSync(
            path.join(adminDir, 'gcdwork-shared-links.json'),
            JSON.stringify({ linkedDirs: summary.linkedDirs }, null, 2),
            'utf8'
          );
        } catch {
          // Non-fatal: detachWorktreeLinks also performs an lstat scan on removal
        }
      }
    }

    // 3. Trusted post-create setup command hook
    const setupCmd = options?.worktreeSetupCmd?.trim();
    if (setupCmd) {
      const res = await this.runSetupCommand(setupCmd, resolvedRepo, worktreePath, branchName, options?.setupTimeoutMs);
      summary.setupExecuted = res.ok;
      if (!res.ok) {
        summary.warnings.push(`Worktree Setup Hook 执行失败：${res.error}`);
      }
    }

    return summary;
  }

  private runSetupCommand(
    command: string,
    resolvedRepo: string,
    worktreePath: string,
    branchName: string,
    timeoutMs = 180_000
  ): Promise<{ ok: boolean; error?: string }> {
    return new Promise((resolve) => {
      const isWin = process.platform === 'win32';
      const shellBin = isWin ? 'powershell.exe' : '/bin/sh';
      const wrappedWinCommand = `$LASTEXITCODE = 0; & { ${command} }; if (-not $?) { exit $(if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }) }; if ($LASTEXITCODE) { exit $LASTEXITCODE }`;
      const shellArgs = isWin
        ? ['-NoProfile', '-NonInteractive', '-Command', wrappedWinCommand]
        : ['-lc', command];

      const child = spawn(shellBin, shellArgs, {
        cwd: worktreePath,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          CI: 'true',
          NO_COLOR: '1',
          FORCE_COLOR: '0',
          GCDWORK_WORKTREE_PATH: worktreePath,
          GCDWORK_ROOT_PATH: resolvedRepo,
          GCDWORK_BRANCH: branchName
        }
      });

      let output = '';
      let timedOut = false;
      const append = (chunk: string) => {
        output = (output + chunk).slice(-4000);
      };
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', append);
      child.stderr?.on('data', append);

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, Math.max(1000, timeoutMs));

      child.once('error', (err) => {
        clearTimeout(timer);
        resolve({ ok: false, error: err.message });
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        if (timedOut) {
          resolve({ ok: false, error: `执行超时（>${Math.round(timeoutMs / 1000)}s）` });
          return;
        }
        if (code === 0) {
          resolve({ ok: true });
        } else {
          const detail = output.trim().slice(-240);
          resolve({ ok: false, error: detail ? `exit=${code} (${detail})` : `exit=${code}` });
        }
      });
    });
  }

  private unlinkJunctionOrSymlink(targetPath: string): void {
    const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
    if (!stat || !stat.isSymbolicLink()) return;
    try {
      fs.unlinkSync(targetPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EISDIR')) {
        // On Windows, rmdirSync on a junction removes only the reparse point without touching target contents
        fs.rmdirSync(targetPath);
      } else {
        throw err;
      }
    }
  }

  /**
   * Safely detaches all NTFS directory junctions and symlinks inside a worktree
   * BEFORE `git worktree remove --force` runs, guaranteeing host repo directories
   * (such as `node_modules`) are never recursively traversed or deleted.
   */
  async detachWorktreeLinks(worktreePath: string): Promise<void> {
    if (!fs.existsSync(worktreePath)) return;
    const resolvedWt = path.resolve(worktreePath);

    // 1. Detach any paths recorded in .git/worktrees/<name>/gcdwork-shared-links.json (and legacy manifest)
    const adminDir = await this.getWorktreeAdminDir(resolvedWt);
    if (adminDir) {
      for (const manifestName of ['gcdwork-shared-links.json', 'aiwork-shared-links.json']) {
        const manifestPath = path.join(adminDir, manifestName);
        try {
          if (fs.existsSync(manifestPath)) {
            const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { linkedDirs?: string[] };
            for (const rel of parsed.linkedDirs ?? []) {
              const safeRel = this.normalizeRepoRelativeEntry(rel);
              if (!safeRel) continue;
              const candidate = path.resolve(resolvedWt, safeRel);
              if (this.isStrictlyInside(resolvedWt, candidate)) {
                this.unlinkJunctionOrSymlink(candidate);
              }
            }
          }
        } catch {
          // Continue to lstat walk fallback
        }
      }
    }

    // 2. Non-following bounded lstat walk to catch any remaining junctions/symlinks
    const walk = (dir: string, depth: number) => {
      if (depth > 6) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name === '.git') continue;
        const full = path.join(dir, entry.name);
        const stat = fs.lstatSync(full, { throwIfNoEntry: false });
        if (!stat) continue;
        if (stat.isSymbolicLink()) {
          this.unlinkJunctionOrSymlink(full);
          continue;
        }
        if (stat.isDirectory()) {
          walk(full, depth + 1);
        }
      }
    };
    walk(resolvedWt, 0);
  }

  async getDiff(repoPath: string, worktreePath: string | null, branchName: string | null, baseBranch: string | null): Promise<DiffReport> {
    if (branchName && (!worktreePath || !await this.isTaskWorktree(repoPath, worktreePath, branchName))) {
      throw new Error('任务工作树不可用，请恢复原工作树后查看 Diff。');
    }
    const targetDir = worktreePath && fs.existsSync(worktreePath) ? worktreePath : repoPath;
    if (!(await this.isGitRepo(targetDir))) {
      return {
        isGitRepo: false,
        branchName: null,
        baseBranch: null,
        statusLines: [],
        diffStat: '',
        diffText: '',
        hasChanges: false
      };
    }

    const baseRef = baseBranch && branchName ? await this.requireBaseBranch(repoPath, baseBranch) : null;
    const statusRes = await this.git(targetDir, ['status', '--short', '--untracked-files=all']);
    const statusLines = statusRes.stdout ? statusRes.stdout.split(/\r?\n/).filter(Boolean) : [];

    let diffStat = '';
    let diffText = '';
    const hasHead = await this.hasCommits(targetDir);
    // A scratch index includes staged, unstaged and new files without changing the user's index.
    const commit = statusLines.length ? await this.snapshotWorktree(targetDir) : (hasHead ? 'HEAD' : null);
    if (commit) {
      const baseline = baseRef
        ? (await this.git(targetDir, ['merge-base', baseRef, commit])).stdout
        : hasHead ? 'HEAD' : null;
      const diffArgs = baseline ? ['diff', baseline, commit] : ['diff-tree', '--root', '--no-commit-id', '-r', commit];
      diffStat = (await this.git(targetDir, [...diffArgs, '--stat'])).stdout;
      diffText = (await this.git(targetDir, [...diffArgs, '-p'])).stdout;
    }

    let mergeCheck: DiffReport['mergeCheck'];
    if (baseRef && branchName && fs.existsSync(repoPath)) {
      try {
        const mergeCommit = commit === 'HEAD' ? `refs/heads/${branchName}` : commit!;
        await this.git(repoPath, ['merge-tree', '--write-tree', baseRef, mergeCommit]);
        mergeCheck = { clean: true, message: `可无冲突合并到 ${baseBranch}` };
      } catch (err) {
        const msg = this.gitErrorText(err);
        mergeCheck = {
          clean: false,
          message: msg.includes('CONFLICT') ? `检测到与 ${baseBranch} 存在合并冲突` : `预检查提示：${msg.slice(0, 160)}`
        };
      }
    }

    return {
      isGitRepo: true,
      branchName,
      baseBranch,
      statusLines,
      diffStat,
      diffText: diffText.slice(0, 120_000),
      hasChanges: statusLines.length > 0 || diffText.length > 0,
      mergeCheck
    };
  }

  private gitErrorText(err: unknown): string {
    const failure = err as { stdout?: string; stderr?: string; message?: string };
    return `${failure.stdout ?? ''}\n${failure.stderr ?? ''}`.trim() || failure.message || String(err);
  }

  private async snapshotWorktree(worktree: string): Promise<string> {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gcdwork-git-index-'));
    const env = {
      ...process.env, GIT_INDEX_FILE: path.join(scratch, 'index'),
      GIT_AUTHOR_NAME: 'gcdwork', GIT_AUTHOR_EMAIL: 'preview@gcdwork.local',
      GIT_COMMITTER_NAME: 'gcdwork', GIT_COMMITTER_EMAIL: 'preview@gcdwork.local'
    };
    try {
      const hasHead = await this.hasCommits(worktree);
      await this.git(worktree, hasHead ? ['read-tree', 'HEAD'] : ['read-tree', '--empty'], env);
      await this.git(worktree, ['add', '-A'], env);
      const tree = await this.git(worktree, ['write-tree'], env);
      const commit = await this.git(worktree, ['commit-tree', tree.stdout, ...(hasHead ? ['-p', 'HEAD'] : []), '-m', 'gcdwork merge preview'], env);
      return commit.stdout;
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }

  async commitAndMerge(
    repoPath: string,
    worktreePath: string,
    branchName: string,
    baseBranch: string,
    commitMessage: string,
    cleanup = true
  ): Promise<{ merged: boolean; cleanupComplete: boolean; message: string }> {
    const resolvedRepo = path.resolve(repoPath);
    return this.withRepoLock(resolvedRepo, async () => {
      if (!await this.isTaskWorktree(resolvedRepo, worktreePath, branchName)) throw new Error('任务工作树不可用，无法安全合并。');
      const current = await this.getCurrentBranch(resolvedRepo);
      const baseRef = await this.requireBaseBranch(resolvedRepo, baseBranch);
      const baseStatus = await this.git(resolvedRepo, ['status', '--porcelain', '--untracked-files=no']);
      if (baseStatus.stdout ||
          await this.readMergeHead(resolvedRepo)) throw new Error('主工作区存在未提交改动或未结束的合并。');
      // 1. Auto-stage & commit any uncommitted changes inside the worktree
      const status = await this.git(worktreePath, ['status', '--porcelain']);
      if (status.stdout.trim().length > 0) {
        await this.git(worktreePath, ['add', '-A']);
        await this.git(worktreePath, ['commit', '-m', commitMessage]);
      }

      const commit = await this.git(worktreePath, ['rev-parse', 'HEAD']);
      try {
        await this.git(resolvedRepo, ['merge-tree', '--write-tree', baseRef, commit.stdout]);
      } catch (err) {
        throw new Error(`无法合并至 ${baseBranch}：${this.gitErrorText(err).slice(0, 600)}`);
      }
      const originalHead = current === 'HEAD' ? (await this.git(resolvedRepo, ['rev-parse', 'HEAD'])).stdout : null;
      if (current !== baseBranch) await this.git(resolvedRepo, ['switch', '--no-guess', baseBranch]);
      try {
        if (await this.readMergeHead(resolvedRepo)) throw new Error('主工作区已有另一项合并。');
        await this.git(resolvedRepo, ['merge', '--no-ff', commit.stdout, '-m', `Merge ${branchName}: ${commitMessage}`]);
      } catch (err) {
        if (await this.readMergeHead(resolvedRepo) === commit.stdout) await this.git(resolvedRepo, ['merge', '--abort']);
        if (current !== baseBranch && !await this.readMergeHead(resolvedRepo)) {
          await this.git(resolvedRepo, originalHead ? ['checkout', '--detach', originalHead] : ['checkout', current]);
        }
        throw err;
      }

      // 3. Cleanup worktree & branch if requested
      let cleanupComplete = false;
      if (cleanup) {
        try {
          await this.detachWorktreeLinks(worktreePath);
          await this.git(resolvedRepo, ['worktree', 'remove', '--force', worktreePath]);
          this.cleanupEmptyParent(resolvedRepo, worktreePath);
          await this.git(resolvedRepo, ['branch', '-d', branchName]);
          cleanupComplete = true;
        } catch {
          // On Windows, a file handle may linger briefly; leave branch intact if removal fails
        }
      }

      const warning = cleanup && !cleanupComplete ? '，工作树或分支清理未完成，可稍后重试清理' : '';
      return { merged: true, cleanupComplete, message: `已将 ${branchName} 合并至 ${baseBranch}${warning}` };
    });
  }

  private async readMergeHead(repo: string): Promise<string | null> {
    const result = await this.git(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD']);
    try {
      return fs.readFileSync(result.stdout, 'utf8').trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async discardWorktree(repoPath: string, worktreePath: string | null, branchName: string | null): Promise<void> {
    if (!branchName) return;
    const resolvedRepo = path.resolve(repoPath);
    if (!(await this.isGitRepo(resolvedRepo))) throw new Error('原 Git 仓库不可用，无法清理任务分支。');
    await this.withRepoLock(resolvedRepo, async () => {
      if (worktreePath && fs.existsSync(worktreePath)) {
        if (!await this.isTaskWorktree(resolvedRepo, worktreePath, branchName)) throw new Error('无法确认工作树属于当前任务。');
        await this.detachWorktreeLinks(worktreePath);
        await this.git(resolvedRepo, ['worktree', 'remove', '--force', worktreePath]);
        this.cleanupEmptyParent(resolvedRepo, worktreePath);
      }
      const branch = await this.git(resolvedRepo, ['for-each-ref', '--format=%(refname)', `refs/heads/${branchName}`]);
      if (branch.stdout.split(/\r?\n/).includes(`refs/heads/${branchName}`)) await this.git(resolvedRepo, ['branch', '-D', branchName]);
    });
  }

  private cleanupEmptyParent(resolvedRepo: string, worktreePath: string): void {
    const worktreesRoot = path.resolve(resolvedRepo, '.worktrees');
    const parent = path.dirname(path.resolve(worktreePath));
    if (parent !== worktreesRoot && parent.startsWith(worktreesRoot + path.sep)) {
      try {
        fs.rmdirSync(parent);
      } catch {
        // Not empty or already removed
      }
    }
  }
}
