import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  buildClaudeExecArgs,
  buildClaudeMcpConfig,
  buildGenericCliArgs,
  executeOpenAiCompatible
} from '../adapters/adapterRegistry.js';
import {
  buildAgentPrompt,
  buildCodexExecArgs,
  buildDeepSeekRunPatch,
  classifyAgentJsonEvent,
  ensureAntigravityMcpConfig,
  resolveBinary
} from '../adapters/agentAdapters.js';
import { splitModelArgs } from '../adapters/agentModels.js';
import { spawnCli } from '../adapters/cliProcess.js';
import { parseAgyModels, parseAgyUsage } from '../adapters/agentRuntime.js';
import { addUsage, createEmptyUsage, estimateRunCost, extractUsageFromEvent, subtractCumulativeUsage } from '../billing/pricing.js';
import { applyBudgetApprovalOverride, evaluateTaskBudget } from '../billing/budgetGuard.js';
import { createServer } from '../index.js';
import { WorkbenchDB } from '../db/database.js';
import { GitWorktreeManager } from '../git/worktreeManager.js';
import type { ServerEvent } from '../types.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Budget approval grants only the breached allowance for the correct day', (t) => {
  const dir = createTempDir('gcdwork-allowance-');
  const db = new WorkbenchDB(path.join(dir, 'test.sqlite'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const task = db.createTask({ title: 'Limits', description: '', repoPath: dir,
    workflowMode: 'direct', assignedAgents: ['deepseek'], leadAgent: 'deepseek' });
  const settings = db.getSettings();
  settings.budget = { ...settings.budget, enabled: true, taskMaxTokens: 1000, taskMaxCostCny: 0.2, dailyMaxCostCny: 0.3 };
  const evaluate = () => evaluateTaskBudget(db, task.id, settings);
  const approve = (note: string) => applyBudgetApprovalOverride(db.getTask(task.id)!, note, settings, evaluate());
  assert.equal(approve('继续').extraTokens, 0);
  const run = db.createRun({ taskId: task.id, agentId: 'deepseek', billingMode: 'api', trigger: 'manual', prompt: 'test' });
  db.updateRun(run.id, { status: 'completed', totalTokens: 1000, costCny: 0.2 });
  assert.equal(approve('采用选项：关闭本任务预算拦截').bypassBudget, true);
  const grant = approve('不要关闭本任务预算拦截');
  assert.equal(grant.bypassBudget, false);
  assert.equal(grant.extraTokens, 500);
  assert.equal(grant.extraCostCny, 0.1);
  db.updateTask(task.id, { budgetOverride: grant });
  db.updateRun(run.id, { costCny: 0.3 });
  assert.deepEqual(evaluate().breaches.map(b => b.key), ['task_cost', 'daily_cost']);
  const both = approve('追加 50% 额度并继续');
  assert.equal(both.extraCostCny, 0.2);
  assert.equal(both.extraDailyCostCny, 0.15);
  db.updateTask(task.id, { budgetOverride: both });
  assert.equal(evaluate().breaches.length, 0);
  db.updateTask(task.id, { budgetOverride: { ...both, dailyBudgetDate: '2000-01-01' } });
  assert.deepEqual(evaluate().breaches.map(b => b.key), ['daily_cost']);
});

test('Worktree creation and merge reject detached or missing base branches before committing', async (t) => {
  const dir = createTempDir('gcdwork-base-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'gcdwork Test');
  git('config', 'user.email', 'test@gcdwork.local');
  git('commit', '--allow-empty', '-m', 'init');
  const manager = new GitWorktreeManager();
  git('checkout', '--detach');
  await assert.rejects(manager.ensureWorktree(dir, 'detached'), /HEAD/);
  assert.equal(git('branch', '--list', 'gcdwork/detached'), '');
  git('checkout', 'main');
  const wt = await manager.ensureWorktree(dir, 'legacy');
  fs.writeFileSync(path.join(wt.worktreePath, 'pending.txt'), 'pending');
  git('tag', 'removed');
  for (const base of ['HEAD', 'removed']) {
    await assert.rejects(manager.commitAndMerge(dir, wt.worktreePath, wt.branchName!, base, 'keep pending'), /分支/);
    assert.equal(git('-C', wt.worktreePath, 'status', '--short'), '?? pending.txt');
  }
});

test('Generic CLI keeps placeholder literals in substituted prompt and paths', () => {
  const result = buildGenericCliArgs({ argsTemplate: ['{{prompt}}', '--dir={{workdir}}'], extraArgs: [],
    prompt: 'Explain {{workdir}} and {{model}}', workingDir: 'repo/{{taskId}}', model: 'test',
    taskId: 't1', agentId: 'test', mcpUrl: 'http://localhost', inputMode: 'arg' });
  assert.deepEqual(result.args, ['Explain {{workdir}} and {{model}}', '--dir=repo/{{taskId}}']);
  assert.equal(result.feedStdin, false);
  const optional = buildGenericCliArgs({ argsTemplate: ['run', '--model', '{{model}}', '--quiet'], extraArgs: [],
    prompt: 'input', workingDir: '.', model: null, taskId: 't1', agentId: 'test', mcpUrl: '' });
  assert.deepEqual(optional.args, ['run', '--quiet']);
  assert.equal(optional.feedStdin, true);
});

test('Compatible API fails incomplete replies while preserving valid usage', async (t) => {
  const dir = createTempDir('gcdwork-incomplete-');
  const db = new WorkbenchDB(path.join(dir, 'test.sqlite'));
  const replies = [
    { error: { message: 'provider error' } },
    { choices: [{ message: { content: '  ' } }] },
    { choices: [{ finish_reason: 'length', message: { content: 'partial' } }] },
    { choices: [{ finish_reason: 'content_filter', message: { content: 'filtered' } }] },
    { choices: [{ message: { refusal: 'declined' } }] },
    { choices: [{ finish_reason: 'stop', message: { content: [{ type: 'text', text: 'done' }] } }] }
  ];
  const server = http.createServer((req, res) => {
    req.resume();
    res.end(JSON.stringify({ ...replies.shift(), usage: { prompt_tokens: 123, completion_tokens: 'bad' } }));
  });
  t.after(() => { server.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const settings = db.getSettings();
  const task = db.createTask({ title: 'API', description: '', repoPath: dir,
    workflowMode: 'direct', assignedAgents: ['deepseek'], leadAgent: 'deepseek' });
  while (replies.length) {
    const result = await executeOpenAiCompatible({
      settings, task, agentConfig: { ...settings.agents.deepseek, apiBaseUrl: `http://127.0.0.1:${addr.port}`, apiKeyEnvVar: null },
      prompt: 'test', workingDir: dir, repoGitDir: null, previousSessionId: null, runId: 'test',
      mcpUrl: '', busToken: '', busCliPath: '', onLog() {}, onSessionId() {}
    }, new AbortController().signal);
    assert.equal(result.exitCode, replies.length ? 1 : 0);
    assert.equal(result.usage.totalTokens, 123);
    if (!replies.length) assert.equal(result.summary, 'done');
  }
});

test('Diff review completion preserves later edits, additions and other drafts', async () => {
  const { remainingDiffComments } = await import(new URL('../../../web/src/diffReview.ts', import.meta.url).href);
  const sent = { id: 'a', comment: 'sent', filePath: 'app.ts', side: 'new', lineNumber: 1, codeSnippet: 'x' };
  const edited = { ...sent, comment: 'updated' };
  const added = { ...sent, id: 'b' };
  assert.deepEqual(remainingDiffComments([sent, added], [sent]), [added]);
  assert.deepEqual(remainingDiffComments([edited, added], [sent]), [edited, added]);
  assert.deepEqual(remainingDiffComments([added], [sent]), [added]);
});

test('Directory leases cover equivalent Windows paths and repository-wide reservations', (t) => {
  const tmpDir = createTempDir('gcdwork-lease-regression-');
  const db = new WorkbenchDB(path.join(tmpDir, 'test.sqlite'));
  t.after(() => { db.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const task = db.createTask({ title: 'Leases', description: 'Paths', repoPath: tmpDir,
    workflowMode: 'direct', assignedAgents: ['codex', 'deepseek'], leadAgent: 'codex' });
  db.reservePaths({ taskId: task.id, agentId: 'codex', paths: ['src/'], reason: 'editing' });
  for (const candidate of ['src/file.ts', './src/file.ts', 'src/../src/file.ts', ...(process.platform === 'win32' ? ['SRC/file.ts'] : [])]) {
    const result = db.reservePaths({ taskId: task.id, agentId: 'deepseek', paths: [candidate], reason: 'editing' });
    assert.equal(result.granted.length, 0, candidate);
    assert.equal(result.conflicts.length, 1, candidate);
  }
  assert.equal(db.releasePaths(task.id, 'codex', ['./src\\']), 1);
  db.reservePaths({ taskId: task.id, agentId: 'codex', paths: ['.'], reason: 'whole repository' });
  assert.equal(db.reservePaths({ taskId: task.id, agentId: 'deepseek', paths: ['other.ts'], reason: 'editing' }).conflicts.length, 1);
});

test('Restart backfill preserves recorded tokens and costs while repairing duration', (t) => {
  const tmpDir = createTempDir('gcdwork-backfill-regression-');
  const dbPath = path.join(tmpDir, 'test.sqlite');
  let db = new WorkbenchDB(dbPath);
  t.after(() => { db.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const task = db.createTask({ title: 'Billing', description: 'History', repoPath: tmpDir,
    workflowMode: 'direct', assignedAgents: ['deepseek'], leadAgent: 'deepseek' });
  const run = db.createRun({ taskId: task.id, agentId: 'deepseek', trigger: 'manual', prompt: 'test' });
  const usage = { inputTokens: 100, cachedTokens: 200, outputTokens: 50, reasoningTokens: 10, totalTokens: 350 };
  const costs = estimateRunCost('deepseek', null, usage);
  db.updateRun(run.id, { ...usage, ...costs, status: 'completed', durationMs: 0,
    endedAt: new Date(Date.parse(run.startedAt) + 2000).toISOString() });
  db.close();
  db = new WorkbenchDB(dbPath);
  const restored = db.getRun(run.id)!;
  for (const [key, value] of Object.entries({ ...usage, ...costs })) assert.equal(restored[key as keyof typeof restored], value, key);
  assert.equal(restored.durationMs, 2000);
});

test('Diff includes new files, excludes unrelated base commits, and leaves the real index untouched', async (t) => {
  const tmpDir = createTempDir('gcdwork-diff-regression-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const gitCmd = (...args: string[]) => execFileSync('git', args, { cwd: tmpDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  gitCmd('init', '-b', 'main');
  gitCmd('config', 'user.name', 'gcdwork Test');
  gitCmd('config', 'user.email', 'test@gcdwork.local');
  fs.writeFileSync(path.join(tmpDir, '.gitignore'), '.worktrees/\n');
  gitCmd('add', '.gitignore');
  gitCmd('commit', '-m', 'init');
  const git = new GitWorktreeManager();
  const wt = await git.ensureWorktree(tmpDir, 'task-diff-regression');
  fs.writeFileSync(path.join(wt.worktreePath, 'new-file.ts'), 'export const added = true;\n');
  fs.writeFileSync(path.join(tmpDir, 'base-only.ts'), 'export const unrelated = true;\n');
  gitCmd('add', 'base-only.ts');
  gitCmd('commit', '-m', 'unrelated base change');
  const report = await git.getDiff(tmpDir, wt.worktreePath, wt.branchName, wt.baseBranch);
  assert.match(report.diffText, /\+export const added = true/);
  assert.doesNotMatch(report.diffText, /base-only\.ts/);
  assert.match(report.diffStat, /new-file\.ts/);
  assert.equal(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: wt.worktreePath, encoding: 'utf8' }), '');
});

test('Settings rejects malformed values without corrupting dispatch configuration', async (t) => {
  const tmpDir = createTempDir('gcdwork-settings-regression-');
  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite') });
  t.after(async () => { await app.close(); db.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const original = db.getSettings();
  for (const payload of [{ agents: { codex: { extraArgs: null } } }, { maxAgentHops: -1 },
    { runTimeoutSec: 0 }, { agents: { codex: { id: 'deepseek' } } }, { autoWakeup: 'yes' }, null]) {
    const response = await app.inject({ method: 'PUT', url: '/api/settings', payload: JSON.stringify(payload), headers: { 'content-type': 'application/json' } });
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
    assert.deepEqual(db.getSettings(), original);
  }
});

test('Per-agent isolation refuses a directory that cannot create isolated Git worktrees', async (t) => {
  const tmpDir = createTempDir('gcdwork-isolation-regression-');
  const { app, db, runners, orchestrator } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite') });
  t.after(async () => { await app.close(); db.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  let executed = false;
  runners.execute = async () => { executed = true; throw new Error('Must not execute'); };
  const task = db.createTask({ title: 'Isolation', description: 'Independent agents', repoPath: tmpDir,
    workflowMode: 'parallel_split', isolationMode: 'per_agent', assignedAgents: ['codex', 'deepseek'], leadAgent: 'codex' });
  await assert.rejects(orchestrator.dispatchAgent(task.id, 'codex', 'implement'), /独立|隔离/);
  assert.equal(executed, false);
  assert.equal(db.getTask(task.id)?.status, 'blocked');
  db.updateTask(task.id, { agentWorkspaces: { codex: { agentId: 'codex', worktreePath: tmpDir,
    branchName: null, baseBranch: null, status: 'active' } } });
  await assert.rejects(orchestrator.dispatchAgent(task.id, 'codex', 'retry historical fallback'), /独立|隔离/);
  assert.equal(executed, false);
});

test('CLI discovery respects an explicit path and a configured command on PATH', () => {
  assert.equal(resolveBinary(path.join(os.tmpdir(), 'gcdwork-missing-cli', 'codex.exe'), 'codex'), null);
  assert.equal(path.resolve(resolveBinary('node', 'codex')!), path.resolve(process.execPath));
});

test('Deleting a task cleans merged per-agent worktrees retained by cleanup=false', async (t) => {
  const tmpDir = createTempDir('gcdwork-retained-worktree-');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir);
  const cmd = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  cmd('init', '-b', 'main');
  cmd('config', 'user.name', 'gcdwork Test');
  cmd('config', 'user.email', 'test@gcdwork.local');
  fs.writeFileSync(path.join(repoDir, '.gitignore'), '.worktrees/\n');
  cmd('add', '.gitignore');
  cmd('commit', '-m', 'init');
  const { app, db, orchestrator } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite') });
  t.after(async () => { await app.close(); db.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const task = db.createTask({ title: 'Retained worktree', description: 'Cleanup', repoPath: repoDir,
    workflowMode: 'direct', isolationMode: 'per_agent', assignedAgents: ['codex'], leadAgent: 'codex' });
  const prepared = await orchestrator.ensureAgentWorkspace(task, 'codex');
  const ws = prepared.agentWorkspaces.codex!;
  fs.writeFileSync(path.join(ws.worktreePath, 'added.txt'), 'new content\n');
  const merged = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/merge`, payload: { agentId: 'codex', cleanup: false } });
  assert.equal(merged.statusCode, 200);
  assert.equal(fs.existsSync(ws.worktreePath), true);
  assert.equal(db.getTask(task.id)?.agentWorkspaces.codex?.status, 'merged');
  const removed = await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}` });
  assert.equal(removed.statusCode, 200);
  assert.equal(fs.existsSync(ws.worktreePath), false);
  assert.equal(cmd('branch', '--list', ws.branchName!), '');
});

test('MCP can retrieve a complete referenced artifact and rejects artifacts from another task', async (t) => {
  const tmpDir = createTempDir('gcdwork-artifact-regression-');
  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), busToken: 'artifact-test-token' });
  t.after(async () => { await app.close(); db.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const makeTask = () => db.createTask({ title: 'Contract', description: 'Full content', repoPath: tmpDir,
    workflowMode: 'direct', assignedAgents: ['codex'], leadAgent: 'codex' });
  const task = makeTask();
  const content = 'Contract details\n'.repeat(100) + 'MANDATORY_END_OF_CONTRACT';
  const artifact = db.createArtifact({ taskId: task.id, author: 'human', title: 'Full contract', kind: 'contract', content });
  const call = (artifactId: string) => app.inject({ method: 'POST', url: '/mcp', headers: {
    authorization: 'Bearer artifact-test-token', accept: 'application/json, text/event-stream'
  }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'get_task_context', arguments: { task_id: task.id, artifact_id: artifactId }
  } } });
  const response = await call(artifact.id);
  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.json().result.content[0].text).artifact.content, content);
  const foreign = db.createArtifact({ taskId: makeTask().id, author: 'human', title: 'Other task', kind: 'note', content: 'private' });
  assert.equal((await call(foreign.id)).json().result.isError, true);
});

test('Default verification migrates Windows PowerShell-incompatible command chains', { skip: process.platform !== 'win32' }, (t) => {
  const tmpDir = createTempDir('gcdwork-verify-default-');
  const dbPath = path.join(tmpDir, 'test.sqlite');
  let db = new WorkbenchDB(dbPath);
  t.after(() => { db.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const project = db.listProjects()[0];
  db.updateProject(project.id, { verifyCommand: 'npm.cmd run build && npm.cmd run test' });
  db.close();
  db = new WorkbenchDB(dbPath);
  const command = db.getProject(project.id)!.verifyCommand!;
  const script = `[void][System.Management.Automation.ScriptBlock]::Create('${command.replaceAll("'", "''")}')`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'pipe', windowsHide: true });
});

test('Diff viewer decodes Git-quoted UTF-8 paths and keeps hunk line numbers accurate', async () => {
  const componentUrl = new URL('../../../web/src/components/DiffViewer.tsx', import.meta.url).href;
  const { parseUnifiedDiff } = await import(componentUrl);
  const report = parseUnifiedDiff('diff --git "a/\\344\\270\\255\\346\\226\\207 file.ts" "b/\\344\\270\\255\\346\\226\\207 file.ts"\n' +
    'index 1111111..2222222 100644\n--- "a/old"\n+++ "b/new"\n@@ -1 +1 @@\n-old\n+new\n');
  assert.equal(report[0].path, '中文 file.ts');
  assert.equal(report[0].lines.length, 3);
  assert.equal(report[0].lines[2].newLn, 1);
});

test('Log selection follows the newest active run unless a user pins a run', async () => {
  const componentUrl = new URL('../../../web/src/components/RunLogsPane.tsx', import.meta.url).href;
  const { selectLogRun } = await import(componentUrl);
  const first = { id: 'plan', startedAt: '2026-12-16T00:00:00.000Z', status: 'running' };
  const next = { ...first, id: 'code', startedAt: '2026-12-16T00:01:00.000Z' };
  const finished = { ...next, status: 'completed' };
  assert.equal(selectLogRun([], null), null);
  assert.equal(selectLogRun([first], null)?.id, first.id);
  assert.equal(selectLogRun([first, next], null)?.id, next.id);
  assert.equal(selectLogRun([next, { ...first, status: 'completed' }], first.id)?.id, first.id);
  assert.equal(selectLogRun([finished, first], null)?.id, first.id);
  assert.equal(selectLogRun([{ ...first, status: 'completed' }, finished], 'other-task')?.id, next.id);
});

test('Log snapshots preserve only newer matching live events and count them once', async () => {
  const componentUrl = new URL('../../../web/src/components/RunLogsPane.tsx', import.meta.url).href;
  const { mergeLogSnapshot } = await import(componentUrl);
  const entry = (sequence: number, stream = 'assistant') => ({ id: `log-${sequence}`, sequence, runId: 'run-a',
    taskId: 'task-a', agentId: 'deepseek', stream, text: `match ${sequence}`, timestamp: '2026-01-01T00:00:00.000Z' });
  const snapshot = { runId: 'run-a', snapshotSequence: 10, logs: [entry(10)], olderLogs: true, totalCount: 10, matchingCount: 2 };
  const live = [entry(8), entry(10), entry(11, 'tool'), entry(12), entry(12), { ...entry(13), runId: 'run-b' }];
  const merged = mergeLogSnapshot(snapshot, live, { stream: 'assistant', search: 'match' });
  assert.deepEqual(merged.logs.map((row: { id: string }) => row.id), ['log-10', 'log-12']);
  assert.equal(merged.totalCount, 12);
  assert.equal(merged.matchingCount, 3);
  const toolPage = mergeLogSnapshot({ ...snapshot, logs: [], matchingCount: 0 }, live, { stream: 'tool' });
  assert.deepEqual(toolPage.logs.map((row: { id: string }) => row.id), ['log-11']);
  assert.equal(toolPage.totalCount, 12);
  assert.equal(toolPage.matchingCount, 1);
});

test('Launcher ignores a stale PID that belongs to another Node application', { skip: process.platform !== 'win32' }, (t) => {
  const tmpDir = createTempDir('gcdwork-launcher-regression-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const launcher = fileURLToPath(new URL('../../../../scripts/gcdwork-launcher.ps1', import.meta.url));
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const script = `
    $ErrorActionPreference = 'Stop'
    $tokens = $null; $parseErrors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile(${quote(launcher)}, [ref]$tokens, [ref]$parseErrors)
    if ($parseErrors.Count) { throw 'Launcher parse failed' }
    $definition = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Stop-GcdworkInstance' }, $true)
    Invoke-Expression $definition.Extent.Text
    $pidFile = ${quote(path.join(tmpDir, 'fixture.pid'))}
    $serverEntry = 'C:\\gcdwork\\apps\\server\\dist\\index.js'
    $baseUrl = 'http://127.0.0.1:1'
    $script:stopCalls = 0
    function Test-GcdworkHealth { return $false }
    function Get-Process { param($Id, $ErrorAction) return [pscustomobject]@{ Id = $Id; ProcessName = 'node' } }
    function Get-CimInstance { param($ClassName, $Filter, $ErrorAction) return [pscustomobject]@{ CommandLine = $script:commandLine } }
    function Stop-Process { param($Id, [switch]$Force, $ErrorAction) $script:stopCalls++ }
    $script:commandLine = 'node C:\\unrelated\\server.js'
    Set-Content -LiteralPath $pidFile -Value '12345'
    Stop-GcdworkInstance
    if ($script:stopCalls -ne 0) { throw 'Killed an unrelated Node process' }
    $script:commandLine = 'node "C:\\gcdwork\\apps\\server\\dist\\index.js"'
    Set-Content -LiteralPath $pidFile -Value '12345'
    Stop-GcdworkInstance
    if ($script:stopCalls -ne 1) { throw 'Did not stop the verified gcdwork process' }
  `;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'pipe', windowsHide: true });
});

test('Antigravity discovery accepts tab-separated model and quota rows from the CLI', () => {
  assert.deepEqual(parseAgyModels('gemini-4-neon-high\tGemini 4 Neon (High)\r\ngemini-4-neon-low    Gemini 4 Neon (Low)\r\n'), [
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' }
  ]);
  assert.deepEqual(parseAgyUsage('Gemini Models\tWeekly Limit Remaining\t87%\t2026-12-03T13:33:36Z\r\n' +
    'Claude and GPT models\tFive Hour Limit Remaining\t0%\t1970-01-01T00:00:00Z\r\n'), [
    { label: 'Gemini Models · 每周', value: '87%', remainingPercent: 87, resetsAt: '2026-12-03T13:33:36.000Z' },
    { label: 'Claude and GPT models · 5 小时', value: '0%', remainingPercent: 0, resetsAt: undefined }
  ]);
});

test('Agent model changes persist and the runtime endpoint displays genuine snapshot values', async (t) => {
  const tmpDir = createTempDir('gcdwork-models-');
  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite') });
  t.after(async () => {
    await app.close();
    db.close();
    fs.unlinkSync(path.join(tmpDir, 'agy-quota.json'));
    fs.unlinkSync(path.join(tmpDir, 'test.sqlite'));
    fs.rmdirSync(tmpDir);
  });
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(tmpDir, 'agy-quota.json'), JSON.stringify({
    updatedAt: now,
    quota: { 'gemini-weekly': { remaining_fraction: 0, reset_time: '2027-02-09T10:00:00Z' } }
  }));
  const settings = db.getSettings();
  settings.agents.codex.enabled = false;
  settings.agents.codex.extraArgs = ['--model=previous-model', '-c', 'model="last-model"', '--ephemeral'];
  settings.agents.deepseek.enabled = false;
  settings.agents.antigravity.binaryPath = process.execPath;
  db.saveSettings(settings);

  const modelUrl = '/api/agents/codex/model';
  const invalid = await app.inject({ method: 'PATCH', url: modelUrl, payload: { model: '--invalid' } });
  assert.equal(invalid.statusCode, 400);

  const updated = await app.inject({ method: 'PATCH', url: modelUrl, payload: { model: 'vendor/new-model' } });
  assert.equal(updated.statusCode, 200);
  assert.deepEqual(splitModelArgs(db.getSettings().agents.codex), { model: 'last-model', args: ['--ephemeral'] });
  await app.inject({ method: 'PUT', url: '/api/settings', payload: settings });
  assert.equal(db.getSettings().agents.codex.model, 'vendor/new-model');

  const runtime = await app.inject({ method: 'GET', url: '/api/agents/runtime' });
  assert.equal(runtime.statusCode, 200);
  assert.equal(runtime.headers['access-control-allow-origin'], undefined);
  assert.equal(runtime.json().antigravity.quota.updatedAt, now);
  assert.deepEqual(runtime.json().antigravity.quota.metrics, [
    { label: 'gemini · 每周', value: '0%', remainingPercent: 0, resetsAt: '2027-02-09T10:00:00Z' }
  ]);

  await app.inject({ method: 'PATCH', url: modelUrl, payload: { model: null } });
  assert.equal(db.getSettings().agents.codex.model, null);
});

test('Shutdown rejects foreign origins and accepts a local request', async (t) => {
  const tmpDir = createTempDir('gcdwork-shutdown-');
  let shutdownCalled = false;
  const { app, db } = await createServer({
    dbPath: path.join(tmpDir, 'test.sqlite'),
    onShutdown: () => {
      shutdownCalled = true;
    }
  });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const denied = await app.inject({
    method: 'POST',
    url: '/api/system/shutdown',
    headers: { origin: 'https://example.org' },
    payload: {}
  });
  assert.equal(denied.statusCode, 403);
  assert.equal(shutdownCalled, false);
  const res = await app.inject({ method: 'POST', url: '/api/system/shutdown', payload: {} });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['access-control-allow-origin'], undefined);
  assert.equal(res.json().ok, true);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(shutdownCalled, true);
});

test('Billing usage parser, cost estimator, and /api/billing/summary aggregate runs accurately', async (t) => {
  const codexUsage = extractUsageFromEvent({
    type: 'turn.completed',
    usage: { input_tokens: 100000, cached_input_tokens: 80000, output_tokens: 2000, reasoning_output_tokens: 500 }
  });
  assert.deepEqual(codexUsage, {
    inputTokens: 20000,
    cachedTokens: 80000,
    outputTokens: 2000,
    reasoningTokens: 500,
    totalTokens: 102000
  });

  const dshUsage = extractUsageFromEvent({
    type: 'status',
    phase: 'step_end',
    usage: { inputTokens: 1000, cacheReadTokens: 50000, cacheWriteTokens: 0, outputTokens: 1500, totalTokens: 52500 }
  });
  assert.deepEqual(dshUsage, {
    inputTokens: 1000,
    cachedTokens: 50000,
    outputTokens: 1500,
    reasoningTokens: 0,
    totalTokens: 52500
  });

  const agyUsage = extractUsageFromEvent({
    event: 'result',
    result: { usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 500 } }
  });
  assert.deepEqual(agyUsage, {
    inputTokens: 3000,
    cachedTokens: 1000,
    outputTokens: 500,
    reasoningTokens: 0,
    totalTokens: 4500
  });

  const dshCost = estimateRunCost('deepseek', 'deepseek-flash', dshUsage!);
  assert.equal(dshCost.billingMode, 'api');
  assert.ok(dshCost.costCny > 0);

  const tmpDir = createTempDir('gcdwork-billing-');
  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite') });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const task = db.createTask({
    title: 'Billing Summary Test',
    description: 'Check billing endpoint',
    repoPath: tmpDir,
    workflowMode: 'direct',
    assignedAgents: ['codex', 'deepseek'],
    leadAgent: 'codex'
  });

  const r1 = db.createRun({ taskId: task.id, agentId: 'deepseek', modelUsed: 'deepseek-flash', billingMode: 'api', trigger: 'manual', prompt: 'p1' });
  db.updateRun(r1.id, {
    status: 'completed',
    ...dshUsage!,
    durationMs: 4200,
    costCny: dshCost.costCny,
    costUsd: dshCost.costUsd,
    endedAt: new Date().toISOString()
  });

  const r2 = db.createRun({ taskId: task.id, agentId: 'codex', modelUsed: 'gpt-6-astra', billingMode: 'subscription', trigger: 'wakeup', prompt: 'p2' });
  const codexCost = estimateRunCost('codex', 'gpt-6-astra', codexUsage!);
  db.updateRun(r2.id, {
    status: 'completed',
    ...codexUsage!,
    durationMs: 12500,
    costCny: codexCost.costCny,
    costUsd: codexCost.costUsd,
    endedAt: new Date().toISOString()
  });

  const res = await app.inject({
    method: 'GET',
    url: '/api/billing/summary?range=all'
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['access-control-allow-origin'], undefined);
  const body = res.json();
  assert.equal(body.totals.runsCount, 2);
  assert.equal(body.totals.totalTokens, 102000 + 52500);
  assert.equal(body.totals.durationMs, 16700);
  assert.ok(body.totals.apiCostCny > 0);
  assert.ok(body.totals.subscriptionEquivUsd > 0);
  assert.equal(body.byTask.length, 1);
  assert.equal(body.runs.length, 2);
});

