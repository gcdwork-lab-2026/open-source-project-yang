import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import { WorkbenchDB } from './db/database.js';
import { WorkbenchEventBus } from './events/eventBus.js';
import { GitWorktreeManager } from './git/worktreeManager.js';
import { pickNativeFolder, type FolderPickResult } from './git/folderPicker.js';
import { AgentRunnerManager } from './adapters/agentAdapters.js';
import { MODEL_ID, inferAdapterKind } from './adapters/agentModels.js';
import { normalizeApiBaseUrl } from './adapters/adapterRegistry.js';
import { AgentRuntimeMonitor } from './adapters/agentRuntime.js';
import { WorkbenchOrchestrator } from './orchestrator/orchestrator.js';
import { registerMcpRoutes, type BusIdentity } from './mcp/mcpServer.js';
import { getDailyBudgetSnapshot } from './billing/budgetGuard.js';
import type { AdapterKind, AgentConfig, AgentId, ParticipantId, TaskStatus } from './types.js';
import { AGENT_ID_PATTERN, ENV_VAR_PATTERN, RESERVED_PARTICIPANT_IDS } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

export interface CreateAppOptions {
  dbPath?: string;
  port?: number;
  onShutdown?: () => void;
  busToken?: string;
  pickFolder?: (initialPath?: string | null) => Promise<FolderPickResult>;
}

function resolveDefaultDbPath(rootDir: string): string {
  const dataDir = path.join(rootDir, 'data');
  const nextPath = path.join(dataDir, 'gcdwork.sqlite');
  const legacyPath = path.join(dataDir, 'aiwork.sqlite');
  if (!fs.existsSync(nextPath) && fs.existsSync(legacyPath)) {
    try {
      fs.renameSync(legacyPath, nextPath);
      for (const suffix of ['-wal', '-shm']) {
        if (fs.existsSync(`${legacyPath}${suffix}`) && !fs.existsSync(`${nextPath}${suffix}`)) {
          fs.renameSync(`${legacyPath}${suffix}`, `${nextPath}${suffix}`);
        }
      }
      return nextPath;
    } catch {
      return legacyPath;
    }
  }
  return nextPath;
}

