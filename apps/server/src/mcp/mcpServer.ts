import type { FastifyInstance } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { WorkbenchDB } from '../db/database.js';
import type { WorkbenchEventBus } from '../events/eventBus.js';
import type { AgentId, ParticipantId, RunBusGrant, TaskStatus } from '../types.js';
import { AGENT_ID_PATTERN, RESERVED_PARTICIPANT_IDS } from '../types.js';

const agentIdEnum = z
  .string()
  .regex(AGENT_ID_PATTERN)
  .refine((v) => !RESERVED_PARTICIPANT_IDS.has(v), '无效的 Agent ID');
const participantEnum = z
  .string()
  .min(1)
  .refine((v) => RESERVED_PARTICIPANT_IDS.has(v) || AGENT_ID_PATTERN.test(v), '无效的参与者 ID');
export type BusIdentity = 'operator' | RunBusGrant;
const artifactKind = z.enum(['spec', 'contract', 'review', 'test_report', 'diff_summary', 'note']);

export interface BusActions {
  onAgentMessage: (taskId: string, messageId: string) => void;
  onUpdateStatus?: (
    taskId: string,
    agentId: ParticipantId,
    status: TaskStatus,
    note?: string
  ) => { ok: boolean; status: TaskStatus; deferred?: boolean; error?: string };
  authorize: (authorization: string | undefined, origin: string | undefined) => BusIdentity | null;
}