test('Projects CRUD, live Git inspection, verifyCommand prompt injection, and task model overrides', async (t) => {
  const tmpDir = createTempDir('gcdwork-proj-');
  const repoDir = path.join(tmpDir, 'demo-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@gcdwork.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'gcdwork Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['add', 'index.ts'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  // Create 1 dirty untracked file so dirtyCount === 1
  fs.writeFileSync(path.join(repoDir, 'dirty.txt'), 'unsaved\n', 'utf8');

  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite') });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Register project
  const createProj = await app.inject({
    method: 'POST',
    url: '/api/projects',
    payload: {
      name: 'Demo Repo',
      repoPath: repoDir,
      verifyCommand: 'npm.cmd test',
      defaultWorkflowMode: 'plan_code_review',
      defaultLeadAgent: 'antigravity'
    }
  });
  assert.equal(createProj.statusCode, 200);
  assert.equal(createProj.headers['access-control-allow-origin'], undefined);
  const proj = createProj.json();
  assert.equal(proj.name, 'Demo Repo');
  assert.equal(proj.isGitRepo, true);
  assert.equal(proj.currentBranch, 'main');
  assert.equal(proj.dirtyCount, 1);
  assert.equal(proj.verifyCommand, 'npm.cmd test');

  // Duplicate repo path rejected with 409
  const dupProj = await app.inject({
    method: 'POST',
    url: '/api/projects',
    payload: { name: 'Dup', repoPath: repoDir }
  });
  assert.equal(dupProj.statusCode, 409);

  // 2. Create task linked to project with per-role modelOverrides
  const createTask = await app.inject({
    method: 'POST',
    url: '/api/tasks',
    payload: {
      projectId: proj.id,
      title: 'Feature with per-role models',
      description: 'Test project link and model overrides',
      workflowMode: 'plan_code_review',
      assignedAgents: ['antigravity', 'codex', 'deepseek'],
      leadAgent: 'antigravity',
      modelOverrides: {
        antigravity: 'gemini-4-neon-high',
        deepseek: 'deepseek-v4-pro'
      },
      autoStart: false
    }
  });
  assert.equal(createTask.statusCode, 200);
  const { task } = createTask.json();
  assert.equal(task.projectId, proj.id);
  assert.equal(path.resolve(task.repoPath), path.resolve(repoDir));
  assert.deepEqual(task.modelOverrides, {
    antigravity: 'gemini-4-neon-high',
    deepseek: 'deepseek-v4-pro'
  });

  // Global defaults remain untouched
  assert.equal(db.getSettings().agents.antigravity.model, null);
  assert.equal(db.getSettings().agents.deepseek.model, null);

  // Prompt builder injects project's verifyCommand
  const prompt = buildAgentPrompt({
    task,
    agentId: 'codex',
    instruction: 'implement',
    recentMessages: [],
    artifacts: [],
    mcpUrl: 'http://127.0.0.1:4388/mcp',
    busCliPath: 'D:\\gcdwork\\scripts\\gcdwork-bus.mjs',
    verifyCommand: proj.verifyCommand
  });
  assert.match(prompt, /npm\.cmd test/);

  // 3. Filter tasks by projectId & update task-level model overrides mid-task
  const filteredTasks = await app.inject({ method: 'GET', url: `/api/tasks?projectId=${proj.id}` });
  assert.equal(filteredTasks.statusCode, 200);
  assert.equal(filteredTasks.json().length, 1);

  const invalidPatch = await app.inject({
    method: 'PATCH',
    url: `/api/tasks/${task.id}/models`,
    payload: { modelOverrides: { codex: '--bad-model' } }
  });
  assert.equal(invalidPatch.statusCode, 400);

  const patchModels = await app.inject({
    method: 'PATCH',
    url: `/api/tasks/${task.id}/models`,
    payload: { modelOverrides: { codex: 'gpt-6-astra', deepseek: null } }
  });
  assert.equal(patchModels.statusCode, 200);
  assert.deepEqual(patchModels.json().task.modelOverrides, {
    antigravity: 'gemini-4-neon-high',
    codex: 'gpt-6-astra'
  });

  // 4. Deleting project keeps task intact and clears projectId
  const delProj = await app.inject({ method: 'DELETE', url: `/api/projects/${proj.id}` });
  assert.equal(delProj.statusCode, 200);
  const taskAfter = db.getTask(task.id);
  assert.ok(taskAfter);
  assert.equal(taskAfter.projectId, null);

  // 5. Human message to @all on a 'done' task still reactivates task (instead of silently ignoring)
  const settings = db.getSettings();
  settings.agents.codex.enabled = false;
  settings.agents.antigravity.enabled = false;
  settings.agents.deepseek.enabled = false;
  db.saveSettings(settings);
  db.updateTask(task.id, { status: 'done' });
  const humanBroadcast = await app.inject({
    method: 'POST',
    url: `/api/tasks/${task.id}/messages`,
    payload: { fromAgent: 'human', toAgent: 'all', content: 'ping all', triggerAgent: true }
  });
  assert.equal(humanBroadcast.statusCode, 200);
  assert.equal(db.getTask(task.id)?.status, 'in_progress');

  // 6. getLatestSessionId only resumes sessions recorded in the same workingDir
  const runWt = db.createRun({
    taskId: task.id,
    agentId: 'deepseek',
    workingDir: path.join(repoDir, '.worktrees', task.id),
    trigger: 'manual',
    prompt: 'wt run'
  });
  db.updateRun(runWt.id, { sessionId: 'sess-wt-1', status: 'completed' });
  assert.equal(db.getLatestSessionId(task.id, 'deepseek', path.join(repoDir, '.worktrees', task.id)), 'sess-wt-1');
  assert.equal(db.getLatestSessionId(task.id, 'deepseek', repoDir), null);
});

test('SQLite + MCP Bus + Circuit Breaker + File Leases end-to-end', async () => {
  const tmpDir = createTempDir('gcdwork-test-');
  const dbPath = path.join(tmpDir, 'test.sqlite');
  const { app, db } = await createServer({ dbPath, port: 0, busToken: 'integration-only-token' });
  // Disable auto-spawn of external CLIs during unit test by disabling wakeup execution?
  // Instead, test circuit breaker directly with autoWakeup=true and maxHops=1 + disabled agent runner.
  const settings = db.getSettings();
  settings.agents.codex.enabled = false;
  settings.agents.antigravity.enabled = false;
  settings.agents.deepseek.enabled = false;
  db.saveSettings(settings);

  try {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: {
        title: 'Test MCP Bus Collaboration',
        description: 'Verify shared MCP tools and circuit breaker',
        repoPath: tmpDir,
        workflowMode: 'plan_code_review',
        assignedAgents: ['antigravity', 'codex', 'deepseek'],
        leadAgent: 'antigravity',
        maxHops: 1,
        autoStart: false
      }
    });
    assert.equal(createRes.statusCode, 200);
    const { task } = createRes.json() as { task: { id: string } };

    // 1. Call MCP endpoint: post_artifact
    const mcpHeaders = {
      'content-type': 'application/json',
      authorization: 'Bearer integration-only-token',
      accept: 'application/json, text/event-stream'
    };

    const artCall = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: mcpHeaders,
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'post_artifact',
          arguments: {
            task_id: task.id,
            author: 'antigravity',
            title: 'API Contract v1',
            kind: 'contract',
            content: 'POST /login -> { token: string }'
          }
        }
      }
    });
    assert.equal(artCall.statusCode, 200);
    const artifacts = db.listArtifacts(task.id);
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].title, 'API Contract v1');

    // 2. Call MCP endpoint: reserve_paths (conflict detection)
    await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: mcpHeaders,
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'reserve_paths',
          arguments: { task_id: task.id, agent_id: 'codex', action: 'reserve', paths: ['src/auth.ts'] }
        }
      }
    });
    const leaseConflict = db.reservePaths({
      taskId: task.id,
      agentId: 'deepseek',
      paths: ['src/auth.ts'],
      reason: 'edit'
    });
    assert.equal(leaseConflict.conflicts.length, 1);

    // 3. Call MCP endpoint: send_message hop 1 (allowed) -> hop 2 (trips circuit breaker maxHops=1)
    await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: mcpHeaders,
      payload: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'send_message',
          arguments: {
            task_id: task.id,
            from_agent: 'antigravity',
            to_agent: 'codex',
            content: 'Please implement /login',
            artifact_id: artifacts[0].id
          }
        }
      }
    });
    assert.equal(db.getTask(task.id)?.hopCount, 1);

    // Codex reads inbox via MCP
    const unreadBefore = db.readInbox(task.id, 'codex', false);
    assert.equal(unreadBefore.length, 1);
    assert.equal(unreadBefore[0].artifactId, artifacts[0].id);

    // Second hop exceeds maxHops=1 -> trips circuit breaker to waiting_approval
    await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: mcpHeaders,
      payload: {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'send_message',
          arguments: {
            task_id: task.id,
            from_agent: 'codex',
            to_agent: 'deepseek',
            content: 'Please review /login'
          }
        }
      }
    });
    const trippedTask = db.getTask(task.id);
    assert.equal(trippedTask?.status, 'waiting_approval');
    assert.match(trippedTask?.pendingApprovalReason ?? '', /防死循环熔断/);
  } finally {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GitWorktreeManager creates worktree, inspects diff, and merges cleanly', async () => {
  const repoDir = createTempDir('gcdwork-git-');
  const dbPath = path.join(repoDir, 'db.sqlite');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@gcdwork.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'gcdwork Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['add', 'hello.txt'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  const { app, db, git } = await createServer({ dbPath, port: 0 });
  try {
    const wt = await git.ensureWorktree(repoDir, 'task-wt01');
    assert.equal(wt.isGitRepo, true);
    assert.equal(wt.branchName, 'gcdwork/task-wt01');
    assert.ok(fs.existsSync(wt.worktreePath));

    fs.writeFileSync(path.join(wt.worktreePath, 'hello.txt'), 'v1\nv2 from agent\n', 'utf8');
    const diff = await git.getDiff(repoDir, wt.worktreePath, wt.branchName, wt.baseBranch);
    assert.equal(diff.hasChanges, true);
    assert.match(diff.diffText, /v2 from agent/);

    const merged = await git.commitAndMerge(repoDir, wt.worktreePath, wt.branchName!, wt.baseBranch!, 'add v2', true);
    assert.equal(merged.merged, true);
    assert.equal(fs.readFileSync(path.join(repoDir, 'hello.txt'), 'utf8').replace(/\r\n/g, '\n'), 'v1\nv2 from agent\n');
  } finally {
    await app.close();
    db.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Relay skips consumed reviews, preserves pending work, and only humans reopen a ready task', async (t) => {
  const dir = createTempDir('gcdwork-relay-');
  const { app, db, orchestrator, runners } = await createServer({ dbPath: path.join(dir, 'test.sqlite') });
  const prompts: string[] = [];
  const idle = async () => {
    for (let i = 0; i < 200 && orchestrator.getActiveRunCount(); i++) await delay(10);
    assert.equal(orchestrator.getActiveRunCount(), 0);
  };
  t.after(async () => { await idle(); await app.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const task = db.createTask({ title: 'Relay', description: 'Weekly report', repoPath: dir,
    workflowMode: 'plan_code_review', leadAgent: 'antigravity', assignedAgents: ['antigravity', 'deepseek', 'codex'] });
  const send = (fromAgent: 'human' | 'codex', content: string) => {
    const msg = db.createMessage({ taskId: task.id, fromAgent, toAgent: 'deepseek', content });
    return { id: msg.id, ...orchestrator.handleBusMessage(task.id, msg.id) };
  };
  runners.execute = async input => {
    prompts.push(input.prompt);
    return { exitCode: 0, summary: '', sessionId: null, modelUsed: null, durationMs: 1, timedOut: false, cancelled: false,
      usage: { inputTokens: 1, cachedTokens: 10, outputTokens: 1, reasoningTokens: 0, totalTokens: 12 } };
  };
  const start = async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const run = runners.execute;
    runners.execute = async input => { await gate; return run(input); };
    await orchestrator.dispatchAgent(task.id, 'deepseek', 'implement');
    runners.execute = run;
    return async () => { release(); await idle(); };
  };

  const finish = await start();
  const review = send('codex', 'consumed-review');
  assert.deepEqual(review.wokenAgents, ['deepseek']);
  assert.deepEqual(orchestrator.handleBusMessage(task.id, review.id).wokenAgents, [], 'duplicate pending delivery');
  assert.ok(db.readInbox(task.id, 'deepseek').some(m => m.id === review.id));
  await finish();
  assert.equal(prompts.length, 1, 'reading the review during a run must consume its queued wakeup');
  assert.equal(orchestrator.handleBusMessage(task.id, review.id).wokenAgents.length, 0);
  assert.equal(db.getTask(task.id)?.hopCount, 1);

  const finishAgain = await start();
  send('codex', 'already-read');
  db.readInbox(task.id, 'deepseek');
  send('codex', 'unread-one');
  send('codex', 'unread-two');
  await finishAgain();
  assert.equal(prompts.length, 3, 'batch unread messages into a single follow-up');
  assert.equal(prompts[2].split('unread-one').length, 2);
  assert.doesNotMatch(prompts[2], /请先调用|read_inbox/);
  assert.equal(db.readInbox(task.id, 'deepseek', false).length, 0);
  assert.match(prompts[2], /unread-two/);
  assert.equal(prompts[2].split('unread-two').length, 2, 'do not repeat the wakeup in recent history');
  assert.match(prompts[2], /不要等待/);

  const end = await start();
  send('codex', 'late-review');
  orchestrator.updateTaskStatusFromBus(task.id, 'deepseek', 'ready_for_merge');
  await end();
  assert.equal(db.getTask(task.id)?.status, 'ready_for_merge');
  assert.equal(prompts.length, 4);
  assert.deepEqual(send('codex', 'late-notification').wokenAgents, []);
  assert.equal(db.getTask(task.id)?.status, 'ready_for_merge');
  assert.deepEqual(send('human', 'please revise').wokenAgents, ['deepseek']);
  await idle();
  assert.equal(db.getTask(task.id)?.status, 'in_progress');
  assert.equal(prompts.length, 5);

  const finishLarge = await start();
  const older = send('human', 'older-message-' + 'a'.repeat(3500));
  const newer = send('human', 'newer-message-' + 'b'.repeat(3500));
  await finishLarge();
  assert.equal(prompts.length, 8, 'if the runner ignores the overflow notice, drain the unconsumed messages');
  assert.match(prompts[6], /older-message-/);
  assert.match(prompts[6], /read_inbox/);
  assert.doesNotMatch(prompts[6], /newer-message-/);
  assert.match(prompts[7], /newer-message-/);
  assert.deepEqual(db.getMessage(older.id)?.readBy, ['deepseek']);
  assert.deepEqual(db.getMessage(newer.id)?.readBy, ['deepseek']);
});

test('Direct delivery excludes in-flight messages, preserves failed messages and resumes with fresh context', async (t) => {
  const { app, db, orchestrator, runners } = await createServer({ dbPath: ':memory:' });
  const dir = createTempDir('gcdwork-delivery-');
  t.after(async () => { await app.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const task = db.createTask({ title: 'Chat', description: 'Original requirement', repoPath: dir,
    workflowMode: 'direct', assignedAgents: ['codex'], leadAgent: 'codex' });
  const old = db.createArtifact({ taskId: task.id, author: 'deepseek', title: 'old', kind: 'note', content: 'old' });
  await delay(5);
  const seen: Array<{ prompt: string; session?: string | null; inbox: number }> = [];
  runners.execute = async input => {
    const response = await app.inject({ method: 'POST', url: '/mcp',
      headers: { authorization: `Bearer ${input.busToken}`, accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_inbox',
        arguments: { task_id: task.id, agent_id: 'codex' } } } });
    seen.push({ prompt: input.prompt, session: input.previousSessionId,
      inbox: JSON.parse(response.json().result.content[0].text).unreadCount });
    return { exitCode: seen.length === 2 ? 1 : 0, summary: '', sessionId: 'session-a', modelUsed: null,
      durationMs: 1, timedOut: false, cancelled: false, usage: createEmptyUsage() };
  };
  const deliver = async (content: string) => {
    const message = db.createMessage({ taskId: task.id, fromAgent: 'human', toAgent: 'codex', content });
    assert.deepEqual(orchestrator.handleBusMessage(task.id, message.id).wokenAgents, ['codex']);
    assert.deepEqual(orchestrator.handleBusMessage(task.id, message.id).wokenAgents, []);
    for (let i = 0; i < 100 && orchestrator.getActiveRunCount(); i++) await delay(10);
    assert.equal(orchestrator.getActiveRunCount(), 0);
    return db.getMessage(message.id)!;
  };
  assert.deepEqual((await deliver('first-turn')).readBy, ['codex']);
  const fresh = db.createArtifact({ taskId: task.id, author: 'deepseek', title: 'fresh', kind: 'note', content: 'new' });
  assert.deepEqual((await deliver('second-turn')).readBy, []);
  assert.deepEqual(seen.map(s => s.inbox), [0, 0]);
  assert.ok(seen[0].prompt.includes(old.id));
  assert.ok(seen[0].prompt.length < 600);
  assert.equal(seen[1].session, 'session-a');
  assert.ok(seen[1].prompt.includes(fresh.id));
  assert.ok(!seen[1].prompt.includes(old.id));
  assert.doesNotMatch(seen[1].prompt, /first-turn|Original requirement|read_inbox/);
});

test('finish_turn is opt-in and scoped, commits one linked handoff after release and supports rollback to legacy tools', async (t) => {
  const dir = createTempDir('gcdwork-finish-');
  const { app, db, orchestrator, runners } = await createServer({ dbPath: ':memory:', busToken: 'operator-test' });
  const task = db.createTask({ title: 'Relay', description: 'Test', repoPath: dir,
    workflowMode: 'plan_code_review', leadAgent: 'codex', assignedAgents: ['codex', 'deepseek'] });
  let token = '';
  let release!: () => void;
  const nextPrompts: string[] = [];
  const sourcePrompts: string[] = [];
  const idle = async () => {
    for (let i = 0; i < 200 && orchestrator.getActiveRunCount(); i++) await delay(10);
    assert.equal(orchestrator.getActiveRunCount(), 0);
  };
  t.after(async () => { release?.(); await idle(); await app.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  runners.execute = async input => {
    if (input.agentConfig.id === 'codex') {
      sourcePrompts.push(input.prompt);
      token = input.busToken;
      await new Promise<void>(resolve => { release = resolve; });
    } else {
      nextPrompts.push(input.prompt);
      assert.deepEqual(db.listLeases(task.id), []);
    }
    return { exitCode: 0, summary: '', sessionId: null, modelUsed: null,
      durationMs: 1, timedOut: false, cancelled: false, usage: createEmptyUsage() };
  };
  const call = async (method: string, params: object, bearer = token) => {
    const res = await app.inject({ method: 'POST', url: '/mcp',
      headers: { authorization: `Bearer ${bearer}`, accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method, params } });
    assert.equal(res.statusCode, 200);
    return res.json().result;
  };
  const list = async (bearer = token) => (await call('tools/list', {}, bearer)).tools.map((tool: { name: string }) => tool.name);
  const toggle = async (enableFinishTurn: boolean) => {
    const res = await app.inject({ method: 'PUT', url: '/api/settings', payload: { enableFinishTurn } });
    assert.equal(res.json().enableFinishTurn, enableFinishTurn);
  };
  const start = () => orchestrator.dispatchAgent(task.id, 'codex', 'Review');
  await start();
  const legacy = await list();
  assert.ok(legacy.includes('reserve_paths') && legacy.includes('send_message') && !legacy.includes('finish_turn'));
  await toggle(true);
  assert.deepEqual(await list(), legacy, 'an in-flight run keeps its original tool set');
  release(); await idle();
  await start();
  assert.ok((await list()).includes('finish_turn'));
  assert.ok(!(await list('operator-test')).includes('finish_turn'));
  assert.match(sourcePrompts[1], /finish_turn/);
  const payload = { task_id: task.id, agent_id: 'codex', to_agent: 'deepseek', status: 'in_progress',
    message: 'review-next', artifact: { title: 'Review', kind: 'review', content: 'Review text' } };
  const finish = (patch = {}) => call('tools/call', { name: 'finish_turn', arguments: { ...payload, ...patch } });
  for (const bad of [{ agent_id: 'deepseek' }, { task_id: 'other' }, { to_agent: 'codex' }, { to_agent: 'all' },
    { to_agent: 'antigravity' }, { status: 'ready_for_merge' }, { message: '  ' }, { status: 'done' }]) {
    assert.equal((await finish(bad)).isError, true);
  }
  db.reservePaths({ taskId: task.id, agentId: 'codex', paths: ['file.ts'], reason: 'testing' });
  const [one, two] = await Promise.all([finish(), finish()]);
  assert.deepEqual([one, two].map(r => JSON.parse(r.content[0].text).duplicate).sort(), [false, true]);
  assert.equal((await finish({ message: 'conflict' })).isError, true);
  assert.equal((await call('tools/call', { name: 'send_message', arguments: {
    task_id: task.id, from_agent: 'codex', to_agent: 'deepseek', content: 'duplicate'
  } })).isError, true);
  assert.equal(db.listArtifacts(task.id).length, 0);
  assert.equal(nextPrompts.length, 0);
  assert.equal(db.listLeases(task.id).length, 1);
  release(); await idle();
  const artifacts = db.listArtifacts(task.id);
  assert.equal(artifacts.length, 1);
  assert.equal(db.listMessages(task.id).filter(m => m.artifactId === artifacts[0].id).length, 1);
  assert.equal(db.getTask(task.id)?.hopCount, 1);
  assert.equal(nextPrompts.length, 1);
  assert.equal(nextPrompts[0].split('review-next').length, 2);
  assert.equal(nextPrompts[0].split(artifacts[0].id).length, 2);
  assert.ok(db.listRuns(task.id).every(run => run.status === 'completed'));
  await toggle(false);
  await start();
  assert.deepEqual(await list(), legacy);
  assert.doesNotMatch(sourcePrompts[2], /finish_turn/);
  release(); await idle();
});

test('finish_turn rejects partial writes, respects approvals and only applies explicit status on clean exit', async (t) => {
  const dir = createTempDir('gcdwork-end-');
  const { app, db, orchestrator, runners, bus } = await createServer({ dbPath: ':memory:' });
  const settings = db.getSettings();
  db.saveSettings({ ...settings, enableFinishTurn: true,
    budget: { ...settings.budget, enabled: true, taskMaxTokens: 1000, actionOnExceed: 'pause_approval' } });
  const completed = new Set<string>();
  bus.on('run:updated', (event: ServerEvent) => {
    if (event.type === 'run:updated' && event.run.status === 'completed') completed.add(event.run.taskId);
  });
  t.after(async () => { await app.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (const scenario of ['timeout', 'failed', 'cancelled', 'approval', 'budget', 'ready_for_merge', 'blocked', 'rollback']) {
    const task = db.createTask({ title: scenario, description: 'Test', repoPath: dir,
      workflowMode: 'direct', leadAgent: 'codex', assignedAgents: ['codex'] });
    const message = db.createMessage({ taskId: task.id, fromAgent: 'human', toAgent: 'codex', content: 'work' });
    let staged = false;
    runners.execute = async input => {
      const response = await app.inject({ method: 'POST', url: '/mcp',
        headers: { authorization: `Bearer ${input.busToken}`, accept: 'application/json, text/event-stream' },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'finish_turn', arguments: {
          task_id: task.id, agent_id: 'codex', to_agent: 'human', message: 'result',
          status: scenario === 'blocked' ? 'blocked' : 'ready_for_merge',
          artifact: { kind: 'note', title: 'result', content: 'details' }
        } } } });
      staged = JSON.parse(response.json().result.content[0].text).staged;
      if (scenario === 'approval') db.updateTask(task.id, { status: 'waiting_approval', pendingApprovalReason: 'wait' });
      return { exitCode: scenario === 'failed' ? 1 : 0, summary: 'Final', sessionId: null, modelUsed: null,
        durationMs: 1, timedOut: scenario === 'timeout', cancelled: scenario === 'cancelled',
        usage: scenario === 'budget' ? { ...createEmptyUsage(), inputTokens: 1100, totalTokens: 1100 } : createEmptyUsage() };
    };
    const original = db.createMessage;
    if (scenario === 'rollback') db.createMessage = function(input) {
      if (input.artifactId) throw new Error('fixture message failure');
      return original.call(this, input);
    };
    orchestrator.handleBusMessage(task.id, message.id);
    for (let i = 0; i < 200 && orchestrator.getActiveRunCount(); i++) await delay(10);
    db.createMessage = original;
    assert.equal(orchestrator.getActiveRunCount(), 0);
    assert.ok(staged, scenario);
    const committed = scenario === 'blocked' || scenario === 'ready_for_merge';
    assert.equal(completed.has(task.id), committed, 'no premature completion event');
    assert.equal(db.getTask(task.id)?.status, committed ? scenario :
      ['approval', 'budget'].includes(scenario) ? 'waiting_approval' : 'in_progress');
    if (scenario === 'budget') {
      assert.equal(db.getTask(task.id)?.pendingApproval?.category, 'budget');
      assert.equal(db.listRuns(task.id)[0].totalTokens, 1100);
    }
    assert.equal(db.listArtifacts(task.id).length, committed ? 1 : 0);
    assert.equal(db.listMessages(task.id).filter(m => m.fromAgent === 'codex').length, committed ? 1 : 0);
    assert.deepEqual(db.getMessage(message.id)?.readBy, committed ? ['codex'] : []);
    if (scenario === 'rollback') assert.match(db.listRuns(task.id)[0].errorText ?? '', /fixture message failure/);
  }
});

test('Relay checks broadcast receipts separately for each busy recipient', async (t) => {
  const dir = createTempDir('gcdwork-broadcast-');
  const { app, db, orchestrator, runners } = await createServer({ dbPath: path.join(dir, 'test.sqlite') });
  const task = db.createTask({ title: 'Broadcast', description: 'Relay', repoPath: dir,
    workflowMode: 'plan_code_review', leadAgent: 'codex', assignedAgents: ['codex', 'deepseek', 'antigravity'] });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  t.after(async () => {
    release();
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  runners.execute = async () => {
    await held;
    return { exitCode: 0, summary: '', sessionId: null, modelUsed: null, durationMs: 1, timedOut: false, cancelled: false,
      usage: { inputTokens: 1, cachedTokens: 10, outputTokens: 1, reasoningTokens: 0, totalTokens: 12 } };
  };
  await Promise.all(['deepseek', 'antigravity'].map(aid => orchestrator.dispatchAgent(task.id, aid, 'work')));
  const broadcast = db.createMessage({ taskId: task.id, fromAgent: 'codex', toAgent: 'all', content: 'review' });
  orchestrator.handleBusMessage(task.id, broadcast.id);
  db.readInbox(task.id, 'deepseek');
  release();
  for (let i = 0; i < 200 && orchestrator.getActiveRunCount(); i++) await delay(10);
  assert.equal(orchestrator.getActiveRunCount(), 0);
  const runs = db.listRuns(task.id);
  assert.deepEqual(runs.filter(r => r.trigger === 'wakeup').map(r => r.agentId), ['antigravity']);
  assert.equal(runs.reduce((n, r) => n + r.totalTokens, 0), 36);
});

test('Dispatch reserves the Agent, keeps approvals, and finalizes setup failures', async (t) => {
  const tmpDir = createTempDir('gcdwork-dispatch-');
  const { app, db, bus, runners, orchestrator } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite') });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const failures: string[] = [];
  let starts = 0;
  let busToken = '';
  runners.execute = async (input) => {
    starts++;
    busToken = input.busToken;
    await held;
    throw new Error('fixture setup failed');
  };
  bus.on('run:updated', (event: ServerEvent) => {
    if (event.type === 'run:updated' && event.run.status === 'failed') failures.push(event.run.id);
  });
  t.after(async () => {
    release();
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const makeTask = (title: string) => db.createTask({ title, description: 'fixture', repoPath: tmpDir,
    workflowMode: 'direct', assignedAgents: ['codex', 'antigravity'], leadAgent: 'codex' });
  const task = makeTask('Dispatch lifecycle');
  const other = makeTask('Separate task');
  const dispatch = (agentId: 'codex' | 'deepseek' = 'codex') => app.inject({ method: 'POST', url: `/api/tasks/${task.id}/dispatch`,
    payload: { agentId, instruction: 'fixture' } });
  const concurrent = await Promise.all([dispatch(), dispatch()]);
  assert.deepEqual(concurrent.map((res) => res.statusCode).sort(), [200, 409]);
  assert.equal(starts, 1);
  assert.equal(db.listMessages(task.id).filter((message) => message.fromAgent === 'human').length, 1);
  assert.equal((await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/discard` })).statusCode, 409);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}` })).statusCode, 409);

  const mcpCall = (taskId: string) => app.inject({ method: 'POST', url: '/mcp',
    headers: { authorization: `Bearer ${busToken}`, accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_task_context', arguments: { task_id: taskId } } } });
  assert.equal((await mcpCall(task.id)).json().result.isError, undefined);
  assert.equal((await mcpCall(other.id)).json().result.isError, true);

  const queued = db.createMessage({ taskId: task.id, fromAgent: 'antigravity', toAgent: 'codex', content: 'queued handoff' });
  assert.deepEqual(orchestrator.handleBusMessage(task.id, queued.id).wokenAgents, ['codex']);
  db.updateTask(task.id, { status: 'waiting_approval', pendingApprovalReason: 'fixture approval' });
  assert.equal((await dispatch()).statusCode, 409);
  const statusOverride = await app.inject({ method: 'POST', url: '/api/bus/status', headers: { authorization: `Bearer ${busToken}` },
    payload: { taskId: task.id, agentId: 'codex', status: 'in_progress' } });
  assert.equal(statusOverride.statusCode, 409);
  release();
  for (let i = 0; i < 30 && orchestrator.getActiveRunCount(); i++) await delay(10);
  assert.equal(orchestrator.getActiveRunCount(), 0);
  assert.equal(failures.length, 1);
  assert.equal(db.getRun(failures[0])?.errorText, 'fixture setup failed');
  assert.equal(db.getTask(task.id)?.pendingApprovalReason, 'fixture approval');
  assert.equal(starts, 1);
  assert.equal((await mcpCall(task.id)).statusCode, 401);

  const settings = db.getSettings();
  settings.agents.deepseek.enabled = false;
  db.saveSettings(settings);
  db.updateTask(task.id, { status: 'queued' });
  assert.equal((await dispatch('deepseek')).statusCode, 409);
  assert.equal(starts, 1);
});

test('Missing paths block dispatch without switching repos or dropping branch metadata', async (t) => {
  const tmp = createTempDir('gcdwork-missing-worktree-');
  const { app, db, orchestrator } = await createServer({ dbPath: path.join(tmp, 'test.sqlite') });
  t.after(async () => { await app.close(); db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const makeTask = (repoPath: string) => db.createTask({ title: 'fixture', description: 'fixture', repoPath,
    workflowMode: 'direct', assignedAgents: ['codex'], leadAgent: 'codex' });
  const task = makeTask(tmp);
  const metadata = { worktreePath: path.join(tmp, 'missing'), branchName: `gcdwork/${task.id}`, baseBranch: 'main' };
  db.updateTask(task.id, metadata);
  await assert.rejects(orchestrator.dispatchAgent(task.id, 'codex', 'fixture'), /工作树不可用/);
  const blocked = db.getTask(task.id)!;
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.worktreePath, metadata.worktreePath);
  assert.equal(blocked.branchName, metadata.branchName);
  assert.equal(db.listRuns(task.id).length, 0);

  const missingRepo = makeTask(path.join(tmp, 'other-missing'));
  await assert.rejects(orchestrator.dispatchAgent(missingRepo.id, 'codex', 'fixture'), /项目目录不可用/);
  assert.equal(db.getTask(missingRepo.id)?.worktreePath, null);
});

test('Merge preview includes uncommitted edits and a conflict leaves the base workspace clean', async (t) => {
  const tmp = createTempDir('gcdwork-merge-conflict-');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const cmd = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  cmd('init', '-b', 'main');
  cmd('config', 'user.name', 'gcdwork Test');
  cmd('config', 'user.email', 'test@gcdwork.local');
  fs.writeFileSync(path.join(repo, 'conflict.txt'), 'base\n');
  cmd('add', 'conflict.txt');
  cmd('commit', '-m', 'base');
  const { app, db, git } = await createServer({ dbPath: path.join(tmp, 'test.sqlite') });
  t.after(async () => { await app.close(); db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const tree = await git.ensureWorktree(repo, 'fixture');
  fs.writeFileSync(path.join(repo, 'conflict.txt'), 'main version\n');
  cmd('commit', '-am', 'main edit');
  fs.writeFileSync(path.join(tree.worktreePath, 'conflict.txt'), 'task version\n');
  const preview = await git.getDiff(repo, tree.worktreePath, tree.branchName, tree.baseBranch);
  assert.equal(preview.mergeCheck?.clean, false);
  await assert.rejects(git.commitAndMerge(repo, tree.worktreePath, tree.branchName!, tree.baseBranch!, 'task edit'), /无法合并/);
  assert.equal(cmd('status', '--porcelain', '--untracked-files=no'), '');
  assert.equal(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')), false);
  assert.equal(fs.readFileSync(path.join(tree.worktreePath, 'conflict.txt'), 'utf8').trim(), 'task version');
});

test('Messages and billing paginate detail without truncating history or totals', async (t) => {
  const tmp = createTempDir('gcdwork-pagination-');
  const { app, db } = await createServer({ dbPath: path.join(tmp, 'test.sqlite') });
  t.after(async () => { await app.close(); db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const task = db.createTask({ title: 'Ledger fixture', description: 'fixture', repoPath: tmp,
    workflowMode: 'direct', assignedAgents: ['deepseek'], leadAgent: 'deepseek' });
  for (let i = 1; i <= 201; i++) db.createMessage({ taskId: task.id, fromAgent: 'human', toAgent: 'deepseek', content: String(i) });
  const detail = (await app.inject(`/api/tasks/${task.id}`)).json();
  assert.equal(detail.messages.at(-1).content, '201');
  assert.equal(detail.messages[0].content, '2');
  assert.equal(detail.olderMessages, true);
  assert.deepEqual((await app.inject(`/api/tasks/${task.id}/messages?before=${detail.messages[0].id}`)).json().messages.map((m: {content: string}) => m.content), ['1']);
  for (let i = 1; i <= 501; i++) {
    const run = db.createRun({ taskId: task.id, agentId: 'deepseek', trigger: 'manual', prompt: 'fixture' });
    db.updateRun(run.id, { status: 'completed', costCny: 1, totalTokens: 10, endedAt: new Date().toISOString() });
  }
  const response = await app.inject('/api/billing/summary?runPage=6&runAgent=deepseek&runSearch=ledger');
  assert.equal(response.statusCode, 200);
  const billing = response.json();
  assert.equal(billing.totals.runsCount, 501);
  assert.equal(billing.totals.apiCostCny, 501);
  assert.equal(billing.byAgent.find((agent: {agentId: string}) => agent.agentId === 'deepseek').runsCount, 501);
  assert.equal(billing.byTask[0].runsCount, 501);
  assert.deepEqual(billing.runsPage, { page: 6, pageSize: 100, matchingCount: 501 });
  assert.equal(billing.runs.length, 1);
});

test('Windows adapter launches a batch shim whose directory and argument contain spaces', { skip: process.platform !== 'win32' }, async (t) => {
  const tmp = createTempDir('gcdwork cli spaces-');
  const script = path.join(tmp, 'fixture.cmd');
  t.after(() => { fs.unlinkSync(script); fs.rmdirSync(tmp); });
  fs.writeFileSync(script, '@echo off\r\necho %~1\r\n');
  const child = spawnCli(script, ['model id with spaces'], { cwd: tmp, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  assert.equal(output.trim(), 'model id with spaces');
});

test('DeepSeek stdio MCP patch, Codex session resume args, and dsh log classification work as expected', () => {
  // 1. DeepSeek per-run patch mounts stdio MCP bridge with per-run token + optional model override
  const patch = buildDeepSeekRunPatch({
    mcpStdioPath: '/scripts/gcdwork-mcp-stdio.mjs',
    mcpUrl: 'http://127.0.0.1:4388/mcp',
    busToken: 'tok-abc',
    workingDir: '/work/task-1',
    model: 'deepseek-reasoner'
  }) as Array<Record<string, unknown>>;
  assert.equal(patch.length, 2);
  const inserted = (patch[0].insert as Array<Record<string, unknown>>)[0];
  assert.equal(inserted.id, 'gcdwork-mcp-bus');
  assert.equal(inserted.name, '@deepseek-ai/dsh-mcp-client');
  const mcpCfg = inserted.config as Record<string, unknown>;
  assert.equal(mcpCfg.transport, 'stdio');
  assert.equal(mcpCfg.serverName, 'gcdwork-bus');
  assert.deepEqual(mcpCfg.args, ['/scripts/gcdwork-mcp-stdio.mjs', 'http://127.0.0.1:4388/mcp']);
  assert.deepEqual(mcpCfg.env, { GCDWORK_BUS_TOKEN: 'tok-abc', GCDWORK_MCP_URL: 'http://127.0.0.1:4388/mcp' });
  assert.equal((patch[1].config as Record<string, unknown>).model, 'deepseek-reasoner');

  // 2. Codex args: fresh run vs resumed session
  const freshArgs = buildCodexExecArgs({
    workingDir: '/work/task-1',
    repoGitDir: '/repo/.git',
    mcpUrl: 'http://127.0.0.1:4388/mcp',
    model: 'gpt-6-astra',
    extraArgs: [],
    previousSessionId: null
  });
  assert.equal(freshArgs.includes('resume'), false);
  assert.equal(freshArgs.at(-1), '-');

  const resumedArgs = buildCodexExecArgs({
    workingDir: '/work/task-1',
    repoGitDir: '/repo/.git',
    mcpUrl: 'http://127.0.0.1:4388/mcp',
    model: 'gpt-6-astra',
    extraArgs: [],
    previousSessionId: '01a22746-5fed-7000-0000-000000000001'
  });
  const resumeIdx = resumedArgs.indexOf('resume');
  assert.ok(resumeIdx > resumedArgs.indexOf('--add-dir'), 'parent flags must precede resume');
  assert.equal(resumedArgs.at(-2), '01a22746-5fed-7000-0000-000000000001');
  assert.equal(resumedArgs.at(-1), '-');

  // 3. DeepSeek JSON stream classification separates thinking / tool_call / tool_result from assistant text
  const thinking = classifyAgentJsonEvent({ type: 'thinking', text: 'internal chain' }, '{}', '');
  assert.equal(thinking.stream, 'stdout');
  assert.equal(thinking.assistantText, undefined);

  const toolCall = classifyAgentJsonEvent({ type: 'tool_call', tool: 'mcp__gcdwork-bus__send_message', input: { to: 'human' } }, '{}', '');
  assert.equal(toolCall.stream, 'tool');
  assert.equal(toolCall.assistantText, undefined);

  const toolResult = classifyAgentJsonEvent({ type: 'tool_result', status: 'completed', result: '{"ok":true}' }, '{}', '');
  assert.equal(toolResult.stream, 'tool');
  assert.equal(toolResult.assistantText, undefined);

  const textEv = classifyAgentJsonEvent({ type: 'text', text: '晚安' }, '{}', '');
  assert.equal(textEv.stream, 'assistant');
  assert.equal(textEv.assistantText, '晚安');

  const dupFinal = classifyAgentJsonEvent({ type: 'final', text: '晚安' }, '{}', '晚安');
  assert.equal(dupFinal.skipLog, true);
  assert.equal(dupFinal.assistantText, '晚安');

  const agyDelta = classifyAgentJsonEvent(
    { event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'hi' } },
    '{}',
    ''
  );
  assert.equal(agyDelta.skipLog, true);

  const agyTool = classifyAgentJsonEvent(
    { event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'call_mcp_tool', duration_seconds: 1.5 } },
    '{}',
    ''
  );
  assert.equal(agyTool.stream, 'tool');
  assert.match(agyTool.text, /call_mcp_tool/);

  // 4. Resumed session uses concise incremental prompt without repeating original task description
  const dummyTask = {
    id: 'task-demo',
    projectId: null,
    title: 'Demo',
    description: 'ORIGINAL_DESC_ONLY_ON_TURN1',
    repoPath: '/repo',
    worktreePath: null,
    branchName: null,
    baseBranch: null,
    workflowMode: 'direct' as const,
    isolationMode: 'shared' as const,
    status: 'in_progress' as const,
    assignedAgents: ['deepseek' as const],
    leadAgent: 'deepseek' as const,
    modelOverrides: {},
    automation: { autoVerify: false, autoCompare: false, judgeAgent: null, lastPipelineKey: null },
    agentWorkspaces: {},
    hopCount: 0,
    maxHops: 6,
    failureCount: 0,
    pendingApprovalReason: null,
    pendingApproval: null,
    budgetOverride: null,
    lastVerification: null,
    createdAt: '',
    updatedAt: ''
  };
  const turn1Prompt = buildAgentPrompt({
    task: dummyTask,
    agentId: 'deepseek',
    instruction: 'init',
    recentMessages: [],
    artifacts: [],
    mcpUrl: 'http://127.0.0.1:4388/mcp',
    busCliPath: '/scripts/gcdwork-bus.mjs',
    verifyCommand: 'npm test',
    resumedSession: false
  });
  assert.match(turn1Prompt, /ORIGINAL_DESC_ONLY_ON_TURN1/);
  assert.match(turn1Prompt, /npm test/);

  const resumedPrompt = buildAgentPrompt({
    task: dummyTask,
    agentId: 'deepseek',
    instruction: '只需回复3',
    recentMessages: [],
    artifacts: [],
    mcpUrl: 'http://127.0.0.1:4388/mcp',
    busCliPath: '/scripts/gcdwork-bus.mjs',
    verifyCommand: 'npm test',
    resumedSession: true
  });
  assert.doesNotMatch(resumedPrompt, /ORIGINAL_DESC_ONLY_ON_TURN1/);
  assert.doesNotMatch(resumedPrompt, /npm test/);
  assert.match(resumedPrompt, /只需回复3/);
});

test('Cleaned Git tasks cannot preview or verify unrelated main workspace changes', async (t) => {
  const dir = createTempDir('gcdwork-cleaned-');
  const repoPath = path.join(dir, 'repo');
  fs.mkdirSync(repoPath);
  const { app, db } = await createServer({ dbPath: path.join(dir, 'test.sqlite'), port: 0 });
  t.after(async () => { await app.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoPath, stdio: 'pipe' });
  git('init', '-b', 'main');
  git('-c', 'user.name=Test', '-c', 'user.email=test@gcdwork.local', 'commit', '--allow-empty', '-m', 'init');
  fs.writeFileSync(path.join(repoPath, 'unrelated.txt'), 'local changes');
  const task = db.createTask({ title: 'Cleaned', description: '', repoPath,
    workflowMode: 'direct', assignedAgents: ['codex'], leadAgent: 'codex' });
  for (const status of ['done', 'blocked'] as const) {
    db.updateTask(task.id, { status, worktreePath: null, branchName: null, baseBranch: status === 'done' ? 'main' : null });
    const diff = await app.inject(`/api/tasks/${task.id}/diff`);
    assert.equal(diff.statusCode, 200);
    assert.equal(diff.json().hasChanges, false);
    assert.doesNotMatch(diff.body, /unrelated/);
    const verify = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/verify`,
      payload: { command: 'node -e "console.log(123)"' } });
    assert.equal(verify.statusCode, 409);
    assert.equal(db.listArtifacts(task.id).length, 0);
  }
});

test('Verify Runner executes commands, writes test_report artifacts, and blocks when worktree is missing', async (t) => {
  const tmpDir = createTempDir('gcdwork-verify-');
  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), port: 0 });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const proj = db.createProject({
    name: 'VerifyProj',
    repoPath: tmpDir,
    verifyCommand: 'node -e "console.log(\'VERIFY_PASS_OK\')"'
  });
  const task = db.createTask({
    projectId: proj.id,
    title: 'Verify Gate Fixture',
    description: 'fixture',
    repoPath: tmpDir,
    workflowMode: 'direct',
    assignedAgents: ['codex'],
    leadAgent: 'codex'
  });

  // 1. Default project verifyCommand succeeds and records artifact + lastVerification
  const passRes = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/verify`, payload: {} });
  assert.equal(passRes.statusCode, 200);
  const passJson = passRes.json();
  assert.equal(passJson.ok, true);
  assert.equal(passJson.verification.status, 'passed');
  assert.equal(passJson.verification.exitCode, 0);
  assert.match(passJson.verification.output, /VERIFY_PASS_OK/);
  assert.ok(passJson.artifact.id);
  assert.equal(passJson.artifact.kind, 'test_report');
  assert.equal(db.getTask(task.id)?.lastVerification?.artifactId, passJson.artifact.id);

  // 2. Failing override command records failed status & exit code
  const failRes = await app.inject({
    method: 'POST',
    url: `/api/tasks/${task.id}/verify`,
    payload: { command: 'node -e "console.error(\'BOOM_FAIL\'); process.exit(2)"' }
  });
  assert.equal(failRes.statusCode, 200);
  const failJson = failRes.json();
  assert.equal(failJson.ok, false);
  assert.equal(failJson.verification.status, 'failed');
  assert.equal(failJson.verification.exitCode, 2);
  assert.match(failJson.verification.output, /BOOM_FAIL/);
  assert.equal(db.listArtifacts(task.id).filter((a) => a.kind === 'test_report').length, 2);

  // 3. Missing worktree rejects verify with 409
  db.updateTask(task.id, { worktreePath: path.join(tmpDir, 'missing-wt'), branchName: 'gcdwork/missing', baseBranch: 'main' });
  const blockedRes = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/verify`, payload: {} });
  assert.equal(blockedRes.statusCode, 409);
});

test('Structured MCP approval request persists rich metadata and defaults resume to requesting agent', async (t) => {
  const tmpDir = createTempDir('gcdwork-approval-');
  const { app, db, runners, orchestrator } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), port: 0, busToken: 'approval-token' });
  const dispatched: string[] = [];
  runners.execute = async (input) => {
    dispatched.push(input.agentConfig.id);
    return {
      exitCode: 0,
      summary: 'stubbed resume ok',
      sessionId: null,
      modelUsed: null,
      usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 },
      durationMs: 1,
      timedOut: false,
      cancelled: false
    };
  };
  const settings = db.getSettings();
  settings.agents.codex.enabled = true;
  settings.agents.deepseek.enabled = true;
  db.saveSettings(settings);
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const task = db.createTask({
    title: 'Structured Approval Fixture',
    description: 'fixture',
    repoPath: tmpDir,
    workflowMode: 'plan_code_review',
    assignedAgents: ['codex', 'deepseek'],
    leadAgent: 'codex'
  });

  const reqCall = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer approval-token',
      accept: 'application/json, text/event-stream'
    },
    payload: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'request_human_approval',
        arguments: {
          task_id: task.id,
          agent_id: 'deepseek',
          category: 'permission',
          title: '申请安装新依赖包',
          reason: '需要安装 lodash 以完成数据聚合',
          command: 'npm install lodash',
          target_paths: ['package.json', 'package-lock.json'],
          options: ['同意安装', '改用原生 JS 实现']
        }
      }
    }
  });
  assert.equal(reqCall.statusCode, 200);

  const waiting = db.getTask(task.id)!;
  assert.equal(waiting.status, 'waiting_approval');
  assert.equal(waiting.pendingApproval?.category, 'permission');
  assert.equal(waiting.pendingApproval?.title, '申请安装新依赖包');
  assert.equal(waiting.pendingApproval?.requestedBy, 'deepseek');
  assert.equal(waiting.pendingApproval?.command, 'npm install lodash');
  assert.deepEqual(waiting.pendingApproval?.targetPaths, ['package.json', 'package-lock.json']);
  assert.deepEqual(waiting.pendingApproval?.options, ['同意安装', '改用原生 JS 实现']);

  // Approve without explicit resumeAgent -> clears pendingApproval and targets deepseek (not leadAgent codex)
  const approveRes = await app.inject({
    method: 'POST',
    url: `/api/tasks/${task.id}/approval`,
    payload: { decision: 'approve', note: '采用选项：改用原生 JS 实现' }
  });
  assert.equal(approveRes.statusCode, 200);
  const resumed = db.getTask(task.id)!;
  assert.equal(resumed.status, 'in_progress');
  assert.equal(resumed.pendingApproval, null);
  assert.equal(resumed.pendingApprovalReason, null);
  const decisionMsg = db.listMessages(task.id).find((m) => m.kind === 'approval_decision');
  assert.equal(decisionMsg?.toAgent, 'deepseek');
  for (let i = 0; i < 60 && (dispatched.length === 0 || orchestrator.getActiveRunCount() > 0); i++) {
    await delay(25);
  }
  assert.deepEqual(dispatched, ['deepseek']);
});

test('Run logs lazy-load by run with cursor pagination, stream filtering, and escaped keyword search', async (t) => {
  const tmpDir = createTempDir('gcdwork-runlogs-');
  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), port: 0 });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const task = db.createTask({
    title: 'Run Logs Pagination Fixture',
    description: 'fixture',
    repoPath: tmpDir,
    workflowMode: 'direct',
    assignedAgents: ['deepseek'],
    leadAgent: 'deepseek'
  });
  const run = db.createRun({ taskId: task.id, agentId: 'deepseek', trigger: 'manual', prompt: 'logs' });

  for (let i = 1; i <= 250; i++) {
    const stream = i % 50 === 0 ? 'stderr' : i % 10 === 0 ? 'tool' : 'stdout';
    const text = i === 120 ? 'mcp__gcdwork-bus__send_message 100% ok' : `log-line-${i}`;
    db.appendRunLog({ runId: run.id, taskId: task.id, agentId: 'deepseek', stream, text });
  }

  // 1. Task detail lazy-loads runs without eagerly dumping logs
  const detail = (await app.inject(`/api/tasks/${task.id}`)).json();
  assert.equal(detail.runs.length, 1);
  assert.deepEqual(detail.logs, []);

  // 2. Latest page returns newest 200 logs in chronological ASC order with olderLogs=true
  const page1 = (await app.inject(`/api/runs/${run.id}/logs`)).json();
  assert.equal(page1.totalCount, 250);
  assert.equal(page1.snapshotSequence, page1.logs.at(-1).sequence);
  assert.equal(page1.matchingCount, 250);
  assert.equal(page1.logs.length, 200);
  assert.equal(page1.olderLogs, true);
  assert.equal(page1.logs[0].text, 'log-line-51');
  assert.equal(page1.logs.at(-1).text, 'log-line-250');

  // 3. Cursor pagination fetches the remaining 50 older logs cleanly
  const page2 = (await app.inject(`/api/runs/${run.id}/logs?before=${page1.logs[0].id}`)).json();
  assert.equal(page2.logs.length, 50);
  assert.equal(page2.olderLogs, false);
  assert.equal(page2.logs[0].text, 'log-line-1');
  assert.equal(page2.logs.at(-1).text, 'log-line-50');

  // 4. Stream filter returns only stderr logs (5 rows: 50, 100, 150, 200, 250)
  const stderrOnly = (await app.inject(`/api/runs/${run.id}/logs?stream=stderr`)).json();
  assert.equal(stderrOnly.totalCount, 250);
  assert.equal(stderrOnly.matchingCount, 5);
  assert.equal(stderrOnly.logs.length, 5);
  assert.equal(stderrOnly.olderLogs, false);

  // 5. Keyword search escapes SQL LIKE wildcards (_ and %) literally
  const searched = (await app.inject(`/api/runs/${run.id}/logs?stream=tool&search=${encodeURIComponent('__gcdwork-bus__')}`)).json();
  assert.equal(searched.matchingCount, 1);
  assert.equal(searched.logs[0].text, 'mcp__gcdwork-bus__send_message 100% ok');

  const literalPercent = (await app.inject(`/api/runs/${run.id}/logs?search=${encodeURIComponent('100%')}`)).json();
  assert.equal(literalPercent.matchingCount, 1);
  assert.equal(literalPercent.logs[0].text, 'mcp__gcdwork-bus__send_message 100% ok');
});

test('Per-agent worktrees isolate branches, support per-agent verify/merge/discard, and run ephemeral AI judge compare', async (t) => {
  const tmpDir = createTempDir('gcdwork-peragent-');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir);
  const gitCmd = (...args: string[]) =>
    execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  gitCmd('init', '-b', 'main');
  gitCmd('config', 'user.name', 'gcdwork Test');
  gitCmd('config', 'user.email', 'test@gcdwork.local');
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const version = 1;\n', 'utf8');
  gitCmd('add', 'app.js');
  gitCmd('commit', '-m', 'init');

  const { app, db, runners, orchestrator } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), port: 0 });
  const recordedRuns: Array<{ agentId: string; workingDir: string; previousSessionId: string | null; prompt: string }> = [];
  runners.execute = async (input) => {
    recordedRuns.push({
      agentId: input.agentConfig.id,
      workingDir: input.workingDir,
      previousSessionId: input.previousSessionId,
      prompt: input.prompt
    });
    // Simulate codex & deepseek writing different solutions in their own isolated worktrees
    if (input.agentConfig.id === 'codex') {
      fs.writeFileSync(path.join(input.workingDir, 'app.js'), 'export const version = 2;\nexport const winner = "codex";\n', 'utf8');
    } else if (input.agentConfig.id === 'deepseek') {
      fs.writeFileSync(path.join(input.workingDir, 'app.js'), 'export const version = 2;\nexport const winner = "deepseek";\n', 'utf8');
    }
    input.onSessionId(`sess-${input.agentConfig.id}-1`);
    return {
      exitCode: 0,
      summary: `${input.agentConfig.id} done`,
      sessionId: `sess-${input.agentConfig.id}-1`,
      modelUsed: null,
      usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, reasoningTokens: 0, totalTokens: 15 },
      durationMs: 5,
      timedOut: false,
      cancelled: false
    };
  };

  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Create per_agent task -> fans out to both codex & deepseek in separate branches
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/tasks',
    payload: {
      title: 'Racing Demo',
      description: 'Implement winner export in app.js',
      repoPath: repoDir,
      workflowMode: 'parallel_split',
      isolationMode: 'per_agent',
      assignedAgents: ['codex', 'deepseek'],
      leadAgent: 'codex',
      autoStart: true
    }
  });
  assert.equal(createRes.statusCode, 200);
  const taskId = createRes.json().task.id as string;
  for (let i = 0; i < 60 && (recordedRuns.length < 2 || orchestrator.getActiveRunCount() > 0); i++) {
    await delay(25);
  }
  assert.equal(recordedRuns.length, 2);

  const afterFanout = db.getTask(taskId)!;
  assert.equal(afterFanout.isolationMode, 'per_agent');
  assert.equal(afterFanout.agentWorkspaces.codex?.branchName, `gcdwork/${taskId}/codex`);
  assert.equal(afterFanout.agentWorkspaces.deepseek?.branchName, `gcdwork/${taskId}/deepseek`);
  assert.notEqual(afterFanout.agentWorkspaces.codex?.worktreePath, afterFanout.agentWorkspaces.deepseek?.worktreePath);

  // 1b. Agent -> Agent message in per_agent mode must NOT trigger mutual auto-wakeup ping-pong
  const politeMsg = db.createMessage({
    taskId,
    fromAgent: 'deepseek',
    toAgent: 'codex',
    content: 'deepseek done, FYI'
  });
  const wakeupRes = orchestrator.handleBusMessage(taskId, politeMsg.id);
  assert.deepEqual(wakeupRes.wokenAgents, []);
  assert.match(wakeupRes.skippedReason ?? '', /独立工作树模式/);
  assert.equal(recordedRuns.length, 2);

  // 2. Per-agent Diff sees each agent's isolated changes cleanly
  const codexDiff = (await app.inject(`/api/tasks/${taskId}/diff?agentId=codex`)).json();
  const dshDiff = (await app.inject(`/api/tasks/${taskId}/diff?agentId=deepseek`)).json();
  assert.match(codexDiff.diffText, /winner = "codex"/);
  assert.match(dshDiff.diffText, /winner = "deepseek"/);

  // 3. Per-agent Verify runs inside codex's worktree and stores result on agentWorkspaces.codex
  const verifyRes = await app.inject({
    method: 'POST',
    url: `/api/tasks/${taskId}/verify`,
    payload: { agentId: 'codex', command: 'node -e "console.log(process.cwd())"' }
  });
  assert.equal(verifyRes.statusCode, 200);
  assert.equal(verifyRes.json().ok, true);
  assert.equal(db.getTask(taskId)?.agentWorkspaces.codex?.lastVerification?.status, 'passed');

  // 4. AI Judge Compare picks non-competitor antigravity by default, uses fresh ephemeral session in repoDir
  const compareRes = await app.inject({
    method: 'POST',
    url: `/api/tasks/${taskId}/compare`,
    payload: {}
  });
  assert.equal(compareRes.statusCode, 200);
  assert.equal(compareRes.json().judgeAgent, 'antigravity');
  assert.deepEqual(compareRes.json().candidates, ['codex', 'deepseek']);
  for (let i = 0; i < 60 && (recordedRuns.length < 3 || orchestrator.getActiveRunCount() > 0); i++) {
    await delay(25);
  }
  const judgeExec = recordedRuns[2];
  assert.equal(judgeExec.agentId, 'antigravity');
  assert.equal(judgeExec.previousSessionId, null);
  assert.equal(path.resolve(judgeExec.workingDir), path.resolve(repoDir));
  assert.match(judgeExec.prompt, /winner = "codex"/);
  assert.match(judgeExec.prompt, /winner = "deepseek"/);
  assert.match(judgeExec.prompt, /passed/);
  // Ephemeral judge run does NOT persist a sessionId onto DB
  assert.equal(db.getLatestSessionId(taskId, 'antigravity', repoDir), null);

  // 5. Merge codex only -> codex merged into main, deepseek remains active
  const mergeRes = await app.inject({
    method: 'POST',
    url: `/api/tasks/${taskId}/merge`,
    payload: { agentId: 'codex' }
  });
  assert.equal(mergeRes.statusCode, 200);
  const afterMerge = db.getTask(taskId)!;
  assert.equal(afterMerge.agentWorkspaces.codex?.status, 'merged');
  assert.equal(afterMerge.agentWorkspaces.deepseek?.status, 'active');
  assert.notEqual(afterMerge.status, 'done');
  assert.match(fs.readFileSync(path.join(repoDir, 'app.js'), 'utf8'), /winner = "codex"/);

  // 6. Discard remaining branches -> deepseek discarded and task transitions to done
  const discardRes = await app.inject({
    method: 'POST',
    url: `/api/tasks/${taskId}/discard`,
    payload: { discardOthersExcept: 'codex' }
  });
  assert.equal(discardRes.statusCode, 200);
  const finalTask = db.getTask(taskId)!;
  assert.equal(finalTask.agentWorkspaces.deepseek?.status, 'discarded');
  assert.equal(finalTask.status, 'done');
});

test('Claude Code adapter args, MCP config, stream-json classification, and generic CLI template expansion', () => {
  const mcpCfg = buildClaudeMcpConfig({
    mcpStdioPath: 'C:/gcdwork/scripts/gcdwork-mcp-stdio.mjs',
    mcpUrl: 'http://127.0.0.1:4388/mcp',
    busToken: 'tok-claude-1'
  }) as { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> };
  assert.equal(mcpCfg.mcpServers['gcdwork-bus'].env.GCDWORK_BUS_TOKEN, 'tok-claude-1');
  assert.equal(mcpCfg.mcpServers['gcdwork-bus'].args[1], 'http://127.0.0.1:4388/mcp');

  const claudeArgs = buildClaudeExecArgs({
    mcpConfigPath: 'C:/tmp/mcp.json',
    model: 'claude-sonnet-4-5',
    extraArgs: ['--max-turns', '5'],
    previousSessionId: 'sess-claude-9'
  });
  assert.deepEqual(claudeArgs, [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--dangerously-skip-permissions',
    '--mcp-config',
    'C:/tmp/mcp.json',
    '--model',
    'claude-sonnet-4-5',
    '--resume',
    'sess-claude-9',
    '--max-turns',
    '5'
  ]);

  const assistantEvent = {
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'src/app.ts' } }] }
  };
  const classifiedTool = classifyAgentJsonEvent(assistantEvent, JSON.stringify(assistantEvent), '');
  assert.equal(classifiedTool.stream, 'tool');
  assert.match(classifiedTool.text, /\[tool_use\] Read/);

  const resultEvent = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'All tests passed.',
    usage: {
      input_tokens: 1200,
      cache_creation_input_tokens: 300,
      cache_read_input_tokens: 5000,
      output_tokens: 400
    }
  };
  const classifiedResult = classifyAgentJsonEvent(resultEvent, JSON.stringify(resultEvent), '');
  assert.equal(classifiedResult.resultStatus, 'ok');
  assert.equal(classifiedResult.assistantText, 'All tests passed.');
  const usage = extractUsageFromEvent(resultEvent);
  assert.deepEqual(usage, {
    inputTokens: 1500,
    cachedTokens: 5000,
    outputTokens: 400,
    reasoningTokens: 0,
    totalTokens: 6900
  });

  const cliBuilt = buildGenericCliArgs({
    argsTemplate: ['run', '--dir', '{{workdir}}', '--model', '{{model}}'],
    extraArgs: ['--quiet'],
    prompt: 'Fix bug',
    workingDir: 'D:/repo',
    model: 'qwen-32b',
    taskId: 'task-1',
    agentId: 'my-cli',
    mcpUrl: 'http://127.0.0.1:4388/mcp',
    inputMode: 'stdin'
  });
  assert.deepEqual(cliBuilt.args, ['run', '--dir', 'D:/repo', '--model', 'qwen-32b', '--quiet']);
  assert.equal(cliBuilt.feedStdin, true);
});

test('Dynamic custom agent CRUD validates IDs, blocks plaintext API keys, and protects built-in agents', async (t) => {
  const tmpDir = createTempDir('gcdwork-custom-agent-crud-');
  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), port: 0 });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Built-in claude exists by default (disabled)
  const initialSettings = (await app.inject('/api/settings')).json();
  assert.equal(initialSettings.agents.claude.adapterKind, 'claude_code');
  assert.equal(initialSettings.agents.claude.enabled, false);
  assert.equal(initialSettings.agents.claude.builtin, true);

  // Reject reserved participant IDs
  const reserved = await app.inject({
    method: 'POST',
    url: '/api/agents',
    payload: { id: 'human', name: 'Bad', adapterKind: 'generic_cli', binaryPath: 'node' }
  });
  assert.equal(reserved.statusCode, 400);

  // Reject plaintext secret passed as apiKeyEnvVar
  const rawSecret = await app.inject({
    method: 'POST',
    url: '/api/agents',
    payload: {
      id: 'local-llm',
      name: 'Local LLM',
      adapterKind: 'openai_compatible',
      apiBaseUrl: 'http://127.0.0.1:11434/v1',
      apiKeyEnvVar: 'sk-1234567890abcdef'
    }
  });
  assert.equal(rawSecret.statusCode, 400);

  // Reject deleting built-in agent
  const delBuiltin = await app.inject({ method: 'DELETE', url: '/api/agents/claude' });
  assert.equal(delBuiltin.statusCode, 400);

  // Create valid custom agent
  const created = await app.inject({
    method: 'POST',
    url: '/api/agents',
    payload: {
      id: 'ollama-qwen',
      name: 'Ollama Qwen',
      role: '本地评审',
      adapterKind: 'openai_compatible',
      billingMode: 'api',
      apiBaseUrl: 'http://127.0.0.1:11434/v1',
      apiKeyEnvVar: 'OLLAMA_API_KEY',
      model: 'qwen2.5-coder'
    }
  });
  assert.equal(created.statusCode, 200);
  assert.equal(created.json().agent.id, 'ollama-qwen');
  assert.equal(created.json().agent.builtin, false);

  // Patch model on custom agent works
  const patchModel = await app.inject({
    method: 'PATCH',
    url: '/api/agents/ollama-qwen/model',
    payload: { model: 'qwen2.5-coder:32b' }
  });
  assert.equal(patchModel.statusCode, 200);
  assert.equal(db.getSettings().agents['ollama-qwen'].model, 'qwen2.5-coder:32b');

  // Delete custom agent succeeds
  const deleted = await app.inject({ method: 'DELETE', url: '/api/agents/ollama-qwen' });
  assert.equal(deleted.statusCode, 200);
  assert.equal(db.getSettings().agents['ollama-qwen'], undefined);
});

test('OpenAI-Compatible custom agent executes end-to-end with env-var key isolation, billing, and MCP access', async (t) => {
  const tmpDir = createTempDir('gcdwork-openai-compat-');
  const seenAuthHeaders: string[] = [];
  const mockApi = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      seenAuthHeaders.push(String(req.headers.authorization ?? ''));
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-test',
            model: 'mock-coder-1',
            choices: [{ message: { role: 'assistant', content: 'Review complete from custom OpenAI-compatible agent.' } }],
            usage: {
              prompt_tokens: 1000,
              completion_tokens: 200,
              total_tokens: 1200,
              prompt_tokens_details: { cached_tokens: 400 }
            }
          })
        );
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => mockApi.listen(0, '127.0.0.1', resolve));
  const addr = mockApi.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  const envVarName = 'GCDWORK_TEST_OPENAI_COMPAT_KEY';
  delete process.env[envVarName];
  const { app, db, orchestrator } = await createServer({
    dbPath: path.join(tmpDir, 'test.sqlite'),
    port: 0,
    busToken: 'op-secret'
  });

  t.after(async () => {
    delete process.env[envVarName];
    await app.close();
    db.close();
    mockApi.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const reg = await app.inject({
    method: 'POST',
    url: '/api/agents',
    payload: {
      id: 'local-reviewer',
      name: 'Local Reviewer',
      role: '轻量代码审查',
      adapterKind: 'openai_compatible',
      billingMode: 'api',
      apiBaseUrl: baseUrl,
      apiKeyEnvVar: envVarName,
      model: 'mock-coder-1'
    }
  });
  assert.equal(reg.statusCode, 200);

  // Health reports unavailable while env var is missing
  const healthBefore = (await app.inject('/api/health')).json();
  const customHealthBefore = healthBefore.agents.find((a: { id: string }) => a.id === 'local-reviewer');
  assert.equal(customHealthBefore.available, false);
  assert.match(customHealthBefore.hint, new RegExp(envVarName));

  // Set env var -> health becomes available
  process.env[envVarName] = 'test-ephemeral-token';
  const healthAfter = (await app.inject('/api/health')).json();
  const customHealthAfter = healthAfter.agents.find((a: { id: string }) => a.id === 'local-reviewer');
  assert.equal(customHealthAfter.available, true);

  // Create & run task assigned to custom agent
  const taskRes = await app.inject({
    method: 'POST',
    url: '/api/tasks',
    payload: {
      title: 'Custom Agent Review',
      description: 'Check code style',
      repoPath: tmpDir,
      workflowMode: 'direct',
      assignedAgents: ['local-reviewer'],
      leadAgent: 'local-reviewer',
      autoStart: true
    }
  });
  assert.equal(taskRes.statusCode, 200);
  const taskId = taskRes.json().task.id as string;

  for (let i = 0; i < 60 && orchestrator.getActiveRunCount() > 0; i++) {
    await delay(25);
  }

  assert.deepEqual(seenAuthHeaders, ['Bearer test-ephemeral-token']);
  const runs = db.listRuns(taskId);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'completed');
  assert.equal(runs[0].agentId, 'local-reviewer');
  assert.equal(runs[0].inputTokens, 600);
  assert.equal(runs[0].cachedTokens, 400);
  assert.equal(runs[0].outputTokens, 200);
  assert.equal(runs[0].totalTokens, 1200);

  // Billing summary includes the custom agent cleanly
  const billing = (await app.inject('/api/billing/summary?range=all')).json();
  const customRow = billing.byAgent.find((a: { agentId: string }) => a.agentId === 'local-reviewer');
  assert.ok(customRow);
  assert.equal(customRow.totalTokens, 1200);

  // MCP tool post_artifact accepts the registered custom agent ID
  const mcpRes = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      authorization: 'Bearer op-secret',
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json'
    },
    payload: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'post_artifact',
        arguments: {
          task_id: taskId,
          author: 'local-reviewer',
          title: 'Custom Review Note',
          kind: 'review',
          content: 'Looks good!'
        }
      }
    }
  });
  assert.equal(mcpRes.statusCode, 200);
  assert.equal(db.listArtifacts(taskId).length, 1);
  assert.equal(db.listArtifacts(taskId)[0].author, 'local-reviewer');
});

test('Project systemPrompt & Worktree config persist via API and systemPrompt injects only on first turn', async (t) => {
  const tmpDir = createTempDir('gcdwork-proj-sysprompt-');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), port: 0 });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const createRes = await app.inject({
    method: 'POST',
    url: '/api/projects',
    payload: {
      name: 'My Repo',
      repoPath: repoDir,
      verifyCommand: 'npm.cmd test',
      systemPrompt: '严禁使用 any；所有接口必须补单测。',
      worktreeInclude: '.env\n.env.local',
      sharedDirs: 'node_modules',
      worktreeSetupCmd: 'echo ready'
    }
  });
  assert.equal(createRes.statusCode, 200);
  const created = createRes.json();
  assert.equal(created.systemPrompt, '严禁使用 any；所有接口必须补单测。');
  assert.equal(created.worktreeInclude, '.env\n.env.local');
  assert.equal(created.sharedDirs, 'node_modules');
  assert.equal(created.worktreeSetupCmd, 'echo ready');

  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${created.id}`,
    payload: { systemPrompt: '遵循 TypeScript 严格模式并保持轻量。' }
  });
  assert.equal(patchRes.statusCode, 200);
  assert.equal(patchRes.json().systemPrompt, '遵循 TypeScript 严格模式并保持轻量。');
  assert.equal(patchRes.json().sharedDirs, 'node_modules');

  const task = db.createTask({
    projectId: created.id,
    title: 'Prompt Check',
    description: 'Implement feature X',
    repoPath: repoDir,
    workflowMode: 'direct',
    assignedAgents: ['codex'],
    leadAgent: 'codex'
  });

  const firstTurn = buildAgentPrompt({
    task,
    agentId: 'codex',
    instruction: 'Start implementing',
    recentMessages: [],
    artifacts: [],
    mcpUrl: 'http://127.0.0.1:4388/mcp',
    busCliPath: 'bus.mjs',
    verifyCommand: created.verifyCommand,
    systemPrompt: patchRes.json().systemPrompt,
    resumedSession: false
  });
  assert.match(firstTurn, /## 项目级规范约束（必须遵守）/);
  assert.match(firstTurn, /遵循 TypeScript 严格模式并保持轻量/);

  const resumedTurn = buildAgentPrompt({
    task,
    agentId: 'codex',
    instruction: 'Follow-up tweak',
    recentMessages: [],
    artifacts: [],
    mcpUrl: 'http://127.0.0.1:4388/mcp',
    busCliPath: 'bus.mjs',
    verifyCommand: created.verifyCommand,
    systemPrompt: patchRes.json().systemPrompt,
    resumedSession: true
  });
  assert.doesNotMatch(resumedTurn, /## 项目级规范约束/);
  assert.doesNotMatch(resumedTurn, /遵循 TypeScript 严格模式并保持轻量/);
});

test('Task templates seed 4 builtins, protect builtins from deletion, and support custom CRUD & project scoping', async (t) => {
  const tmpDir = createTempDir('gcdwork-templates-');
  const repoA = path.join(tmpDir, 'repo-a');
  const repoB = path.join(tmpDir, 'repo-b');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), port: 0 });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const projA = db.createProject({ name: 'Repo A', repoPath: repoA });
  const projB = db.createProject({ name: 'Repo B', repoPath: repoB });

  // 4 built-in templates seeded automatically
  const listRes = await app.inject('/api/templates');
  assert.equal(listRes.statusCode, 200);
  const builtins = listRes.json() as Array<{ id: string; isBuiltin: boolean; name: string }>;
  assert.equal(builtins.filter((x) => x.isBuiltin).length, 4);
  assert.ok(builtins.some((x) => x.id === 'tpl-builtin-bugfix'));
  assert.ok(builtins.some((x) => x.id === 'tpl-builtin-race-judge'));
  assert.ok(builtins.some((x) => x.id === 'tpl-builtin-pcr'));
  assert.ok(builtins.some((x) => x.id === 'tpl-builtin-audit'));

  // Built-in templates cannot be deleted
  const delBuiltin = await app.inject({ method: 'DELETE', url: '/api/templates/tpl-builtin-bugfix' });
  assert.equal(delBuiltin.statusCode, 400);

  // Reject unknown agent IDs
  const badAgent = await app.inject({
    method: 'POST',
    url: '/api/templates',
    payload: {
      name: 'Invalid Agent Template',
      workflowMode: 'direct',
      assignedAgents: ['nonexistent-agent'],
      leadAgent: 'nonexistent-agent',
      promptTemplate: 'Do something'
    }
  });
  assert.equal(badAgent.statusCode, 400);

  // Create a project-scoped custom template for projA
  const createdRes = await app.inject({
    method: 'POST',
    url: '/api/templates',
    payload: {
      name: 'API 接口规范模板',
      description: '仅适用于 Repo A',
      projectId: projA.id,
      workflowMode: 'plan_code_review',
      isolationMode: 'shared',
      assignedAgents: ['antigravity', 'codex'],
      leadAgent: 'antigravity',
      maxHops: 8,
      promptTemplate: '请按 OpenAPI 规范新增接口并补充测试。'
    }
  });
  assert.equal(createdRes.statusCode, 200);
  const tpl = createdRes.json();
  assert.equal(tpl.isBuiltin, false);
  assert.equal(tpl.projectId, projA.id);

  // Project A sees globals + its own; Project B sees only globals
  const forA = (await app.inject(`/api/templates?projectId=${projA.id}`)).json() as Array<{ id: string }>;
  const forB = (await app.inject(`/api/templates?projectId=${projB.id}`)).json() as Array<{ id: string }>;
  assert.ok(forA.some((x) => x.id === tpl.id));
  assert.ok(!forB.some((x) => x.id === tpl.id));

  // Update custom template
  const updatedRes = await app.inject({
    method: 'PATCH',
    url: `/api/templates/${tpl.id}`,
    payload: { name: 'API 接口规范模板 v2', maxHops: 10 }
  });
  assert.equal(updatedRes.statusCode, 200);
  assert.equal(updatedRes.json().name, 'API 接口规范模板 v2');
  assert.equal(updatedRes.json().maxHops, 10);

  // Delete custom template succeeds
  const delCustom = await app.inject({ method: 'DELETE', url: `/api/templates/${tpl.id}` });
  assert.equal(delCustom.statusCode, 200);
  assert.equal(db.getTemplate(tpl.id), null);
});

test('Worktree bootstrap copies .worktreeinclude, blocks traversal, mounts Junction sharedDirs, runs setup hook, and never deletes host node_modules', async (t) => {
  const tmpDir = createTempDir('gcdwork-wt-bootstrap-');
  const repoDir = path.join(tmpDir, 'repo');
  const outsideFile = path.join(tmpDir, 'outside-secret.txt');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(outsideFile, 'TOP_SECRET_OUTSIDE', 'utf8');

  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Init Git repo with tracked files & .gitignore
  const runGit = (args: string[], cwd = repoDir) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  runGit(['init', '-b', 'main']);
  runGit(['config', 'user.email', 'test@gcdwork.local']);
  runGit(['config', 'user.name', 'gcdwork Test']);
  fs.writeFileSync(
    path.join(repoDir, '.gitignore'),
    '.env\n.env.local\nnode_modules/\nsetup-marker.txt\n',
    'utf8'
  );
  fs.writeFileSync(path.join(repoDir, '.worktreeinclude'), '# repo defaults\n.env\n../outside-secret.txt\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const value = 1;\n', 'utf8');
  runGit(['add', '-A']);
  runGit(['commit', '-m', 'initial commit']);

  // Create gitignored files, shared node_modules sentinel, and a non-ignored untracked file
  fs.writeFileSync(path.join(repoDir, '.env'), 'PORT=4388\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, '.env.local'), 'DEBUG=true\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'untracked-not-ignored.txt'), 'SHOULD_NOT_COPY', 'utf8');
  const hostPkgFile = path.join(repoDir, 'node_modules', 'demo-pkg', 'index.js');
  fs.mkdirSync(path.dirname(hostPkgFile), { recursive: true });
  fs.writeFileSync(hostPkgFile, 'module.exports = "HOST_NODE_MODULES_INTACT";\n', 'utf8');

  const setupCmd =
    process.platform === 'win32'
      ? 'Set-Content -Path setup-marker.txt -Value "$env:GCDWORK_BRANCH|$env:GCDWORK_ROOT_PATH|$env:GCDWORK_WORKTREE_PATH"'
      : 'printf "%s|%s|%s" "$GCDWORK_BRANCH" "$GCDWORK_ROOT_PATH" "$GCDWORK_WORKTREE_PATH" > setup-marker.txt';

  const git = new GitWorktreeManager();
  const wt = await git.ensureWorktree(repoDir, 'task-m2-boot', undefined, {
    worktreeInclude: '.env.local, untracked-not-ignored.txt, /etc/passwd',
    sharedDirs: 'node_modules, ../escape-dir',
    worktreeSetupCmd: setupCmd
  });

  assert.equal(wt.isGitRepo, true);
  assert.ok(wt.branchName === 'gcdwork/task-m2-boot');
  assert.ok(wt.bootstrap);

  // 1. .worktrees/ auto-excluded in .git/info/exclude
  const excludeContent = fs.readFileSync(path.join(repoDir, '.git', 'info', 'exclude'), 'utf8');
  assert.match(excludeContent, /^\.worktrees\/$/m);

  // 2. Ignored files copied safely; traversal & non-ignored files blocked with warnings
  assert.equal(fs.readFileSync(path.join(wt.worktreePath, '.env'), 'utf8'), 'PORT=4388\n');
  assert.equal(fs.readFileSync(path.join(wt.worktreePath, '.env.local'), 'utf8'), 'DEBUG=true\n');
  assert.equal(fs.existsSync(path.join(wt.worktreePath, 'untracked-not-ignored.txt')), false);
  assert.equal(fs.existsSync(path.join(wt.worktreePath, 'outside-secret.txt')), false);
  assert.ok(wt.bootstrap.copiedFiles.includes('.env'));
  assert.ok(wt.bootstrap.copiedFiles.includes('.env.local'));
  assert.ok(wt.bootstrap.warnings.some((w) => w.includes('outside-secret.txt')));
  assert.ok(wt.bootstrap.warnings.some((w) => w.includes('untracked-not-ignored.txt')));
  assert.ok(wt.bootstrap.warnings.some((w) => w.includes('escape-dir')));

  // 3. Shared node_modules mounted via Junction/symlink and readable from worktree
  const linkedNodeModules = path.join(wt.worktreePath, 'node_modules');
  assert.equal(fs.lstatSync(linkedNodeModules).isSymbolicLink(), true);
  assert.equal(
    fs.readFileSync(path.join(linkedNodeModules, 'demo-pkg', 'index.js'), 'utf8'),
    'module.exports = "HOST_NODE_MODULES_INTACT";\n'
  );
  assert.deepEqual(wt.bootstrap.linkedDirs, ['node_modules']);

  // 4. Setup hook executed with exact env vars
  assert.equal(wt.bootstrap.setupExecuted, true);
  const marker = fs.readFileSync(path.join(wt.worktreePath, 'setup-marker.txt'), 'utf8').trim();
  assert.equal(marker, `${wt.branchName}|${path.resolve(repoDir)}|${wt.worktreePath}`);

  // 5. Git working tree remains 100% clean (zero Git Diff pollution)
  const wtStatus = runGit(['status', '--short'], wt.worktreePath).trim();
  assert.equal(wtStatus, '');

  // 6. CRITICAL SAFETY: Discarding worktree MUST detach junction first and NEVER touch host node_modules
  await git.discardWorktree(repoDir, wt.worktreePath, wt.branchName);
  assert.equal(fs.existsSync(wt.worktreePath), false);
  assert.equal(fs.existsSync(hostPkgFile), true);
  assert.equal(fs.readFileSync(hostPkgFile, 'utf8'), 'module.exports = "HOST_NODE_MODULES_INTACT";\n');

  // 7. CRITICAL SAFETY on commitAndMerge(..., cleanup: true) as well
  const wt2 = await git.ensureWorktree(repoDir, 'task-m2-merge', undefined, {
    sharedDirs: 'node_modules'
  });
  assert.equal(fs.lstatSync(path.join(wt2.worktreePath, 'node_modules')).isSymbolicLink(), true);
  fs.writeFileSync(path.join(wt2.worktreePath, 'index.ts'), 'export const value = 2;\n', 'utf8');
  const merged = await git.commitAndMerge(repoDir, wt2.worktreePath, wt2.branchName!, wt2.baseBranch!, 'update value', true);
  assert.equal(merged.merged, true);
  assert.equal(merged.cleanupComplete, true);
  assert.equal(fs.existsSync(wt2.worktreePath), false);
  assert.equal(fs.readFileSync(path.join(repoDir, 'index.ts'), 'utf8').trim(), 'export const value = 2;');
  assert.equal(fs.existsSync(hostPkgFile), true);
  assert.equal(fs.readFileSync(hostPkgFile, 'utf8'), 'module.exports = "HOST_NODE_MODULES_INTACT";\n');
});

test('Diff review comment tray formats grouped Markdown with Unicode paths, sorted lines, and context snippets', async () => {
  const diffViewerUrl = new URL('../../../web/src/components/DiffViewer.tsx', import.meta.url).href;
  const diffReviewUrl = new URL('../../../web/src/diffReview.ts', import.meta.url).href;
  const { parseUnifiedDiff } = await import(diffViewerUrl);
  const {
    extractLineSnippet,
    formatDiffReviewBundle,
    getDiffCommentsStorageKey
  } = await import(diffReviewUrl);

  const sampleDiff = [
    'diff --git "a/src/\\344\\270\\255\\346\\226\\207/\\345\\244\\204\\347\\220\\206.ts" "b/src/\\344\\270\\255\\346\\226\\207/\\345\\244\\204\\347\\220\\206.ts"',
    'index 1111111..2222222 100644',
    '--- "a/src/\\344\\270\\255\\346\\226\\207/\\345\\244\\204\\347\\220\\206.ts"',
    '+++ "b/src/\\344\\270\\255\\346\\226\\207/\\345\\244\\204\\347\\220\\206.ts"',
    '@@ -10,3 +10,4 @@',
    ' const base = 1;',
    '-return base;',
    '+const safe = base + 1;',
    '+return safe;',
    'diff --git a/src/app.ts b/src/app.ts',
    'index 3333333..4444444 100644',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1,2 +1,3 @@',
    ' export function run() {',
    '+  console.log("debug");',
    ' }'
  ].join('\n');

  const files = parseUnifiedDiff(sampleDiff);
  assert.equal(files.length, 2);
  assert.equal(files[0].path, 'src/中文/处理.ts');

  const snippetNew12 = extractLineSnippet(files[0].lines, 4);
  assert.match(snippetNew12, /\+const safe = base \+ 1;/);
  assert.match(snippetNew12, /\+return safe;/);

  const bundle = formatDiffReviewBundle({
    branchName: 'gcdwork/task-99/codex',
    comments: [
      {
        id: 'c1',
        filePath: files[0].path,
        side: 'new',
        lineNumber: 12,
        codeSnippet: snippetNew12,
        comment: '这里补充溢出校验'
      },
      {
        id: 'c2',
        filePath: files[0].path,
        side: 'old',
        lineNumber: 11,
        codeSnippet: '-return base;',
        comment: '确认旧逻辑无需兼容返回 0\n并补充单测'
      },
      {
        id: 'c3',
        filePath: 'src/app.ts',
        side: 'new',
        lineNumber: 2,
        codeSnippet: '+  console.log("debug");',
        comment: '移除调试日志'
      }
    ]
  });

  assert.equal(bundle.commentCount, 3);
  assert.equal(bundle.fileCount, 2);
  assert.deepEqual(bundle.filePaths, ['src/中文/处理.ts', 'src/app.ts']);
  assert.match(bundle.markdown, /目标分支：`gcdwork\/task-99\/codex`/);
  assert.match(bundle.markdown, /### `src\/中文\/处理\.ts`/);
  // Line 11 (old) must be sorted before line 12 (new) inside the same file
  const pos11 = bundle.markdown.indexOf('src/中文/处理.ts:L11');
  const pos12 = bundle.markdown.indexOf('src/中文/处理.ts:L12');
  assert.ok(pos11 > 0 && pos12 > pos11);
  assert.match(bundle.markdown, /> 确认旧逻辑无需兼容返回 0\n  > 并补充单测/);
  assert.match(bundle.markdown, /src\/app\.ts:L2/);

  assert.equal(getDiffCommentsStorageKey('task-1', 'codex'), 'gcdwork:diff-comments:task-1:codex');
  assert.equal(getDiffCommentsStorageKey('task-1', null), 'gcdwork:diff-comments:task-1:shared');
});

test('Bundled Diff review critique creates review artifact with filePaths and sends linked handoff message', async (t) => {
  const tmpDir = createTempDir('gcdwork-diff-review-bus-');
  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), port: 0 });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const task = db.createTask({
    title: 'Review Flow',
    description: 'Check bundled review send-back',
    repoPath: tmpDir,
    workflowMode: 'direct',
    assignedAgents: ['codex'],
    leadAgent: 'codex'
  });

  const reviewContent = '## 代码审查打回意见（共 1 条 · 涉及 1 个文件）\n\n### `src/index.ts`\n1. **`src/index.ts:L12`（新代码）**\n  > 修复空值判断';
  const artRes = await app.inject({
    method: 'POST',
    url: '/api/bus/artifact',
    payload: {
      taskId: task.id,
      author: 'human',
      title: '行内代码评审意见 (1 条 · Codex CLI)',
      kind: 'review',
      content: reviewContent,
      filePaths: ['src/index.ts']
    }
  });
  assert.equal(artRes.statusCode, 200);
  const artifact = artRes.json().artifact;
  assert.equal(artifact.kind, 'review');
  assert.deepEqual(artifact.filePaths, ['src/index.ts']);

  const msgRes = await app.inject({
    method: 'POST',
    url: `/api/tasks/${task.id}/messages`,
    payload: {
      fromAgent: 'human',
      toAgent: 'codex',
      kind: 'handoff',
      artifactId: artifact.id,
      content: reviewContent,
      triggerAgent: false
    }
  });
  assert.equal(msgRes.statusCode, 200);
  const msgs = db.listMessages(task.id);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].artifactId, artifact.id);
  assert.equal(msgs[0].toAgent, 'codex');
  assert.match(msgs[0].content, /src\/index\.ts:L12/);
});

test('Per-agent auto-pipeline runs sequential verify + ephemeral judge compare once without recursion', async (t) => {
  const tmpDir = createTempDir('gcdwork-m4-autopipeline-');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const runGit = (args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', windowsHide: true });
  runGit(['init', '-b', 'main']);
  runGit(['config', 'user.email', 'test@gcdwork.local']);
  runGit(['config', 'user.name', 'gcdwork Test']);
  fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const v = 1;\n', 'utf8');
  runGit(['add', '-A']);
  runGit(['commit', '-m', 'init']);

  let judgeCalls = 0;
  const mockApi = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { model?: string };
        if (parsed.model === 'judge-model') judgeCalls++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `chatcmpl-${Date.now()}`,
            model: parsed.model ?? 'cand-model',
            choices: [{ message: { role: 'assistant', content: `Done by ${parsed.model}` } }],
            usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }
          })
        );
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => mockApi.listen(0, '127.0.0.1', resolve));
  const addr = mockApi.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  const { app, db, orchestrator } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), port: 0 });
  t.after(async () => {
    await app.close();
    db.close();
    mockApi.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  for (const [id, model] of [
    ['cand-a', 'cand-a-model'],
    ['cand-b', 'cand-b-model'],
    ['judge-bot', 'judge-model']
  ]) {
    const r = await app.inject({
      method: 'POST',
      url: '/api/agents',
      payload: {
        id,
        name: id,
        adapterKind: 'openai_compatible',
        apiBaseUrl: baseUrl,
        model
      }
    });
    assert.equal(r.statusCode, 200);
  }

  const proj = db.createProject({
    name: 'Auto Pipeline Repo',
    repoPath: repoDir,
    verifyCommand: 'node -e "console.log(\'AUTO_VERIFY_OK\')"'
  });

  const taskRes = await app.inject({
    method: 'POST',
    url: '/api/tasks',
    payload: {
      projectId: proj.id,
      title: 'Auto Verify & Compare Race',
      description: 'Implement concurrently and auto compare',
      repoPath: repoDir,
      workflowMode: 'parallel_split',
      isolationMode: 'per_agent',
      assignedAgents: ['cand-a', 'cand-b'],
      leadAgent: 'cand-a',
      automation: { autoVerify: true, autoCompare: true, judgeAgent: 'judge-bot' },
      autoStart: true
    }
  });
  assert.equal(taskRes.statusCode, 200);
  const taskId = taskRes.json().task.id as string;

  // Wait for candidate runs + auto-verify + auto-judge to finish completely
  for (let i = 0; i < 200; i++) {
    const tNow = db.getTask(taskId)!;
    if (orchestrator.getActiveRunCount() === 0 && tNow.status === 'ready_for_merge') break;
    await delay(40);
  }
  // Extra settle delay to guarantee judge completion does NOT recurse
  await delay(150);

  const finalTask = db.getTask(taskId)!;
  assert.equal(finalTask.status, 'ready_for_merge');
  assert.ok(finalTask.automation.lastPipelineKey);
  assert.equal(finalTask.agentWorkspaces['cand-a']?.lastVerification?.status, 'passed');
  assert.equal(finalTask.agentWorkspaces['cand-b']?.lastVerification?.status, 'passed');
  assert.equal(judgeCalls, 1);

  const runs = db.listRuns(taskId);
  assert.equal(runs.filter((r) => r.agentId === 'judge-bot').length, 1);
  const reports = db.listArtifacts(taskId).filter((a) => a.kind === 'test_report');
  assert.equal(reports.length, 2);

  // A successful judge must not turn failed checks into a green merge status.
  db.updateProject(proj.id, { verifyCommand: 'node -e "process.exit(1)"' });
  for (const autoCompare of [true, false]) {
    const current = db.getTask(taskId)!;
    db.updateTask(taskId, { automation: { ...current.automation, autoCompare } });
    await orchestrator.dispatchAgent(taskId, 'cand-a', 'Check the next iteration', 'manual');
    for (let i = 0; i < 240 && orchestrator.getActiveRunCount(); i++) await delay(40);
    assert.equal(orchestrator.getActiveRunCount(), 0);
    const failed = db.getTask(taskId)!;
    assert.equal(failed.agentWorkspaces['cand-a']?.lastVerification?.status, 'failed');
    assert.equal(failed.status, 'in_progress');
    assert.equal(judgeCalls, 2);
  }

  // Skipping mandatory verification cannot reuse a previous round's status.
  db.updateProject(proj.id, { verifyCommand: null });
  db.updateTask(taskId, { lastVerification: null });
  const reportCount = db.listArtifacts(taskId).filter(a => a.kind === 'test_report').length;
  await orchestrator.dispatchAgent(taskId, 'cand-a', 'Check without a command', 'manual');
  for (let i = 0; i < 240 && orchestrator.getActiveRunCount(); i++) await delay(40);
  assert.equal(orchestrator.getActiveRunCount(), 0);
  assert.equal(db.getTask(taskId)?.status, 'in_progress');
  assert.equal(db.listArtifacts(taskId).filter(a => a.kind === 'test_report').length, reportCount);
});

test('PATCH /api/tasks/:id/automation updates config and skips automation when task is halted/waiting_approval', async (t) => {
  const tmpDir = createTempDir('gcdwork-m4-patch-');
  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), port: 0 });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const task = db.createTask({
    title: 'Automation Toggle',
    description: 'Check patch validation',
    repoPath: tmpDir,
    workflowMode: 'parallel_split',
    isolationMode: 'per_agent',
    assignedAgents: ['codex', 'deepseek'],
    leadAgent: 'codex'
  });

  const bad = await app.inject({
    method: 'PATCH',
    url: `/api/tasks/${task.id}/automation`,
    payload: { judgeAgent: 'ghost-agent' }
  });
  assert.equal(bad.statusCode, 400);

  const ok = await app.inject({
    method: 'PATCH',
    url: `/api/tasks/${task.id}/automation`,
    payload: { autoVerify: true, autoCompare: true, judgeAgent: 'antigravity' }
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().task.automation.autoVerify, true);
  assert.equal(ok.json().task.automation.autoCompare, true);
  assert.equal(ok.json().task.automation.judgeAgent, 'antigravity');
});