export async function createServer(options: CreateAppOptions = {}) {
  const dbPath = options.dbPath ?? resolveDefaultDbPath(repoRoot);
  const busCliPath = path.join(repoRoot, 'scripts', 'gcdwork-bus.mjs');

  const db = new WorkbenchDB(dbPath);
  if (options.port) {
    const s = db.getSettings();
    if (s.port !== options.port) {
      db.saveSettings({ ...s, port: options.port });
    }
  }

  const bus = new WorkbenchEventBus();
  const git = new GitWorktreeManager();
  const runners = new AgentRunnerManager();
  const agentRuntime = new AgentRuntimeMonitor(
    path.join(path.dirname(dbPath), 'agy-quota.json'),
    path.join(repoRoot, 'scripts', 'dsh-headless-patch.yml')
  );
  const orchestrator = new WorkbenchOrchestrator(db, bus, git, runners, busCliPath);
  const configuredBusToken = options.busToken ?? process.env.GCDWORK_BUS_TOKEN ?? process.env.AIWORK_BUS_TOKEN;
  const authorizeBus = (authorization: string | undefined, origin: string | undefined): BusIdentity | null => {
    if (origin || !authorization?.startsWith('Bearer ')) return null;
    const token = authorization.slice(7);
    const grant = orchestrator.getBusGrant(token);
    if (grant) return grant;
    if (configuredBusToken && Buffer.byteLength(token) === Buffer.byteLength(configuredBusToken) &&
        timingSafeEqual(Buffer.from(token), Buffer.from(configuredBusToken))) return 'operator';
    return null;
  };
  const busMayAct = (req: { headers: { authorization?: string; origin?: string } }, taskId: string, actor: ParticipantId) => {
    const identity = authorizeBus(req.headers.authorization, req.headers.origin);
    return identity === 'operator' || (identity?.taskId === taskId && identity.agentId === actor && !identity.submission);
  };

  const app = Fastify({ logger: false });
  app.addHook('onRequest', async (req, reply) => {
    const host = req.headers.host ?? '';
    const loopback = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;
    const origin = req.headers.origin;
    if (!loopback.test(host) || req.headers['sec-fetch-site'] === 'cross-site' ||
        (origin && origin !== `http://${host}` && origin !== `https://${host}`)) {
      return reply.code(403).send({ error: 'gcdwork 仅接受本机同源请求。' });
    }
  });
  await app.register(websocket);

  // WebSocket live event stream for the browser console
  app.get('/ws', { websocket: true }, (socket) => {
    bus.addClient(socket);
  });

  // Streamable HTTP MCP Bus endpoint (/mcp)
  registerMcpRoutes(app, db, bus, {
    onAgentMessage: (taskId, messageId) => orchestrator.handleBusMessage(taskId, messageId),
    onUpdateStatus: (taskId, agentId, status, note) => orchestrator.updateTaskStatusFromBus(taskId, agentId, status, note),
    authorize: authorizeBus
  });

  // Health & Agent discovery
  app.get('/api/health', async () => {
    const settings = db.getSettings();
    const agents = await runners.checkHealth(settings);
    return {
      ok: true,
      port: settings.port,
      mcpUrl: `http://127.0.0.1:${settings.port}/mcp`,
      agents
    };
  });

  app.get('/api/agents/runtime', { config: { cors: false } }, async (req, reply) => {
    const refresh = (req.query as { refresh?: string }).refresh === '1';
    reply.header('Cache-Control', 'no-store');
    return agentRuntime.read(db.getSettings(), refresh);
  });

  const agentIdSchema = z
    .string()
    .regex(AGENT_ID_PATTERN, 'Agent ID 只能包含小写字母、数字、- 和 _，长度 2~32 位。')
    .refine((id) => !RESERVED_PARTICIPANT_IDS.has(id), '不能使用保留标识（human / system / all）。');

  const isRegisteredAgent = (id: string): boolean => Boolean(db.getSettings().agents[id]);

  // Billing & Live Token/Duration/Cost summary
  app.get('/api/billing/summary', { config: { cors: false } }, async (req, reply) => {
    const q = req.query as { range?: string; agent?: string; runPage?: string; runAgent?: string; runStatus?: string; runSearch?: string };
    const range = q.range === 'today' || q.range === '7d' ? q.range : 'all';
    const agent = q.agent && agentIdSchema.safeParse(q.agent).success ? (q.agent as AgentId) : undefined;
    const detail = z.object({
      runPage: z.coerce.number().int().min(1).optional(),
      runAgent: agentIdSchema.optional(),
      runStatus: z.enum(['running', 'completed', 'failed']).optional(),
      runSearch: z.string().max(200).optional()
    }).safeParse(q);
    if (!detail.success) return reply.code(400).send({ error: '账单分页或筛选条件无效。' });
    reply.header('Cache-Control', 'no-store');
    return db.getBillingSummary(range, agent, {
      page: detail.data.runPage, agent: detail.data.runAgent, status: detail.data.runStatus, search: detail.data.runSearch
    });
  });

  const agentModelParams = z.object({ id: agentIdSchema });
  const agentModelInput = z.object({ model: z.string().trim().regex(MODEL_ID).nullable() });
  app.patch('/api/agents/:id/model', { config: { cors: false } }, async (req, reply) => {
    const params = agentModelParams.safeParse(req.params);
    const input = agentModelInput.safeParse(req.body);
    if (!params.success || !input.success) {
      return reply.code(400).send({ error: '模型 ID 只能包含字母、数字以及 . _ : / -，且须以字母或数字开头。' });
    }
    const settings = db.getSettings();
    if (!settings.agents[params.data.id]) {
      return reply.code(404).send({ error: `未找到 Agent：${params.data.id}` });
    }
    settings.agents[params.data.id].model = input.data.model;
    const saved = db.saveSettings(settings);
    bus.publish({ type: 'settings:updated', settings: saved });
    return saved;
  });

  // Dynamic Custom Agent Registration & Removal
  const adapterKindSchema = z.enum([
    'codex',
    'antigravity',
    'deepseek',
    'claude_code',
    'generic_cli',
    'openai_compatible'
  ]);
  const apiKeyEnvSchema = z
    .string()
    .trim()
    .refine((v) => !v || ENV_VAR_PATTERN.test(v), '密钥字段只能填写环境变量名（如 OPENAI_API_KEY），禁止填写明文密钥。')
    .nullable()
    .optional();

  const createAgentSchema = z.object({
    id: agentIdSchema,
    name: z.string().trim().min(1).max(60),
    role: z.string().trim().max(160).default('自定义协作 Agent'),
    adapterKind: adapterKindSchema.default('generic_cli'),
    billingMode: z.enum(['api', 'subscription']).optional(),
    binaryPath: z.string().trim().max(260).optional(),
    model: z.string().trim().regex(MODEL_ID).nullable().optional(),
    extraArgs: z.array(z.string()).default([]),
    enabled: z.boolean().default(true),
    color: z.string().trim().max(32).default('#8b5cf6'),
    apiBaseUrl: z.string().trim().max(300).nullable().optional(),
    apiKeyEnvVar: apiKeyEnvSchema,
    argsTemplate: z.array(z.string()).nullable().optional(),
    inputMode: z.enum(['stdin', 'arg']).default('stdin')
  });

  app.post('/api/agents', { config: { cors: false } }, async (req, reply) => {
    const parsed = createAgentSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || '自定义 Agent 参数无效。' });
    }
    const data = parsed.data;
    const current = db.getSettings();
    if (current.agents[data.id]) {
      return reply.code(409).send({ error: `Agent ID「${data.id}」已存在。` });
    }
    if (data.adapterKind === 'openai_compatible') {
      if (!normalizeApiBaseUrl(data.apiBaseUrl)) {
        return reply.code(400).send({ error: 'OpenAI-Compatible 适配器必须填写有效的 http(s) API Base URL。' });
      }
    } else if (!data.binaryPath?.trim()) {
      return reply.code(400).send({ error: 'CLI 适配器必须填写可执行命令或路径。' });
    }
    const nextAgent: AgentConfig = {
      id: data.id,
      name: data.name,
      role: data.role,
      adapterKind: data.adapterKind as AdapterKind,
      builtin: false,
      billingMode:
        data.billingMode ??
        (data.adapterKind === 'deepseek' || data.adapterKind === 'openai_compatible' ? 'api' : 'subscription'),
      binaryPath: data.adapterKind === 'openai_compatible' ? '' : (data.binaryPath?.trim() ?? ''),
      model: data.model ?? null,
      extraArgs: data.extraArgs,
      enabled: data.enabled,
      color: data.color,
      apiBaseUrl: data.adapterKind === 'openai_compatible' ? normalizeApiBaseUrl(data.apiBaseUrl) : null,
      apiKeyEnvVar: data.apiKeyEnvVar?.trim() || null,
      argsTemplate: data.argsTemplate ?? null,
      inputMode: data.inputMode
    };
    const saved = db.saveSettings({
      ...current,
      agents: { ...current.agents, [data.id]: nextAgent }
    });
    bus.publish({ type: 'settings:updated', settings: saved });
    return { agent: nextAgent, settings: saved };
  });

  app.delete('/api/agents/:id', { config: { cors: false } }, async (req, reply) => {
    const params = agentModelParams.safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: '无效的 Agent ID。' });
    const id = params.data.id;
    const current = db.getSettings();
    const target = current.agents[id];
    if (!target) return reply.code(404).send({ error: `未找到 Agent：${id}` });
    if (target.builtin) return reply.code(400).send({ error: '内置 Agent 仅支持停用，不可删除。' });
    if (runners.getActiveRunCount(id) > 0) {
      return reply.code(409).send({ error: '该 Agent 当前有正在运行的任务，请等待结束或停止后再删除。' });
    }
    const nextAgents = { ...current.agents };
    delete nextAgents[id];
    const saved = db.saveSettings({ ...current, agents: nextAgents });
    bus.publish({ type: 'settings:updated', settings: saved });
    return { ok: true, settings: saved };
  });

  app.get('/api/budget/status', { config: { cors: false } }, async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return getDailyBudgetSnapshot(db, db.getSettings());
  });

  // Settings
  const agentPatchSchema = z.object({
    id: agentIdSchema.optional(),
    name: z.string().trim().min(1).optional(),
    role: z.string().optional(),
    adapterKind: adapterKindSchema.optional(),
    billingMode: z.enum(['api', 'subscription']).optional(),
    binaryPath: z.string().trim().optional(),
    model: z.string().trim().regex(MODEL_ID).nullable().optional(),
    extraArgs: z.array(z.string()).optional(),
    enabled: z.boolean().optional(),
    color: z.string().optional(),
    apiBaseUrl: z.string().trim().max(300).nullable().optional(),
    apiKeyEnvVar: apiKeyEnvSchema,
    argsTemplate: z.array(z.string()).nullable().optional(),
    inputMode: z.enum(['stdin', 'arg']).optional()
  });
  const budgetSettingsSchema = z.object({
    enabled: z.boolean().optional(),
    taskMaxTokens: z.number().int().min(1000).max(100_000_000).nullable().optional(),
    taskMaxCostCny: z.number().min(0.1).max(100_000).nullable().optional(),
    dailyMaxCostCny: z.number().min(0.1).max(1_000_000).nullable().optional(),
    countSubscriptionCost: z.boolean().optional(),
    softWarnRatio: z.number().min(0.5).max(0.99).optional(),
    actionOnExceed: z.enum(['pause_approval', 'warn_only']).optional()
  });
  const settingsSchema = z.object({
    port: z.number().int().min(1).max(65535).optional(),
    defaultRepoPath: z.string().trim().min(1).optional(),
    maxAgentHops: z.number().int().min(1).max(30).optional(),
    maxConsecutiveFailures: z.number().int().min(1).optional(),
    runTimeoutSec: z.number().int().min(1).max(86400).optional(),
    autoWakeup: z.boolean().optional(),
    enableFinishTurn: z.boolean().optional(),
    budget: budgetSettingsSchema.optional(),
    agents: z.record(agentIdSchema, agentPatchSchema).optional()
  });
  app.get('/api/settings', async () => db.getSettings());
  app.put('/api/settings', async (req, reply) => {
    const parsed = settingsSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: '配置参数无效，请检查数值范围和 Agent 配置。' });
    const current = db.getSettings();
    const body = parsed.data;
    const nextAgents: Record<AgentId, AgentConfig> = { ...current.agents };
    if (body.agents) {
      for (const [id, patch] of Object.entries(body.agents)) {
        if (patch.id !== undefined && patch.id !== id) {
          return reply.code(400).send({ error: `Agent 配置键 ${id} 与 id 字段 ${patch.id} 不一致。` });
        }
        const existing = current.agents[id];
        if (!existing) {
          return reply.code(400).send({ error: `未注册的 Agent：${id}` });
        }
        const kind = inferAdapterKind(id, patch.adapterKind ?? existing.adapterKind);
        if (kind !== 'openai_compatible' && patch.binaryPath !== undefined && !patch.binaryPath.trim()) {
          return reply.code(400).send({ error: `${existing.name} 的 CLI 路径不能为空。` });
        }
        if (kind === 'openai_compatible' && patch.apiBaseUrl !== undefined && patch.apiBaseUrl && !normalizeApiBaseUrl(patch.apiBaseUrl)) {
          return reply.code(400).send({ error: `${existing.name} 的 API Base URL 无效。` });
        }
        nextAgents[id] = {
          ...existing,
          ...patch,
          id: existing.id,
          builtin: existing.builtin,
          adapterKind: existing.builtin ? existing.adapterKind : kind,
          model: existing.model,
          apiBaseUrl:
            kind === 'openai_compatible'
              ? (patch.apiBaseUrl !== undefined ? normalizeApiBaseUrl(patch.apiBaseUrl) : existing.apiBaseUrl)
              : existing.apiBaseUrl,
          apiKeyEnvVar:
            patch.apiKeyEnvVar !== undefined ? (patch.apiKeyEnvVar?.trim() || null) : existing.apiKeyEnvVar
        };
      }
    }
    const merged = {
      ...current,
      ...body,
      budget: {
        ...current.budget,
        ...(body.budget ?? {})
      },
      agents: nextAgents
    };
    const saved = db.saveSettings(merged);
    bus.publish({ type: 'settings:updated', settings: saved });
    return saved;
  });

  const pickFolder = options.pickFolder ?? pickNativeFolder;
  let folderPickerBusy = false;

  // Custom Participant Avatars (stored locally under data/avatars/, zero SVG/XSS risk)
  const avatarsDir = path.join(path.dirname(dbPath), 'avatars');
  const AVATAR_MIME_TO_EXT: Record<string, string> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif'
  };
  const AVATAR_EXT_TO_MIME: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif'
  };
  const AVATAR_ID_PATTERN = /^(?:human|[a-z0-9][a-z0-9_-]{0,31})$/;

  const findAvatarFile = (participantId: string): { filePath: string; mime: string; mtimeMs: number } | null => {
    if (!AVATAR_ID_PATTERN.test(participantId)) return null;
    for (const [ext, mime] of Object.entries(AVATAR_EXT_TO_MIME)) {
      const candidate = path.join(avatarsDir, `${participantId}${ext}`);
      const st = fs.statSync(candidate, { throwIfNoEntry: false });
      if (st?.isFile()) return { filePath: candidate, mime, mtimeMs: Math.round(st.mtimeMs) };
    }
    return null;
  };

  const listAvatarUrls = (): Record<string, string> => {
    const result: Record<string, string> = {};
    if (!fs.existsSync(avatarsDir)) return result;
    for (const name of fs.readdirSync(avatarsDir)) {
      const ext = path.extname(name).toLowerCase();
      if (!AVATAR_EXT_TO_MIME[ext]) continue;
      const id = name.slice(0, -ext.length);
      if (!AVATAR_ID_PATTERN.test(id)) continue;
      const st = fs.statSync(path.join(avatarsDir, name), { throwIfNoEntry: false });
      if (st?.isFile()) {
        result[id] = `/api/avatars/${encodeURIComponent(id)}?v=${Math.round(st.mtimeMs)}`;
      }
    }
    return result;
  };

  app.get('/api/avatars', { config: { cors: false } }, async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return listAvatarUrls();
  });

  app.get('/api/avatars/:id', { config: { cors: false } }, async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '').trim();
    const found = findAvatarFile(id);
    if (!found) return reply.code(404).send({ error: 'Avatar not found' });
    reply.header('Content-Type', found.mime);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'private, max-age=3600');
    return reply.send(fs.readFileSync(found.filePath));
  });

  app.put('/api/avatars/:id', { config: { cors: false }, bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '').trim();
    if (!AVATAR_ID_PATTERN.test(id)) {
      return reply.code(400).send({ error: '无效的头像目标 ID。' });
    }
    const parsed = z.object({ dataUrl: z.string().min(16).max(3_200_000) }).safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '头像数据无效或超过大小限制（最大 2 MB）。' });
    }
    const match = parsed.data.dataUrl.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
    if (!match) {
      return reply.code(400).send({ error: '仅支持 PNG / JPG / WebP / GIF 格式图片头像。' });
    }
    const mime = match[1];
    const ext = AVATAR_MIME_TO_EXT[mime];
    const bytes = Buffer.from(match[2], 'base64');
    if (bytes.length === 0 || bytes.length > 2 * 1024 * 1024) {
      return reply.code(400).send({ error: '头像文件大小需在 1B 至 2MB 之间。' });
    }
    fs.mkdirSync(avatarsDir, { recursive: true });
    for (const oldExt of Object.keys(AVATAR_EXT_TO_MIME)) {
      const oldPath = path.join(avatarsDir, `${id}${oldExt}`);
      if (fs.existsSync(oldPath)) fs.rmSync(oldPath, { force: true });
    }
    const dest = path.join(avatarsDir, `${id}${ext}`);
    fs.writeFileSync(dest, bytes);
    const avatars = listAvatarUrls();
    return { ok: true, id, url: avatars[id] ?? null, avatars };
  });

  app.delete('/api/avatars/:id', { config: { cors: false } }, async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '').trim();
    if (!AVATAR_ID_PATTERN.test(id)) {
      return reply.code(400).send({ error: '无效的头像目标 ID。' });
    }
    for (const oldExt of Object.keys(AVATAR_EXT_TO_MIME)) {
      const oldPath = path.join(avatarsDir, `${id}${oldExt}`);
      if (fs.existsSync(oldPath)) fs.rmSync(oldPath, { force: true });
    }
    return { ok: true, id, avatars: listAvatarUrls() };
  });

  // Native folder picker & workspace Git auto-bootstrap
  app.post('/api/fs/pick-folder', { config: { cors: false } }, async (req, reply) => {
    const parsed = z.object({ initialPath: z.string().max(1000).nullable().optional() }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '无效的初始目录参数。' });
    if (folderPickerBusy) {
      return reply.code(409).send({ error: '系统文件夹选择窗口已打开，请先完成或取消当前选择。' });
    }
    folderPickerBusy = true;
    try {
      const result = await pickFolder(parsed.data.initialPath ?? null);
      reply.header('Cache-Control', 'no-store');
      return result;
    } catch (err) {
      return reply.code(500).send({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      folderPickerBusy = false;
    }
  });

  app.post('/api/fs/inspect-dir', { config: { cors: false } }, async (req, reply) => {
    const parsed = z.object({ path: z.string().trim().min(1).max(1000) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '请输入有效的本地目录路径。' });
    const info = await git.inspectDirectory(parsed.data.path);
    const matched = db.findProjectByRepoPath(info.path);
    reply.header('Cache-Control', 'no-store');
    return { ...info, matchedProjectId: matched?.id ?? null };
  });

  app.post('/api/fs/prepare-workspace', { config: { cors: false } }, async (req, reply) => {
    const parsed = z
      .object({
        path: z.string().trim().min(1).max(1000),
        autoInitGit: z.boolean().default(true),
        registerProject: z.boolean().default(true),
        projectName: z.string().trim().max(80).optional()
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '工作区目录参数无效。' });

    const { path: rawPath, autoInitGit, registerProject, projectName } = parsed.data;
    try {
      const prepared = autoInitGit
        ? await git.ensureGitRepoInitialized(rawPath)
        : {
            ...(await git.inspectDirectory(rawPath)),
            createdDir: false,
            initializedGit: false,
            createdInitialCommit: false,
            notice: null
          };

      if (!prepared.exists || !prepared.isDirectory) {
        return reply.code(400).send({ error: '目标路径不存在或不是文件夹。' });
      }

      let projectWithStatus = null;
      let projectCreated = false;
      if (registerProject) {
        let proj = db.findProjectByRepoPath(prepared.path);
        if (!proj) {
          const settings = db.getSettings();
          const enabledIds = Object.values(settings.agents)
            .filter((a) => a.enabled)
            .map((a) => a.id);
          const defaultLead = enabledIds.includes('antigravity') ? 'antigravity' : (enabledIds[0] ?? 'codex');
          proj = db.createProject({
            name: projectName?.trim() || path.basename(prepared.path) || '未命名项目',
            repoPath: prepared.path,
            defaultWorkflowMode: 'plan_code_review',
            defaultLeadAgent: defaultLead
          });
          projectCreated = true;
          bus.publish({ type: 'project:updated', project: proj });
        }
        const counts = db.countTasksByProject();
        projectWithStatus = {
          ...proj,
          exists: prepared.exists && prepared.isDirectory,
          isGitRepo: prepared.isGitRepo,
          hasCommits: prepared.hasCommits,
          currentBranch: prepared.currentBranch,
          dirtyCount: prepared.dirtyCount,
          taskCount: counts.get(proj.id) ?? 0
        };
      }

      reply.header('Cache-Control', 'no-store');
      return {
        ...prepared,
        project: projectWithStatus,
        projectCreated
      };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Projects CRUD + live Git status
  const projectBodySchema = z.object({
    name: z.string().trim().min(1).max(80),
    repoPath: z.string().trim().min(1),
    verifyCommand: z.string().trim().max(300).nullable().optional(),
    systemPrompt: z.string().max(8000).nullable().optional(),
    worktreeInclude: z.string().max(2000).nullable().optional(),
    sharedDirs: z.string().max(1000).nullable().optional(),
    worktreeSetupCmd: z.string().trim().max(600).nullable().optional(),
    defaultWorkflowMode: z.enum(['direct', 'plan_code_review', 'parallel_split']).default('plan_code_review'),
    defaultLeadAgent: agentIdSchema.default('antigravity')
  });

  app.get('/api/projects', { config: { cors: false } }, async (_req, reply) => {
    const projects = db.listProjects();
    const counts = db.countTasksByProject();
    const withStatus = await Promise.all(
      projects.map(async (p) => {
        const status = await git.inspectRepo(p.repoPath);
        return { ...p, ...status, taskCount: counts.get(p.id) ?? 0 };
      })
    );
    reply.header('Cache-Control', 'no-store');
    return withStatus;
  });

  app.post('/api/projects', { config: { cors: false } }, async (req, reply) => {
    const parsed = projectBodySchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    try {
      const project = db.createProject(parsed.data);
      bus.publish({ type: 'project:updated', project });
      const status = await git.inspectRepo(project.repoPath);
      const counts = db.countTasksByProject();
      return { ...project, ...status, taskCount: counts.get(project.id) ?? 0 };
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  const handleUpdateProject = async (req: { params: unknown; body: unknown }, reply: { code: (c: number) => { send: (v: unknown) => unknown } }) => {
    const { id } = req.params as { id: string };
    const parsed = projectBodySchema.partial().safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    try {
      const updated = db.updateProject(id, parsed.data);
      if (!updated) return reply.code(404).send({ error: 'Project not found' });
      bus.publish({ type: 'project:updated', project: updated });
      const status = await git.inspectRepo(updated.repoPath);
      const counts = db.countTasksByProject();
      return { ...updated, ...status, taskCount: counts.get(updated.id) ?? 0 };
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  };
  app.put('/api/projects/:id', { config: { cors: false } }, handleUpdateProject);
  app.patch('/api/projects/:id', { config: { cors: false } }, handleUpdateProject);

  app.delete('/api/projects/:id', { config: { cors: false } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const ok = db.deleteProject(id);
    if (!ok) return reply.code(404).send({ error: 'Project not found' });
    bus.publish({ type: 'project:deleted', projectId: id });
    return { ok: true };
  });

  // Reusable Task Templates CRUD
  const templateAutomationSchema = z
    .object({
      autoVerify: z.boolean().optional(),
      autoCompare: z.boolean().optional(),
      judgeAgent: agentIdSchema.nullable().optional()
    })
    .optional();

  const templateBodySchema = z.object({
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(240).default(''),
    projectId: z.string().nullable().optional(),
    workflowMode: z.enum(['direct', 'plan_code_review', 'parallel_split']).default('direct'),
    isolationMode: z.enum(['shared', 'per_agent']).default('shared'),
    assignedAgents: z.array(agentIdSchema).min(1),
    leadAgent: agentIdSchema,
    modelOverrides: z.record(agentIdSchema, z.string().trim().regex(MODEL_ID).nullable().optional()).optional(),
    maxHops: z.number().int().min(1).max(30).default(6),
    promptTemplate: z.string().trim().min(1).max(10000),
    automation: templateAutomationSchema
  });

  app.get('/api/templates', { config: { cors: false } }, async (req, reply) => {
    const projectId = (req.query as { projectId?: string }).projectId;
    reply.header('Cache-Control', 'no-store');
    return db.listTemplates(projectId || undefined);
  });

  app.post('/api/templates', { config: { cors: false } }, async (req, reply) => {
    const parsed = templateBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || '模板参数无效。' });
    }
    const data = parsed.data;
    const agentsToCheck = Array.from(new Set([data.leadAgent, ...data.assignedAgents]));
    const unknown = agentsToCheck.find((aid) => !isRegisteredAgent(aid));
    if (unknown) return reply.code(400).send({ error: `未注册的 Agent：${unknown}` });
    if (data.projectId && !db.getProject(data.projectId)) {
      return reply.code(404).send({ error: '关联的项目不存在。' });
    }
    const template = db.createTemplate({
      name: data.name,
      description: data.description,
      projectId: data.projectId ?? null,
      workflowMode: data.workflowMode,
      isolationMode: data.isolationMode,
      assignedAgents: agentsToCheck,
      leadAgent: data.leadAgent,
      modelOverrides: data.modelOverrides,
      maxHops: data.maxHops,
      promptTemplate: data.promptTemplate,
      automation: data.automation
    });
    bus.publish({ type: 'template:updated', template });
    return template;
  });

  app.patch('/api/templates/:id', { config: { cors: false } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = db.getTemplate(id);
    if (!existing) return reply.code(404).send({ error: '模板不存在。' });
    const parsed = templateBodySchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || '模板参数无效。' });
    }
    const data = parsed.data;
    const checkAgents = [
      ...(data.leadAgent ? [data.leadAgent] : []),
      ...(data.assignedAgents ?? [])
    ];
    const unknown = checkAgents.find((aid) => !isRegisteredAgent(aid));
    if (unknown) return reply.code(400).send({ error: `未注册的 Agent：${unknown}` });
    if (data.projectId && !db.getProject(data.projectId)) {
      return reply.code(404).send({ error: '关联的项目不存在。' });
    }
    const updated = db.updateTemplate(id, data)!;
    bus.publish({ type: 'template:updated', template: updated });
    return updated;
  });

  app.delete('/api/templates/:id', { config: { cors: false } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const result = db.deleteTemplate(id);
    if (!result.ok) {
      if (result.reason === 'builtin') {
        return reply.code(400).send({ error: '内置模板不可删除，可直接编辑或另存为新模板。' });
      }
      return reply.code(404).send({ error: '模板不存在。' });
    }
    bus.publish({ type: 'template:deleted', templateId: id });
    return { ok: true };
  });

  // Tasks CRUD & Dispatch
  app.get('/api/tasks', async (req) => {
    const projectId = (req.query as { projectId?: string }).projectId;
    return db.listTasks(projectId || undefined);
  });

  const modelOverridesSchema = z
    .record(agentIdSchema, z.string().trim().regex(MODEL_ID).nullable().optional())
    .optional();

  const taskAutomationSchema = z
    .object({
      autoVerify: z.boolean().optional(),
      autoCompare: z.boolean().optional(),
      judgeAgent: agentIdSchema.nullable().optional()
    })
    .optional();

  const createTaskSchema = z.object({
    projectId: z.string().nullable().optional(),
    title: z.string().min(1),
    description: z.string().min(1),
    repoPath: z.string().min(1).optional(),
    workflowMode: z.enum(['direct', 'plan_code_review', 'parallel_split']).default('direct'),
    isolationMode: z.enum(['shared', 'per_agent']).default('shared'),
    assignedAgents: z.array(agentIdSchema).min(1),
    leadAgent: agentIdSchema,
    modelOverrides: modelOverridesSchema,
    automation: taskAutomationSchema,
    maxHops: z.number().int().min(1).max(30).optional(),
    autoInitGit: z.boolean().default(false),
    autoStart: z.boolean().default(true)
  });

  app.post('/api/tasks', async (req, reply) => {
    const parsed = createTaskSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const settings = db.getSettings();
    const data = parsed.data;
    const assigned = Array.from(new Set([data.leadAgent, ...data.assignedAgents]));
    const unknownAgent = assigned.find((aid) => !settings.agents[aid]);
    if (unknownAgent) {
      return reply.code(400).send({ error: `未注册的 Agent：${unknownAgent}` });
    }
    if (data.automation?.judgeAgent && !settings.agents[data.automation.judgeAgent]) {
      return reply.code(400).send({ error: `未注册的裁判 Agent：${data.automation.judgeAgent}` });
    }
    let linkedProject = data.projectId ? db.getProject(data.projectId) : null;
    let targetRepoPath = data.repoPath ?? linkedProject?.repoPath ?? settings.defaultRepoPath;

    if (data.autoInitGit) {
      try {
        const initRes = await git.ensureGitRepoInitialized(targetRepoPath);
        targetRepoPath = initRes.path;
        if (!linkedProject) {
          linkedProject = db.findProjectByRepoPath(targetRepoPath);
          if (!linkedProject) {
            linkedProject = db.createProject({
              name: path.basename(targetRepoPath) || '未命名项目',
              repoPath: targetRepoPath,
              defaultWorkflowMode: data.workflowMode,
              defaultLeadAgent: data.leadAgent
            });
            bus.publish({ type: 'project:updated', project: linkedProject });
          }
        }
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }

    const task = db.createTask({
      projectId: linkedProject?.id ?? data.projectId ?? null,
      title: data.title,
      description: data.description,
      repoPath: targetRepoPath,
      workflowMode: data.workflowMode,
      isolationMode: data.isolationMode,
      assignedAgents: assigned,
      leadAgent: data.leadAgent,
      modelOverrides: data.modelOverrides,
      automation: data.automation,
      maxHops: data.maxHops
    });
    bus.publish({ type: 'task:updated', task });

    const intro = db.createMessage({
      taskId: task.id,
      fromAgent: 'human',
      toAgent: data.isolationMode === 'per_agent' && assigned.length > 1 ? 'all' : data.leadAgent,
      kind: 'handoff',
      content: `[新建任务 · ${data.workflowMode}${data.isolationMode === 'per_agent' ? ' · 独立分支' : ''}] ${data.title}\n${data.description}`
    });
    bus.publish({ type: 'message:created', message: intro });

    let run = null;
    if (data.autoStart) {
      try {
        run = await orchestrator.startWorkflow(task.id);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        const current = db.getTask(task.id)!;
        if (current.status === 'queued') {
          const blocked = db.updateTask(task.id, { status: 'blocked', pendingApprovalReason: error })!;
          bus.publish({ type: 'task:updated', task: blocked });
        }
        return { task: db.getTask(task.id), run: null, startError: error };
      }
    }
    return { task: db.getTask(task.id), run };
  });

  app.patch('/api/tasks/:id/models', { config: { cors: false } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = db.getTask(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    const parsed = z.object({ modelOverrides: modelOverridesSchema.unwrap() }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: '模型 ID 格式无效，只能包含字母、数字以及 . _ : / -。' });
    }
    const merged: Partial<Record<AgentId, string | null>> = { ...task.modelOverrides };
    for (const [key, val] of Object.entries(parsed.data.modelOverrides)) {
      if (!isRegisteredAgent(key)) continue;
      if (val) merged[key] = val;
      else delete merged[key];
    }
    const updated = db.updateTask(id, { modelOverrides: merged })!;
    bus.publish({ type: 'task:updated', task: updated });
    return { task: updated };
  });

  app.patch('/api/tasks/:id/automation', { config: { cors: false } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = db.getTask(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    const parsed = z
      .object({
        autoVerify: z.boolean().optional(),
        autoCompare: z.boolean().optional(),
        judgeAgent: agentIdSchema.nullable().optional()
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '自动化流水线参数无效。' });
    }
    if (parsed.data.judgeAgent && !isRegisteredAgent(parsed.data.judgeAgent)) {
      return reply.code(400).send({ error: `未注册的裁判 Agent：${parsed.data.judgeAgent}` });
    }
    const nextAutomation = {
      ...task.automation,
      ...(parsed.data.autoVerify !== undefined ? { autoVerify: parsed.data.autoVerify } : {}),
      ...(parsed.data.autoCompare !== undefined ? { autoCompare: parsed.data.autoCompare } : {}),
      ...(parsed.data.judgeAgent !== undefined ? { judgeAgent: parsed.data.judgeAgent } : {})
    };
    const updated = db.updateTask(id, { automation: nextAutomation })!;
    bus.publish({ type: 'task:updated', task: updated });
    return { task: updated };
  });

  app.get('/api/tasks/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = db.getTask(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    const messages = db.listMessages(id, 201);
    return {
      task,
      messages: messages.slice(-200),
      olderMessages: messages.length > 200,
      artifacts: db.listArtifacts(id),
      runs: db.listRuns(id),
      logs: [],
      leases: db.listLeases(id)
    };
  });

  app.get('/api/tasks/:id/messages', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!db.getTask(id)) return reply.code(404).send({ error: 'Task not found' });
    const query = z.object({ before: z.string().min(1).optional() }).safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: '消息分页参数无效。' });
    const messages = db.listMessages(id, 201, query.data.before);
    return { messages: messages.slice(-200), olderMessages: messages.length > 200 };
  });

  app.delete('/api/tasks/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!db.getTask(id)) return reply.code(404).send({ error: 'Task not found' });
    try {
      return await orchestrator.withIdleTask(id, async (task) => {
        if (task.isolationMode === 'per_agent') {
          for (const ws of Object.values(task.agentWorkspaces)) {
            if (ws && ws.status !== 'discarded' && ws.branchName) {
              await git.discardWorktree(task.repoPath, ws.worktreePath, ws.branchName);
            }
          }
        } else {
          await git.discardWorktree(task.repoPath, task.worktreePath, task.branchName);
        }
        db.deleteTask(id);
        bus.publish({ type: 'task:deleted', taskId: id });
        return { ok: true };
      });
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Manual dispatch / @mention message from human console
  app.post('/api/tasks/:id/messages', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = db.getTask(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });

    const participantSchema = z
      .string()
      .min(1)
      .refine((v) => RESERVED_PARTICIPANT_IDS.has(v) || AGENT_ID_PATTERN.test(v), '无效的参与者 ID');
    const schema = z.object({
      fromAgent: participantSchema.default('human'),
      toAgent: participantSchema,
      content: z.string().min(1),
      kind: z.enum(['chat', 'handoff', 'artifact_ref', 'approval_request', 'approval_decision', 'system']).optional(),
      artifactId: z.string().optional(),
      triggerAgent: z.boolean().default(true)
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    if (
      parsed.data.fromAgent !== 'human' &&
      parsed.data.fromAgent !== 'system' &&
      !isRegisteredAgent(parsed.data.fromAgent)
    ) {
      return reply.code(400).send({ error: `未注册的发送方 Agent：${parsed.data.fromAgent}` });
    }
    if (
      parsed.data.toAgent !== 'human' &&
      parsed.data.toAgent !== 'all' &&
      parsed.data.toAgent !== 'system' &&
      !isRegisteredAgent(parsed.data.toAgent)
    ) {
      return reply.code(400).send({ error: `未注册的目标 Agent：${parsed.data.toAgent}` });
    }
    if ((parsed.data.fromAgent !== 'human' || req.headers.authorization) && !busMayAct(req, id, parsed.data.fromAgent)) {
      return reply.code(401).send({ error: '需要当前任务和 Agent 的总线凭据。' });
    }

    const msg = db.createMessage({
      taskId: id,
      fromAgent: parsed.data.fromAgent as ParticipantId,
      toAgent: parsed.data.toAgent as ParticipantId,
      kind: parsed.data.kind ?? 'handoff',
      content: parsed.data.content,
      artifactId: parsed.data.artifactId ?? null
    });
    bus.publish({ type: 'message:created', message: msg });

    let wakeup: { wokenAgents: AgentId[]; skippedReason?: string } = { wokenAgents: [] };
    if (parsed.data.triggerAgent) {
      wakeup = orchestrator.handleBusMessage(id, msg.id);
    }
    return { message: msg, ...wakeup };
  });

  app.post('/api/tasks/:id/dispatch', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!db.getTask(id)) return reply.code(404).send({ error: 'Task not found' });
    const schema = z.object({
      agentId: agentIdSchema,
      instruction: z.string().min(1)
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    if (!isRegisteredAgent(parsed.data.agentId)) {
      return reply.code(404).send({ error: `未注册的 Agent：${parsed.data.agentId}` });
    }

    try {
      let msg: ReturnType<WorkbenchDB['createMessage']> | undefined;
      const run = await orchestrator.dispatchAgent(id, parsed.data.agentId, parsed.data.instruction, 'manual', () => {
        msg = db.createMessage({
          taskId: id, fromAgent: 'human', toAgent: parsed.data.agentId, kind: 'handoff', content: parsed.data.instruction
        });
        bus.publish({ type: 'message:created', message: msg });
        return msg;
      });
      return { run, message: msg };
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/runs/:id/logs', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!db.getRun(id)) return reply.code(404).send({ error: 'Run not found' });
    const parsed = z
      .object({
        before: z.string().min(1).optional(),
        limit: z.coerce.number().int().min(1).max(500).optional(),
        stream: z.enum(['stdout', 'stderr', 'tool', 'assistant', 'system']).optional(),
        search: z.string().max(200).optional()
      })
      .safeParse(req.query ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '日志查询参数无效。' });
    return db.queryRunLogs(id, parsed.data);
  });

  app.post('/api/runs/:id/cancel', async (req) => {
    const { id } = req.params as { id: string };
    const ok = runners.cancelRun(id);
    return { ok };
  });

  // Human-in-the-loop approval endpoint
  app.post('/api/tasks/:id/approval', async (req, reply) => {
    const { id } = req.params as { id: string };
    const schema = z.object({
      decision: z.enum(['approve', 'reject']),
      note: z.string().default(''),
      resumeAgent: agentIdSchema.optional()
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    if (!db.getTask(id)) return reply.code(404).send({ error: 'Task not found' });
    try {
      const task = await orchestrator.resolveApproval(id, parsed.data.decision, parsed.data.note, parsed.data.resumeAgent);
      return { task };
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Artifacts & REST Bus fallback (used by scripts/gcdwork-bus.mjs if an agent lacks MCP)
  app.post('/api/bus/artifact', async (req, reply) => {
    const actorSchema = z
      .string()
      .min(1)
      .refine((v) => v === 'human' || (AGENT_ID_PATTERN.test(v) && !RESERVED_PARTICIPANT_IDS.has(v)), '无效的作者标识');
    const schema = z.object({
      taskId: z.string(),
      author: actorSchema,
      title: z.string().min(1),
      kind: z.enum(['spec', 'contract', 'review', 'test_report', 'diff_summary', 'note']),
      content: z.string().min(1),
      filePaths: z.array(z.string()).optional()
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    if (parsed.data.author !== 'human' && !isRegisteredAgent(parsed.data.author)) {
      return reply.code(400).send({ error: `未注册的 Agent：${parsed.data.author}` });
    }
    if ((parsed.data.author !== 'human' || req.headers.authorization) && !busMayAct(req, parsed.data.taskId, parsed.data.author)) {
      return reply.code(401).send({ error: '需要当前任务和 Agent 的总线凭据。' });
    }
    if (!db.getTask(parsed.data.taskId)) return reply.code(404).send({ error: 'Task not found' });

    const artifact = db.createArtifact(parsed.data);
    bus.publish({ type: 'artifact:created', artifact });
    return { artifact };
  });

  app.post('/api/bus/status', async (req, reply) => {
    const actorSchema = z
      .string()
      .min(1)
      .refine((v) => v === 'human' || (AGENT_ID_PATTERN.test(v) && !RESERVED_PARTICIPANT_IDS.has(v)), '无效的 Agent 标识');
    const schema = z.object({
      taskId: z.string(),
      agentId: actorSchema,
      status: z.enum(['in_progress', 'ready_for_merge', 'blocked', 'done']),
      note: z.string().optional()
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    if (parsed.data.agentId !== 'human' && !isRegisteredAgent(parsed.data.agentId)) {
      return reply.code(400).send({ error: `未注册的 Agent：${parsed.data.agentId}` });
    }
    if (!busMayAct(req, parsed.data.taskId, parsed.data.agentId)) {
      return reply.code(401).send({ error: '需要当前任务和 Agent 的总线凭据。' });
    }
    const task = db.getTask(parsed.data.taskId);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    if (task.status === 'waiting_approval' || task.status === 'halted' || task.status === 'done') {
      return reply.code(409).send({ error: '当前任务状态不能通过 Agent 总线修改。' });
    }

    const result = orchestrator.updateTaskStatusFromBus(
      parsed.data.taskId,
      parsed.data.agentId as ParticipantId,
      parsed.data.status as TaskStatus,
      parsed.data.note
    );
    if (!result.ok) {
      return reply.code(409).send({ error: result.error ?? '当前任务状态不能通过 Agent 总线修改。' });
    }
    return { task: db.getTask(parsed.data.taskId), deferred: Boolean(result.deferred) };
  });

  // Git Worktree Diff, Verify Gate, Compare Judge, Merge & Discard
  const resolveWorkspaceTarget = (task: NonNullable<ReturnType<typeof db.getTask>>, requestedAgent?: AgentId) => {
    if (task.isolationMode === 'per_agent') {
      const candidates = Array.from(
        new Set([...task.assignedAgents, ...Object.keys(task.agentWorkspaces), ...Object.keys(db.getSettings().agents)])
      );
      const targetAgent =
        requestedAgent ??
        candidates.find((aid) => task.agentWorkspaces[aid]?.status === 'active') ??
        candidates.find((aid) => Boolean(task.agentWorkspaces[aid]));
      const ws = targetAgent ? task.agentWorkspaces[targetAgent] : undefined;
      return {
        agentId: targetAgent ?? null,
        ws: ws ?? null,
        worktreePath: ws?.worktreePath ?? null,
        branchName: ws?.branchName ?? null,
        baseBranch: ws?.baseBranch ?? task.baseBranch
      };
    }
    return {
      agentId: null,
      ws: null,
      worktreePath: task.worktreePath,
      branchName: task.branchName,
      baseBranch: task.baseBranch
    };
  };

  app.get('/api/tasks/:id/diff', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = db.getTask(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    const parsedQuery = z.object({ agentId: agentIdSchema.optional() }).safeParse(req.query ?? {});
    if (!parsedQuery.success) return reply.code(400).send({ error: 'agentId 参数无效。' });
    const target = resolveWorkspaceTarget(task, parsedQuery.data.agentId);
    if ((task.isolationMode === 'per_agent' && !target.ws) ||
        (task.isolationMode === 'shared' && !target.worktreePath && !target.branchName && await git.hasCommits(task.repoPath))) {
      return {
        isGitRepo: await git.isGitRepo(task.repoPath),
        branchName: null,
        baseBranch: task.baseBranch,
        statusLines: [],
        diffStat: '',
        diffText: '',
        hasChanges: false
      };
    }
    if (task.isolationMode === 'per_agent' && target.ws && target.ws.status !== 'active') {
      return {
        isGitRepo: true,
        branchName: target.branchName,
        baseBranch: target.baseBranch,
        statusLines: [],
        diffStat: '',
        diffText: '',
        hasChanges: false,
        mergeCheck: {
          clean: target.ws.status === 'merged',
          message: target.ws.status === 'merged' ? '该 Agent 分支已合并' : '该 Agent 分支已丢弃'
        }
      };
    }
    if (task.isolationMode === 'per_agent' && !target.branchName) {
      return reply.code(409).send({ error: '所选 Agent 没有可用的独立分支。' });
    }
    try {
      return await git.getDiff(task.repoPath, target.worktreePath, target.branchName, target.baseBranch);
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/tasks/:id/verify', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = db.getTask(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    const parsed = z
      .object({
        command: z.string().max(1000).optional(),
        timeoutSec: z.number().int().min(5).max(600).optional(),
        agentId: agentIdSchema.optional()
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '验收参数无效。' });

    const project =
      (task.projectId ? db.getProject(task.projectId) : null) ??
      db.findProjectByRepoPath(task.repoPath);
    const command = parsed.data.command?.trim() || project?.verifyCommand?.trim() || '';
    if (!command) {
      return reply.code(400).send({ error: '请先输入验收命令，或在「管理项目」中配置默认验收命令。' });
    }

    try {
      return await orchestrator.runVerification(id, {
        command,
        timeoutSec: parsed.data.timeoutSec,
        agentId: parsed.data.agentId
      });
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/tasks/:id/compare', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = db.getTask(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    const parsed = z.object({ judgeAgent: agentIdSchema.optional() }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '裁判参数无效。' });
    try {
      const res = await orchestrator.compareBranches(id, parsed.data.judgeAgent);
      return { ok: true, ...res };
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/tasks/:id/merge', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = db.getTask(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    const parsed = z
      .object({
        commitMessage: z.string().optional(),
        cleanup: z.boolean().default(true),
        agentId: agentIdSchema.optional()
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '合并参数无效。' });

    if (task.isolationMode === 'shared' && (!task.worktreePath || !task.branchName || !task.baseBranch)) {
      return reply.code(400).send({ error: '当前任务未使用 Git Worktree 分支，无需合并。' });
    }
    try {
      return await orchestrator.withIdleTask(id, async (current) => {
        if (current.status === 'waiting_approval' || current.status === 'halted') {
          throw new Error('任务仍待审批，暂不可合并。');
        }
        if (current.isolationMode === 'per_agent') {
          const target = resolveWorkspaceTarget(current, parsed.data.agentId);
          if (!target.agentId || !target.ws || target.ws.status !== 'active' || !target.branchName || !target.baseBranch) {
            throw new Error('所选 Agent 没有可合并的活跃分支。');
          }
          const res = await git.commitAndMerge(
            current.repoPath,
            target.ws.worktreePath,
            target.branchName,
            target.baseBranch,
            parsed.data.commitMessage?.trim() || `gcdwork(${current.id}/${target.agentId}): ${current.title}`,
            parsed.data.cleanup
          );
          const nextWorkspaces = {
            ...current.agentWorkspaces,
            [target.agentId]: {
              ...target.ws,
              status: 'merged' as const
            }
          };
          const remainingActive = Object.values(nextWorkspaces).some((ws) => ws && ws.status === 'active');
          const updated = db.updateTask(id, {
            agentWorkspaces: nextWorkspaces,
            status: remainingActive ? current.status : 'done',
            pendingApprovalReason: null
          })!;
          bus.publish({ type: 'task:updated', task: updated });
          const msg = db.createMessage({
            taskId: id,
            fromAgent: 'system',
            toAgent: 'human',
            kind: 'system',
            content: `[${target.agentId}] ${res.message}${remainingActive ? '（其余 Agent 分支保留，可继续合并或一键丢弃）' : ''}`
          });
          bus.publish({ type: 'message:created', message: msg });
          return { ok: true, ...res, task: updated };
        }

        const { worktreePath, branchName, baseBranch } = current;
        if (!worktreePath || !branchName || !baseBranch) {
          throw new Error('任务工作树不可合并。');
        }
        const res = await git.commitAndMerge(
          current.repoPath, worktreePath, branchName, baseBranch,
          parsed.data.commitMessage?.trim() || `gcdwork(${current.id}): ${current.title}`, parsed.data.cleanup
        );
        const updated = db.updateTask(id, {
          status: 'done', pendingApprovalReason: null,
          ...(res.cleanupComplete ? { worktreePath: null, branchName: null } : {})
        })!;
        bus.publish({ type: 'task:updated', task: updated });
        const msg = db.createMessage({ taskId: id, fromAgent: 'system', toAgent: 'human', kind: 'system', content: res.message });
        bus.publish({ type: 'message:created', message: msg });
        return { ok: true, ...res, task: updated };
      });
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/tasks/:id/discard', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = db.getTask(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    const parsed = z
      .object({
        agentId: agentIdSchema.optional(),
        discardOthersExcept: agentIdSchema.optional()
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '丢弃参数无效。' });
    try {
      return await orchestrator.withIdleTask(id, async (current) => {
        if (current.isolationMode === 'per_agent') {
          const nextWorkspaces = { ...current.agentWorkspaces };
          const wsKeys = Object.keys(nextWorkspaces);
          const targets: AgentId[] = parsed.data.discardOthersExcept
            ? wsKeys.filter(
                (aid) => aid !== parsed.data.discardOthersExcept && nextWorkspaces[aid]?.status === 'active'
              )
            : parsed.data.agentId
              ? [parsed.data.agentId]
              : wsKeys.filter((aid) => nextWorkspaces[aid]?.status === 'active');

          if (targets.length === 0) {
            throw new Error('没有可丢弃的活跃 Agent 分支。');
          }
          for (const aid of targets) {
            const ws = nextWorkspaces[aid];
            if (!ws || ws.status !== 'active') continue;
            await git.discardWorktree(current.repoPath, ws.worktreePath, ws.branchName);
            nextWorkspaces[aid] = { ...ws, status: 'discarded' };
          }
          const remainingActive = Object.values(nextWorkspaces).some((ws) => ws && ws.status === 'active');
          const anyMerged = Object.values(nextWorkspaces).some((ws) => ws && ws.status === 'merged');
          const nextStatus: TaskStatus = remainingActive
            ? current.status
            : anyMerged
              ? 'done'
              : 'blocked';
          const updated = db.updateTask(id, {
            agentWorkspaces: nextWorkspaces,
            status: nextStatus,
            pendingApprovalReason: null
          })!;
          bus.publish({ type: 'task:updated', task: updated });
          const msg = db.createMessage({
            taskId: id,
            fromAgent: 'system',
            toAgent: 'human',
            kind: 'system',
            content: `已丢弃独立分支：${targets.join('、')}`
          });
          bus.publish({ type: 'message:created', message: msg });
          return { ok: true, discarded: targets, task: updated };
        }

        await git.discardWorktree(current.repoPath, current.worktreePath, current.branchName);
        const updated = db.updateTask(id, { worktreePath: null, branchName: null, baseBranch: null,
          status: current.status === 'done' ? 'done' : 'blocked', pendingApprovalReason: null })!;
        bus.publish({ type: 'task:updated', task: updated });
        return { ok: true, task: updated };
      });
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Graceful server shutdown (same-origin only, no CORS)
  app.post('/api/system/shutdown', { config: { cors: false } }, async (req, reply) => {
    const body = z.object({ force: z.boolean().optional() }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: '关闭参数无效。' });
    const activeRuns = Math.max(orchestrator.getActiveRunCount(), runners.getTotalActiveRunCount());
    if (activeRuns > 0 && !body.data.force) {
      return reply.code(409).send({
        error: `当前仍有 ${activeRuns} 个 Agent 正在运行，确认强制终止并退出服务吗？`,
        activeRuns
      });
    }
    orchestrator.stopDispatching();
    const cancelledRuns = runners.cancelAllRuns();
    reply.header('Cache-Control', 'no-store');
    if (options.onShutdown) {
      setTimeout(() => options.onShutdown?.(), 150);
    }
    return {
      ok: true,
      cancelledRuns: cancelledRuns.length,
      message: 'gcdwork 服务正在安全退出...'
    };
  });

  // Serve built web UI when available (single-port production mode)
  const webDist = path.join(repoRoot, 'apps', 'web', 'dist');
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, prefix: '/' });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api') || req.url.startsWith('/mcp') || req.url.startsWith('/ws')) {
        return reply.code(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  return { app, db, bus, git, runners, orchestrator };
}

// Direct startup when executed as main module
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const pidPath = path.join(repoRoot, 'data', 'gcdwork.pid');
  let shuttingDown = false;
  let serverHandle: Awaited<ReturnType<typeof createServer>> | null = null;

  const shutdownGracefully = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`gcdwork shutting down (${signal})...`);
    try {
      serverHandle?.orchestrator.stopDispatching();
      serverHandle?.runners.cancelAllRuns();
      await serverHandle?.app.close();
      const deadline = Date.now() + 4000;
      while (serverHandle?.orchestrator.getActiveRunCount() && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      serverHandle?.db.close();
    } catch {
      // Ignore cleanup errors during exit
    } finally {
      fs.rmSync(pidPath, { force: true });
      process.exit(0);
    }
  };

  serverHandle = await createServer({
    port: process.env.PORT ? Number(process.env.PORT) : undefined,
    onShutdown: () => {
      void shutdownGracefully('web-ui');
    }
  });
  const port = Number(process.env.PORT ?? serverHandle.db.getSettings().port ?? 4388);
  await serverHandle.app.listen({ port, host: '127.0.0.1' });
  fs.mkdirSync(path.dirname(pidPath), { recursive: true });
  fs.writeFileSync(pidPath, String(process.pid), 'utf8');

  process.once('SIGINT', () => void shutdownGracefully('SIGINT'));
  process.once('SIGTERM', () => void shutdownGracefully('SIGTERM'));

  console.log(`gcdwork server listening on http://127.0.0.1:${port} (PID ${process.pid})`);
  console.log(`Streamable HTTP MCP endpoint: http://127.0.0.1:${port}/mcp`);
}