export function createWorkbenchMcpServer(db: WorkbenchDB, bus: WorkbenchEventBus, actions: BusActions, identity: BusIdentity): McpServer {
  const mcp = new McpServer({
    name: 'gcdwork-bus',
    version: '0.1.0'
  });
  const isRegisteredAgent = (agentId: AgentId) => Boolean(db.getSettings().agents[agentId]);
  const task = identity === 'operator' ? null : db.getTask(identity.taskId);
  // Keep the same tool contracts even if a user later dispatches a second writer.
  const solo = task?.workflowMode === 'direct' && task.assignedAgents.length === 1;
  const mayAct = (taskId: string, agentId?: AgentId, retry = false) => {
    if (!retry && identity !== 'operator' && identity.submission) return false;
    if (agentId !== undefined && !isRegisteredAgent(agentId)) return false;
    return (
      identity === 'operator' ||
      (identity.taskId === taskId && (agentId === undefined || identity.agentId === agentId))
    );
  };
  const denied = () => ({ isError: true, content: [{ type: 'text' as const, text: '当前总线凭据不允许访问该任务、身份或状态。' }] });

  // Only an individual live run may finish itself. Operator credentials have no run identity.
  if (identity !== 'operator' && identity.stageFinish) {
    const stage = identity.stageFinish;
    mcp.tool(
      'finish_turn',
      '本轮最后一次调用。正常退出后一起提交消息、状态和可选产物。交给队友须用 in_progress，完成或阻塞只发 human。',
      {
        task_id: z.string(),
        agent_id: agentIdEnum,
        to_agent: participantEnum,
        message: z.string().trim().min(1).max(8000),
        status: z.enum(['in_progress', 'ready_for_merge', 'blocked']),
        artifact: z.object({
          kind: artifactKind,
          title: z.string().trim().min(1).max(300),
          content: z.string().min(1).max(200000).refine((s) => !!s.trim()),
          file_paths: z.array(z.string().min(1).max(1024)).max(200).optional()
        }).strict().optional()
      },
      { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async ({ task_id, agent_id, ...submission }) => {
        if (!mayAct(task_id, agent_id, true)) return denied();
        try {
          return { content: [{ type: 'text', text: JSON.stringify(stage(submission)) }] };
        } catch (err) {
          return { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : '收尾申请失败' }] };
        }
      }
    );
  }

  mcp.tool(
    'get_task_context',
    '查询任务摘要，传 artifact_id 只取该产物全文。',
    {
      task_id: z.string(),
      artifact_id: z.string().optional()
    },
    { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ task_id, artifact_id }) => {
      if (!mayAct(task_id)) return denied();
      const task = db.getTask(task_id);
      if (!task) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: `Task not found: ${task_id}` }) }] };
      }
      if (artifact_id) {
        const artifact = db.getArtifact(artifact_id);
        if (!artifact || artifact.taskId !== task_id) {
          return { isError: true, content: [{ type: 'text', text: '当前任务中不存在该共享黑板产物。' }] };
        }
        return { content: [{ type: 'text', text: JSON.stringify({ artifact }, null, 2) }] };
      }
      const messages = db.listMessages(task_id, 20);
      const artifacts = db.listArtifacts(task_id).map((a) => ({
        id: a.id,
        title: a.title,
        kind: a.kind,
        author: a.author,
        filePaths: a.filePaths,
        preview: a.content.slice(0, 600),
        createdAt: a.createdAt
      }));
      const leases = db.listLeases(task_id);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ task, recentMessages: messages, artifacts, activeLeases: leases }, null, 2)
          }
        ]
      };
    }
  );

  mcp.tool(
    'send_message',
    solo ? '向 human 或队友发消息。' : '通知队友、all 或 human。长文用 post_artifact，消息引用 artifact_id。',
    {
      task_id: z.string(),
      from_agent: agentIdEnum,
      to_agent: participantEnum,
      content: z.string(),
      kind: z.enum(['chat', 'handoff', 'artifact_ref']).default('handoff').optional(),
      artifact_id: z.string().optional(),
      reply_to: z.string().optional()
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ task_id, from_agent, to_agent, content, kind, artifact_id, reply_to }) => {
      if (!mayAct(task_id, from_agent)) return denied();
      if (to_agent !== 'human' && to_agent !== 'all' && to_agent !== 'system' && !isRegisteredAgent(to_agent)) {
        return { isError: true, content: [{ type: 'text', text: `未知的目标 Agent：${to_agent}` }] };
      }
      const task = db.getTask(task_id);
      if (!task) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: `Task not found: ${task_id}` }) }] };
      }
      const msg = db.createMessage({
        taskId: task_id,
        fromAgent: from_agent as ParticipantId,
        toAgent: to_agent as ParticipantId,
        kind: kind ?? 'handoff',
        content,
        artifactId: artifact_id ?? null,
        replyTo: reply_to ?? null
      });
      bus.publish({ type: 'message:created', message: msg });
      actions.onAgentMessage(task_id, msg.id);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: true, messageId: msg.id, to: to_agent, hopCount: db.getTask(task_id)?.hopCount })
          }
        ]
      };
    }
  );

  mcp.tool(
    'read_inbox',
    '按需补读未投递消息并标记已读，禁止轮询。',
    {
      task_id: z.string(),
      agent_id: agentIdEnum
    },
    { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ task_id, agent_id }) => {
      if (!mayAct(task_id, agent_id)) return denied();
      const unread = db.readInbox(task_id, agent_id as AgentId, true, identity === 'operator' ? [] : identity.deliveredIds);
      return {
        content: [{ type: 'text', text: JSON.stringify({ unreadCount: unread.length, messages: unread }, null, 2) }]
      };
    }
  );

  mcp.tool(
    'post_artifact',
    '发布黑板产物并返回 ID。',
    {
      task_id: z.string(),
      author: agentIdEnum,
      title: z.string(),
      kind: artifactKind,
      content: z.string(),
      file_paths: z.array(z.string()).optional()
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ task_id, author, title, kind, content, file_paths }) => {
      if (!mayAct(task_id, author)) return denied();
      const artifact = db.createArtifact({
        taskId: task_id,
        author: author as ParticipantId,
        title,
        kind,
        content,
        filePaths: file_paths ?? []
      });
      bus.publish({ type: 'artifact:created', artifact });
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, artifactId: artifact.id }) }]
      };
    }
  );

  mcp.tool(
    'update_task_status',
    '明确完成或阻塞时更新任务状态。',
    {
      task_id: z.string(),
      agent_id: agentIdEnum,
      status: z.enum(['in_progress', 'ready_for_merge', 'blocked', 'done']),
      note: z.string().optional()
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ task_id, agent_id, status, note }) => {
      if (!mayAct(task_id, agent_id)) return denied();
      if (actions.onUpdateStatus) {
        const res = actions.onUpdateStatus(task_id, agent_id, status as TaskStatus, note);
        if (!res.ok) return denied();
        return { content: [{ type: 'text', text: JSON.stringify(res) }] };
      }
      const current = db.getTask(task_id);
      if (current?.status === 'waiting_approval' || current?.status === 'halted' || current?.status === 'done') return denied();
      const updated = db.updateTask(task_id, { status: status as TaskStatus });
      if (!updated) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: `Task not found: ${task_id}` }) }] };
      }
      bus.publish({ type: 'task:updated', task: updated });
      if (note) {
        const msg = db.createMessage({
          taskId: task_id,
          fromAgent: agent_id,
          toAgent: 'human',
          kind: 'system',
          content: `[状态更新 → ${status}] ${note}`
        });
        bus.publish({ type: 'message:created', message: msg });
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, status: updated.status }) }] };
    }
  );

  mcp.tool(
    'reserve_paths',
    '共享目录并发写入时申请或释放路径软锁。',
    {
      task_id: z.string(),
      agent_id: agentIdEnum,
      action: z.enum(['reserve', 'release']).default('reserve'),
      paths: z.array(z.string()).describe('相对路径'),
      reason: z.string().default('editing').optional(),
      ttl_seconds: z.number().int().min(60).max(7200).optional()
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ task_id, agent_id, action, paths, reason, ttl_seconds }) => {
      if (!mayAct(task_id, agent_id)) return denied();
      if (action === 'release') {
        const released = db.releasePaths(task_id, agent_id as AgentId, paths);
        const leases = db.listLeases(task_id);
        bus.publish({ type: 'lease:updated', taskId: task_id, leases });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, released }) }] };
      }
      const res = db.reservePaths({
        taskId: task_id,
        agentId: agent_id as AgentId,
        paths,
        reason: reason ?? 'editing',
        ttlSeconds: ttl_seconds
      });
      const leases = db.listLeases(task_id);
      bus.publish({ type: 'lease:updated', taskId: task_id, leases });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: res.conflicts.length === 0,
              grantedCount: res.granted.length,
              conflicts: res.conflicts
            })
          }
        ]
      };
    }
  );

  mcp.tool(
    'request_human_approval',
    '遇到需求歧义、高危操作或预算问题，暂停并申请人工审批。',
    {
      task_id: z.string(),
      agent_id: agentIdEnum,
      reason: z.string(),
      category: z.enum(['permission', 'decision', 'budget', 'other']).optional(),
      title: z.string().optional(),
      command: z.string().optional(),
      target_paths: z.array(z.string()).max(12).optional(),
      options: z.array(z.string()).max(4).optional()
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ task_id, agent_id, reason, category, title, command, target_paths, options }) => {
      if (!mayAct(task_id, agent_id) || db.getTask(task_id)?.status === 'done') return denied();
      const resolvedCategory = category ?? 'decision';
      const defaultTitles: Record<typeof resolvedCategory, string> = {
        permission: '权限 / 高危操作申请',
        decision: '方案拍板 / 需求确认',
        budget: '预算与消耗确认',
        other: '人工审批请求'
      };
      const pendingApproval = {
        category: resolvedCategory,
        title: title?.trim() || defaultTitles[resolvedCategory],
        reason,
        requestedBy: agent_id,
        command: command?.trim() || null,
        targetPaths: target_paths?.filter((p) => p.trim()) ?? [],
        options: options?.filter((o) => o.trim()) ?? [],
        createdAt: new Date().toISOString()
      };
      const updated = db.updateTask(task_id, {
        status: 'waiting_approval',
        pendingApprovalReason: `[${agent_id}] ${reason}`,
        pendingApproval
      });
      if (!updated) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: `Task not found: ${task_id}` }) }] };
      }
      bus.publish({ type: 'task:updated', task: updated });
      const msg = db.createMessage({
        taskId: task_id,
        fromAgent: agent_id,
        toAgent: 'human',
        kind: 'approval_request',
        content: `[${pendingApproval.title}] ${reason}`
      });
      bus.publish({ type: 'message:created', message: msg });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, status: 'waiting_approval', category: resolvedCategory }) }] };
    }
  );

  return mcp;
}

export function registerMcpRoutes(app: FastifyInstance, db: WorkbenchDB, bus: WorkbenchEventBus, actions: BusActions): void {
  // Stateless Streamable HTTP MCP endpoint: each POST creates a short-lived transport so any number
  // of concurrent Codex / Antigravity / DeepSeek Harness processes can connect without session conflicts.
  app.post('/mcp', async (request, reply) => {
    const identity = actions.authorize(request.headers.authorization, request.headers.origin);
    if (!identity) return reply.code(401).send({ error: '需要 gcdwork 总线凭据。' });
    const server = createWorkbenchMcpServer(db, bus, actions, identity);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });
    reply.hijack();
    await server.connect(transport);
    try {
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } finally {
      await transport.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });

  app.get('/mcp', async (_request, reply) => {
    return reply.code(200).send({
      name: 'gcdwork-bus',
      protocol: 'MCP Streamable HTTP',
      endpoint: '/mcp',
      tools: [
        'get_task_context',
        'send_message',
        'read_inbox',
        'post_artifact',
        'update_task_status',
        'reserve_paths',
        'request_human_approval'
      ]
    });
  });
}