test('Budget guardrails emit deduplicated 80% warning, pause into budget ApprovalCard at 100%, and resume after approval', async (t) => {
  const tmpDir = createTempDir('gcdwork-m5-budget-');
  const tokenPlan = [8500, 500, 2000, 1000];
  let callIdx = 0;

  const mockApi = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const total = tokenPlan[Math.min(callIdx++, tokenPlan.length - 1)];
        const promptTok = Math.floor(total * 0.8);
        const compTok = total - promptTok;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `chatcmpl-b-${callIdx}`,
            model: 'budget-test-model',
            choices: [{ message: { role: 'assistant', content: `Step ${callIdx} done` } }],
            usage: { prompt_tokens: promptTok, completion_tokens: compTok, total_tokens: total }
          })
        );
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => mockApi.listen(0, '127.0.0.1', resolve));
  const addr = mockApi.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  const { app, db, bus, orchestrator } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), port: 0 });
  const alerts: Array<{ level: string; message: string }> = [];
  bus.on('budget:alert', (ev: { level: string; message: string }) => {
    alerts.push({ level: ev.level, message: ev.message });
  });

  t.after(async () => {
    await app.close();
    db.close();
    mockApi.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await app.inject({
    method: 'POST',
    url: '/api/agents',
    payload: {
      id: 'budget-bot',
      name: 'Budget Bot',
      adapterKind: 'openai_compatible',
      billingMode: 'api',
      apiBaseUrl: baseUrl,
      model: 'budget-test-model'
    }
  });

  // Enable budget guardrail: taskMaxTokens = 10,000, softWarnRatio = 0.8
  const curSettings = db.getSettings();
  const putRes = await app.inject({
    method: 'PUT',
    url: '/api/settings',
    payload: {
      ...curSettings,
      budget: {
        enabled: true,
        taskMaxTokens: 10_000,
        taskMaxCostCny: null,
        dailyMaxCostCny: null,
        countSubscriptionCost: false,
        softWarnRatio: 0.8,
        actionOnExceed: 'pause_approval'
      }
    }
  });
  assert.equal(putRes.statusCode, 200);

  const taskRes = await app.inject({
    method: 'POST',
    url: '/api/tasks',
    payload: {
      title: 'Budget Guardrail Test',
      description: 'Verify 80% warn + 100% pause + approval override',
      repoPath: tmpDir,
      workflowMode: 'direct',
      assignedAgents: ['budget-bot'],
      leadAgent: 'budget-bot',
      autoStart: true
    }
  });
  const taskId = taskRes.json().task.id as string;

  const waitIdle = async () => {
    for (let i = 0; i < 80 && orchestrator.getActiveRunCount() > 0; i++) await delay(25);
  };

  // Run 1: 8,500 tokens (85%) -> emits exactly 1 soft warning, does NOT pause
  await waitIdle();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].level, 'warn');
  assert.equal(db.getTask(taskId)!.status, 'in_progress');
  assert.ok(db.getTask(taskId)!.budgetOverride?.warnedKeys.includes('warn:task_tokens'));

  // Run 2: +500 tokens (9,000 = 90%) -> MUST NOT emit duplicate 80% warning
  await app.inject({
    method: 'POST',
    url: `/api/tasks/${taskId}/dispatch`,
    payload: { agentId: 'budget-bot', instruction: 'Second minor step' }
  });
  await waitIdle();
  assert.equal(alerts.length, 1);
  assert.equal(db.getTask(taskId)!.status, 'in_progress');

  // Run 3: +2,000 tokens (11,000 = 110%) -> exceeds 100%, pauses into waiting_approval with category='budget'
  await app.inject({
    method: 'POST',
    url: `/api/tasks/${taskId}/dispatch`,
    payload: { agentId: 'budget-bot', instruction: 'Third heavy step' }
  });
  await waitIdle();
  const pausedTask = db.getTask(taskId)!;
  assert.equal(pausedTask.status, 'waiting_approval');
  assert.equal(pausedTask.pendingApproval?.category, 'budget');
  assert.ok(pausedTask.pendingApproval?.options?.some((o) => o.includes('追加 50%')));
  assert.equal(alerts.length, 2);
  assert.equal(alerts[1].level, 'exceeded');

  // Direct dispatch while paused is rejected
  const blockedDispatch = await app.inject({
    method: 'POST',
    url: `/api/tasks/${taskId}/dispatch`,
    payload: { agentId: 'budget-bot', instruction: 'Should be blocked' }
  });
  assert.equal(blockedDispatch.statusCode, 409);

  // Approve with +50% quota -> raises extraTokens and resumes execution cleanly!
  const approveRes = await app.inject({
    method: 'POST',
    url: `/api/tasks/${taskId}/approval`,
    payload: { decision: 'approve', note: '追加 50% 额度并继续', resumeAgent: 'budget-bot' }
  });
  assert.equal(approveRes.statusCode, 200);
  await waitIdle();
  const resumedTask = db.getTask(taskId)!;
  assert.equal(resumedTask.status, 'in_progress');
  assert.equal(resumedTask.pendingApproval, null);
  assert.ok((resumedTask.budgetOverride?.extraTokens ?? 0) >= 5000);
  assert.equal(db.listRuns(taskId).length, 4);
  assert.equal(db.listRuns(taskId)[0].status, 'completed');
});

test('GET /api/budget/status reports daily spend ratio and bypass approval disables guardrail for that task', async (t) => {
  const tmpDir = createTempDir('gcdwork-m5-daily-');
  const { app, db, orchestrator } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), port: 0 });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const s = db.getSettings();
  s.budget = {
    enabled: true,
    taskMaxTokens: null,
    taskMaxCostCny: 1,
    dailyMaxCostCny: 10,
    countSubscriptionCost: false,
    softWarnRatio: 0.8,
    actionOnExceed: 'pause_approval'
  };
  db.saveSettings(s);

  const task = db.createTask({
    title: 'Daily Cost Check',
    description: 'Check daily budget status endpoint',
    repoPath: tmpDir,
    workflowMode: 'direct',
    assignedAgents: ['deepseek'],
    leadAgent: 'deepseek'
  });
  const run = db.createRun({
    taskId: task.id,
    agentId: 'deepseek',
    billingMode: 'api',
    trigger: 'manual',
    prompt: 'costly run'
  });
  db.updateRun(run.id, { status: 'completed', totalTokens: 50_000, costCny: 8.5, costUsd: 1.2, endedAt: new Date().toISOString() });

  const statusRes = await app.inject('/api/budget/status');
  assert.equal(statusRes.statusCode, 200);
  const snap = statusRes.json();
  assert.equal(snap.enabled, true);
  assert.equal(snap.dailyCostCny, 8.5);
  assert.equal(snap.dailyMaxCostCny, 10);
  assert.ok(Math.abs(snap.dailyRatio - 0.85) < 0.001);

  // Pre-dispatch check catches exceeded task cost (8.5 >= 1.0) and pauses task
  const dispatchBlocked = await app.inject({
    method: 'POST',
    url: `/api/tasks/${task.id}/dispatch`,
    payload: { agentId: 'deepseek', instruction: 'Another turn' }
  });
  assert.equal(dispatchBlocked.statusCode, 409);
  assert.equal(db.getTask(task.id)!.status, 'waiting_approval');
  assert.equal(db.getTask(task.id)!.pendingApproval?.category, 'budget');

  // Approving with "关闭本任务预算拦截" sets bypassBudget = true
  // Disable deepseek first so approval updates DB without trying to spawn real dsh CLI
  const cur = db.getSettings();
  cur.agents.deepseek.binaryPath = 'nonexistent-bypass-test-bin';
  db.saveSettings(cur);
  const bypassRes = await app.inject({
    method: 'POST',
    url: `/api/tasks/${task.id}/approval`,
    payload: { decision: 'approve', note: '仅放行本次，关闭本任务预算拦截', resumeAgent: 'deepseek' }
  });
  assert.equal(bypassRes.statusCode, 200);
  assert.equal(db.getTask(task.id)!.budgetOverride?.bypassBudget, true);
  for (let i = 0; i < 60 && orchestrator.getActiveRunCount() > 0; i++) await delay(20);
});

test('subtractCumulativeUsage converts Codex thread-cumulative resume totals into exact per-run deltas', (t) => {
  const tmpDir = createTempDir('gcdwork-codex-resume-delta-');
  const db = new WorkbenchDB(path.join(tmpDir, 'test.sqlite'));
  t.after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Turn 1: initial run on thread-1
  const turn1 = { inputTokens: 39_500, cachedTokens: 242_547, outputTokens: 11_799, reasoningTokens: 2_000, totalTokens: 293_846 };
  // Turn 2: resumed run reports thread-cumulative totals (414,539)
  const turn2Reported = { inputTokens: 40_422, cachedTokens: 361_632, outputTokens: 12_485, reasoningTokens: 2_799, totalTokens: 414_539 };
  const turn2Delta = subtractCumulativeUsage(turn2Reported, turn1);
  assert.equal(turn2Delta.totalTokens, 414_539 - 293_846);
  assert.equal(turn2Delta.outputTokens, 12_485 - 11_799);
  assert.equal(addUsage(turn1, turn2Delta).totalTokens, 414_539);

  // Turn 3: resumed run reports thread-cumulative totals (538,476)
  const priorAfter2 = addUsage(turn1, turn2Delta);
  const turn3Reported = { inputTokens: 41_200, cachedTokens: 484_240, outputTokens: 13_036, reasoningTokens: 3_100, totalTokens: 538_476 };
  const turn3Delta = subtractCumulativeUsage(turn3Reported, priorAfter2);
  assert.equal(turn3Delta.totalTokens, 538_476 - 414_539);
  assert.equal(addUsage(priorAfter2, turn3Delta).totalTokens, 538_476);

  // If a future CLI reports smaller per-turn delta directly, return it untouched
  const perTurnSmall = { inputTokens: 800, cachedTokens: 200, outputTokens: 120, reasoningTokens: 0, totalTokens: 1_120 };
  assert.deepEqual(subtractCumulativeUsage(perTurnSmall, priorAfter2), perTurnSmall);

  // Verify DB getSessionUsageTotals aggregates prior runs on the same session and excludes current run
  const task = db.createTask({
    title: 'Session Usage',
    description: 'Check session sum',
    repoPath: tmpDir,
    workflowMode: 'direct',
    assignedAgents: ['codex'],
    leadAgent: 'codex'
  });
  const r1 = db.createRun({ taskId: task.id, agentId: 'codex', trigger: 'manual', prompt: 't1' });
  db.updateRun(r1.id, { status: 'completed', sessionId: 'thread-abc', ...turn1 });
  const r2 = db.createRun({ taskId: task.id, agentId: 'codex', trigger: 'wakeup', prompt: 't2' });
  db.updateRun(r2.id, { status: 'running', sessionId: 'thread-abc', ...turn2Delta });
  const priorForR2 = db.getSessionUsageTotals(task.id, 'codex', 'thread-abc', r2.id);
  assert.equal(priorForR2.totalTokens, 293_846);
  const totalIncludingR2 = db.getSessionUsageTotals(task.id, 'codex', 'thread-abc');
  assert.equal(totalIncludingR2.totalTokens, 414_539);
});

test('Budget approval on completed per_agent branches resumes pending auto-pipeline directly without re-waking finished coders', async (t) => {
  const tmpDir = createTempDir('gcdwork-budget-pipeline-resume-');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const runGit = (args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', windowsHide: true });
  runGit(['init', '-b', 'main']);
  runGit(['config', 'user.email', 'test@gcdwork.local']);
  runGit(['config', 'user.name', 'gcdwork Test']);
  fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const x = 1;\n', 'utf8');
  runGit(['add', '-A']);
  runGit(['commit', '-m', 'init']);

  const callCounts: Record<string, number> = {};
  const mockApi = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { model?: string };
        const m = parsed.model ?? 'unknown';
        callCounts[m] = (callCounts[m] ?? 0) + 1;
        const isJudge = m === 'model-judge-1';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `chatcmpl-${Date.now()}-${callCounts[m]}`,
            model: m,
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: `Done by ${m}` } }],
            usage: isJudge
              ? { prompt_tokens: 1600, completion_tokens: 400, total_tokens: 2000 }
              : { prompt_tokens: 4500, completion_tokens: 1000, total_tokens: 5500 }
          })
        );
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => mockApi.listen(0, '127.0.0.1', resolve));
  const addr = mockApi.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  const { app, db, orchestrator } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), port: 0 });
  t.after(async () => {
    await app.close();
    db.close();
    mockApi.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  for (const [id, model] of [
    ['coder-1', 'model-coder-1'],
    ['coder-2', 'model-coder-2'],
    ['judge-1', 'model-judge-1']
  ]) {
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/agents',
          payload: { id, name: id, adapterKind: 'openai_compatible', apiBaseUrl: baseUrl, model }
        })
      ).statusCode,
      200
    );
  }

  // Cap at 10,000 tokens: two 5,500-token coders finish at 11,000 -> pauses BEFORE auto-pipeline!
  const cur = db.getSettings();
  cur.budget = {
    enabled: true,
    taskMaxTokens: 10_000,
    taskMaxCostCny: null,
    dailyMaxCostCny: null,
    countSubscriptionCost: false,
    softWarnRatio: 0.8,
    actionOnExceed: 'pause_approval'
  };
  db.saveSettings(cur);

  const proj = db.createProject({
    name: 'Budget Pipeline Repo',
    repoPath: repoDir,
    verifyCommand: 'node -e "console.log(\'OK\')"'
  });

  const taskRes = await app.inject({
    method: 'POST',
    url: '/api/tasks',
    payload: {
      projectId: proj.id,
      title: 'Budget Resume Direct To Pipeline',
      description: 'Both coders finish and hit budget right before auto-pipeline',
      repoPath: repoDir,
      workflowMode: 'parallel_split',
      isolationMode: 'per_agent',
      assignedAgents: ['coder-1', 'coder-2'],
      leadAgent: 'coder-1',
      automation: { autoVerify: true, autoCompare: true, judgeAgent: 'judge-1' },
      autoStart: true
    }
  });
  assert.equal(taskRes.statusCode, 200);
  const taskId = taskRes.json().task.id as string;

  for (let i = 0; i < 120; i++) {
    const tNow = db.getTask(taskId)!;
    if (orchestrator.getActiveRunCount() === 0 && tNow.status === 'waiting_approval') break;
    await delay(30);
  }

  const paused = db.getTask(taskId)!;
  assert.equal(paused.status, 'waiting_approval');
  assert.equal(paused.pendingApproval?.category, 'budget');
  assert.equal(callCounts['model-coder-1'], 1);
  assert.equal(callCounts['model-coder-2'], 1);
  assert.equal(callCounts['model-judge-1'] ?? 0, 0);

  // Approve budget (+50%): MUST trigger auto-verify + judge directly WITHOUT re-waking coder-1 or coder-2!
  const approveRes = await app.inject({
    method: 'POST',
    url: `/api/tasks/${taskId}/approval`,
    payload: { decision: 'approve', note: '追加 50% 额度并继续', resumeAgent: 'coder-1' }
  });
  assert.equal(approveRes.statusCode, 200);

  for (let i = 0; i < 200; i++) {
    const tNow = db.getTask(taskId)!;
    if (orchestrator.getActiveRunCount() === 0 && tNow.status === 'ready_for_merge') break;
    await delay(40);
  }

  const done = db.getTask(taskId)!;
  assert.equal(done.status, 'ready_for_merge');
  assert.equal(callCounts['model-coder-1'], 1);
  assert.equal(callCounts['model-coder-2'], 1);
  assert.equal(callCounts['model-judge-1'], 1);
  assert.equal(done.agentWorkspaces['coder-1']?.lastVerification?.status, 'passed');
  assert.equal(done.agentWorkspaces['coder-2']?.lastVerification?.status, 'passed');
});

test('Per-agent update_task_status defers ready_for_merge while automation is pending, then allows it when automation is off', async (t) => {
  const tmpDir = createTempDir('gcdwork-per-agent-status-guard-');
  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), port: 0, busToken: 'status-secret' });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const task = db.createTask({
    title: 'Parallel Status Guard',
    description: 'Do not prematurely flip ready_for_merge',
    repoPath: tmpDir,
    workflowMode: 'parallel_split',
    isolationMode: 'per_agent',
    assignedAgents: ['codex', 'deepseek'],
    leadAgent: 'codex',
    automation: { autoVerify: true, autoCompare: true, judgeAgent: 'antigravity' }
  });
  db.updateTask(task.id, { status: 'in_progress' });

  // With autoVerify/autoCompare enabled, single branch reporting ready_for_merge MUST be deferred
  const deferredRes = await app.inject({
    method: 'POST',
    url: '/api/bus/status',
    headers: { authorization: 'Bearer status-secret' },
    payload: { taskId: task.id, agentId: 'deepseek', status: 'ready_for_merge', note: 'deepseek branch done' }
  });
  assert.equal(deferredRes.statusCode, 200);
  assert.equal(deferredRes.json().deferred, true);
  assert.equal(db.getTask(task.id)!.status, 'in_progress');
  assert.ok(db.listMessages(task.id).some((m) => m.content.includes('[分支已就绪 · deepseek]')));

  // Disable automation with no running agents -> ready_for_merge now succeeds
  db.updateTask(task.id, { automation: { autoVerify: false, autoCompare: false, judgeAgent: null } });
  const okRes = await app.inject({
    method: 'POST',
    url: '/api/bus/status',
    headers: { authorization: 'Bearer status-secret' },
    payload: { taskId: task.id, agentId: 'deepseek', status: 'ready_for_merge', note: 'all clear' }
  });
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.json().deferred, false);
  assert.equal(db.getTask(task.id)!.status, 'ready_for_merge');
});

test('Antigravity ephemeral MCP config auto-excludes .agents/mcp_config.json and cleans up .agents/ on exit', (t) => {
  const tmpDir = createTempDir('gcdwork-agy-ephemeral-clean-');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const runGit = (args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', windowsHide: true });
  runGit(['init', '-b', 'main']);
  runGit(['config', 'user.email', 'test@gcdwork.local']);
  runGit(['config', 'user.name', 'gcdwork Test']);
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'hello\n', 'utf8');
  runGit(['add', '-A']);
  runGit(['commit', '-m', 'init']);

  // Pass repoGitDir = null (just like ephemeral judge runs)
  const cleanup = ensureAntigravityMcpConfig(repoDir, 'http://127.0.0.1:4388/mcp', null, 'D:/gcdwork/scripts/gcdwork-bus.mjs', true);
  assert.equal(fs.existsSync(path.join(repoDir, '.agents', 'mcp_config.json')), true);
  // Even while active, git status MUST remain completely clean!
  assert.equal(runGit(['status', '--short']).trim(), '');
  assert.match(fs.readFileSync(path.join(repoDir, '.git', 'info', 'exclude'), 'utf8'), /\.agents\/mcp_config\.json/);

  // After ephemeral judge run finishes, .agents/mcp_config.json and empty .agents/ are removed cleanly
  cleanup();
  assert.equal(fs.existsSync(path.join(repoDir, '.agents')), false);
  assert.equal(runGit(['status', '--short']).trim(), '');
});

test('Folder picker, directory inspection, and prepare-workspace auto-init Git cleanly for empty, new, commitless, and non-empty dirs', async (t) => {
  const tmpDir = createTempDir('gcdwork-fs-prepare-');
  const dbPath = path.join(tmpDir, 'test.sqlite');
  const emptyDir = path.join(tmpDir, 'fresh-empty');
  const brandNewDir = path.join(tmpDir, 'nested', 'from-scratch');
  const commitlessDir = path.join(tmpDir, 'commitless-git');
  const nonEmptyDir = path.join(tmpDir, 'existing-files');
  fs.mkdirSync(emptyDir, { recursive: true });
  fs.mkdirSync(commitlessDir, { recursive: true });
  fs.mkdirSync(nonEmptyDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: commitlessDir, windowsHide: true });
  fs.writeFileSync(path.join(nonEmptyDir, '.env'), 'SECRET=keep-untracked\n', 'utf8');

  const { app, db } = await createServer({
    dbPath,
    pickFolder: async () => ({ cancelled: false, path: emptyDir })
  });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Native picker route returns chosen folder
  const pickRes = await app.inject({ method: 'POST', url: '/api/fs/pick-folder', payload: {} });
  assert.equal(pickRes.statusCode, 200);
  assert.deepEqual(pickRes.json(), { cancelled: false, path: emptyDir });

  // 2. Inspect before init shows non-Git empty folder
  const beforeInspect = await app.inject({ method: 'POST', url: '/api/fs/inspect-dir', payload: { path: emptyDir } });
  assert.equal(beforeInspect.statusCode, 200);
  assert.equal(beforeInspect.json().exists, true);
  assert.equal(beforeInspect.json().isGitRepo, false);
  assert.equal(beforeInspect.json().hasCommits, false);

  // 3. Prepare workspace initializes Git + initial commit + registers project + excludes .worktrees/
  const prepEmpty = await app.inject({
    method: 'POST',
    url: '/api/fs/prepare-workspace',
    payload: { path: emptyDir, autoInitGit: true, registerProject: true }
  });
  assert.equal(prepEmpty.statusCode, 200);
  const bodyEmpty = prepEmpty.json();
  assert.equal(bodyEmpty.initializedGit, true);
  assert.equal(bodyEmpty.createdInitialCommit, true);
  assert.equal(bodyEmpty.isGitRepo, true);
  assert.equal(bodyEmpty.hasCommits, true);
  assert.equal(bodyEmpty.currentBranch, 'main');
  assert.equal(bodyEmpty.projectCreated, true);
  assert.equal(bodyEmpty.project.name, 'fresh-empty');
  assert.match(fs.readFileSync(path.join(emptyDir, '.git', 'info', 'exclude'), 'utf8'), /\.worktrees\//);

  // 4. Second call is completely idempotent (no duplicate project, no re-init)
  const prepAgain = await app.inject({
    method: 'POST',
    url: '/api/fs/prepare-workspace',
    payload: { path: emptyDir, autoInitGit: true, registerProject: true }
  });
  assert.equal(prepAgain.statusCode, 200);
  assert.equal(prepAgain.json().initializedGit, false);
  assert.equal(prepAgain.json().createdInitialCommit, false);
  assert.equal(prepAgain.json().projectCreated, false);
  assert.equal(prepAgain.json().project.id, bodyEmpty.project.id);

  // 5. Brand-new non-existent folder is created and Git-initialized automatically
  const prepNew = await app.inject({
    method: 'POST',
    url: '/api/fs/prepare-workspace',
    payload: { path: brandNewDir, autoInitGit: true, registerProject: true }
  });
  assert.equal(prepNew.statusCode, 200);
  assert.equal(prepNew.json().createdDir, true);
  assert.equal(prepNew.json().initializedGit, true);
  assert.equal(prepNew.json().hasCommits, true);

  // 6. Existing Git repo without commits gets an initial commit without re-init
  const prepCommitless = await app.inject({
    method: 'POST',
    url: '/api/fs/prepare-workspace',
    payload: { path: commitlessDir, autoInitGit: true, registerProject: false }
  });
  assert.equal(prepCommitless.statusCode, 200);
  assert.equal(prepCommitless.json().initializedGit, false);
  assert.equal(prepCommitless.json().createdInitialCommit, true);
  assert.equal(prepCommitless.json().hasCommits, true);

  // 7. Non-empty folder initializes Git safely without silently committing untracked secrets
  const prepNonEmpty = await app.inject({
    method: 'POST',
    url: '/api/fs/prepare-workspace',
    payload: { path: nonEmptyDir, autoInitGit: true, registerProject: false }
  });
  assert.equal(prepNonEmpty.statusCode, 200);
  assert.equal(prepNonEmpty.json().initializedGit, true);
  assert.equal(prepNonEmpty.json().existingFileCount, 1);
  assert.match(prepNonEmpty.json().notice, /未跟踪/);
  const trackedFiles = execFileSync('git', ['ls-files'], { cwd: nonEmptyDir, encoding: 'utf8', windowsHide: true }).trim();
  assert.equal(trackedFiles, '', 'existing untracked .env must not be silently committed');
});

test('prepare-workspace rejects filesystem roots, home directory, and regular files', async (t) => {
  const tmpDir = createTempDir('gcdwork-fs-guards-');
  const dbPath = path.join(tmpDir, 'test.sqlite');
  const filePath = path.join(tmpDir, 'not-a-dir.txt');
  fs.writeFileSync(filePath, 'hello', 'utf8');

  const { app, db } = await createServer({ dbPath });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const rootPath = path.parse(tmpDir).root;
  const rootRes = await app.inject({ method: 'POST', url: '/api/fs/prepare-workspace', payload: { path: rootPath } });
  assert.equal(rootRes.statusCode, 400);

  const homeRes = await app.inject({ method: 'POST', url: '/api/fs/prepare-workspace', payload: { path: os.homedir() } });
  assert.equal(homeRes.statusCode, 400);

  const fileRes = await app.inject({ method: 'POST', url: '/api/fs/prepare-workspace', payload: { path: filePath } });
  assert.equal(fileRes.statusCode, 400);
});

test('POST /api/tasks with autoInitGit bootstraps a brand-new folder so per_agent worktrees work immediately', async (t) => {
  const tmpDir = createTempDir('gcdwork-task-autoinit-');
  const dbPath = path.join(tmpDir, 'test.sqlite');
  const targetDir = path.join(tmpDir, 'scratch-project');

  const { app, db, git } = await createServer({ dbPath });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const createRes = await app.inject({
    method: 'POST',
    url: '/api/tasks',
    payload: {
      title: '从零创建新项目',
      description: '初始化空目录并支持多 Agent 并行工作树',
      repoPath: targetDir,
      workflowMode: 'parallel_split',
      isolationMode: 'per_agent',
      assignedAgents: ['codex', 'deepseek'],
      leadAgent: 'codex',
      autoInitGit: true,
      autoStart: false
    }
  });
  assert.equal(createRes.statusCode, 200);
  const { task } = createRes.json();
  assert.ok(task.projectId, 'autoInitGit should auto-register and link a project');
  assert.equal(fs.existsSync(path.join(targetDir, '.git')), true);

  // Verify per-agent worktree creation succeeds immediately on the freshly bootstrapped repo
  const wt = await git.ensureWorktree(targetDir, task.id, 'codex');
  assert.equal(wt.isGitRepo, true);
  assert.equal(wt.branchName, `gcdwork/${task.id}/codex`);
  assert.equal(wt.baseBranch, 'main');
  await git.discardWorktree(targetDir, wt.worktreePath, wt.branchName);
});

test('Local custom avatar API supports upload, safe serving, format/ID validation, and reset', async (t) => {
  const tmpDir = createTempDir('gcdwork-avatars-');
  const dbPath = path.join(tmpDir, 'test.sqlite');
  const { app, db } = await createServer({ dbPath });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1x1 transparent PNG
  const tinyPngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const tinyPngDataUrl = `data:image/png;base64,${tinyPngBase64}`;

  // Initially empty
  const list0 = await app.inject('/api/avatars');
  assert.equal(list0.statusCode, 200);
  assert.deepEqual(list0.json(), {});

  // Upload human avatar
  const putHuman = await app.inject({
    method: 'PUT',
    url: '/api/avatars/human',
    payload: { dataUrl: tinyPngDataUrl }
  });
  assert.equal(putHuman.statusCode, 200);
  assert.equal(putHuman.json().ok, true);
  assert.match(putHuman.json().url, /^\/api\/avatars\/human\?v=/);

  // GET serves raw PNG with nosniff security header
  const getHuman = await app.inject('/api/avatars/human');
  assert.equal(getHuman.statusCode, 200);
  assert.equal(getHuman.headers['content-type'], 'image/png');
  assert.equal(getHuman.headers['x-content-type-options'], 'nosniff');
  assert.equal(getHuman.rawPayload.length, Buffer.from(tinyPngBase64, 'base64').length);

  // Reject SVG XSS payload and invalid participant IDs
  const badSvg = await app.inject({
    method: 'PUT',
    url: '/api/avatars/codex',
    payload: { dataUrl: 'data:image/svg+xml;base64,PHN2Zz48c2NyaXB0Pjwvc2NyaXB0Pjwvc3ZnPg==' }
  });
  assert.equal(badSvg.statusCode, 400);

  const badId = await app.inject({
    method: 'PUT',
    url: '/api/avatars/..%2Fevil',
    payload: { dataUrl: tinyPngDataUrl }
  });
  assert.equal(badId.statusCode, 400);

  // DELETE resets avatar cleanly
  const delHuman = await app.inject({ method: 'DELETE', url: '/api/avatars/human' });
  assert.equal(delHuman.statusCode, 200);
  assert.deepEqual(delHuman.json().avatars, {});
  const getAfterDel = await app.inject('/api/avatars/human');
  assert.equal(getAfterDel.statusCode, 404);
});
