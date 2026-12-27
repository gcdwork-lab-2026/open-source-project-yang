<div align="center">

# gcdwork

**本地优先的多 Agent 编程工作台（Multi-Agent Coding Workbench）**

统一编排 **Codex CLI**、**Antigravity (`agy`)**、**DeepSeek Harness (`dsh`)**、**Claude Code (`claude`)** 及自定义 CLI / OpenAI-Compatible 模型，在隔离的 Git Worktree 中并行或接力编码、自动验收、AI 裁判对比、Diff 行内审查并安全合并。

[![Node.js](https://img.shields.io/badge/Node.js-24%2B%20(node%3Asqlite)-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/Windows-Native-0078D6?logo=windows&logoColor=white)](#环境要求与快速启动)
[![Protocol](https://img.shields.io/badge/MCP-Streamable%20HTTP-6366F1)](#3-共享-streamable-http-mcp-通信总线)
[![Frontend](https://img.shields.io/badge/React-19%20%2B%20Tailwind%20v4-0EA5E9?logo=react&logoColor=white)](#8-双主题现代工作台与可观测性)
[![Tests](https://img.shields.io/badge/Tests-54%20Passing-10B981)](#开发测试与项目文档)

<p>
  <a href="./README.md">English</a> ·
  <strong>简体中文</strong> ·
  <a href="./README.ja.md">日本語</a> ·
  <a href="./README.ko.md">한국어</a>
</p>

</div>

---

> 📘 **详细系统架构、目录清单与数据表说明请见**：[docs/PROJECT_STRUCTURE.md](docs/PROJECT_STRUCTURE.md) · **设计原理与演进路线请见**：[docs/ARCHITECTURE_PLAN.md](docs/ARCHITECTURE_PLAN.md)

## 为什么需要 gcdwork

手工同时开多个终端驱动多个 AI 编程工具时，通常会遇到几类高频痛点：

| 传统多终端痛点 | gcdwork 的解决方案 |
| :--- | :--- |
| 多个 Agent 同目录改代码互相覆盖、`.git/index.lock` 频发 | **Git Worktree 物理隔离** + 单仓库串行锁 + 文件路径软锁（`reserve_paths`） |
| 终端抓屏乱码、Windows 需折腾 WSL2 / `tmux` | **原生结构化流通信**（NDJSON / Stream-JSON）+ `cross-spawn` 跨平台封装，原生 Windows 开箱即用 |
| Agent 之间只能靠人肉复制粘贴上下文 | **本地共享 MCP 总线（`/mcp`）** + 共享黑板（Artifacts）+ 推拉自动唤醒 |
| 多个方案难以直观对比、评审反馈难精准定位到代码行 | **按 Agent 独立工作树赛马** + **自动验收 & AI 裁判对比** + **Diff 行内批注一键打回** |
| 无人值守容易互聊死循环或 Token / 费用失控 | **双熔断器**（`maxHops` / 连续失败）+ **单任务/每日预算护栏** + **结构化审批卡** |
| C++ 原生 SQLite 模块在 Windows 编译门槛高 | 基于 **Node.js 24 内置 `node:sqlite`**（WAL 模式），零 MSVC / `node-gyp` 编译依赖 |

---

## 系统架构速览

```mermaid
flowchart LR
    UI["Web 中控台<br>(React 19 + Tailwind v4<br>Obsidian / Swiss 双主题)"] <-->|同源 REST + WS /ws| Server["gcdwork 中控后端<br>(Node.js 24 + Fastify 5)"]
    Server <--> DB[("SQLite WAL<br>data/gcdwork.sqlite")]
    Server --> Orch["调度编排引擎<br>(互斥 · 唤醒 · 流水线 · 熔断 · 预算)"]
    Orch --> Adapters["可插拔 AdapterRegistry<br>(Codex / Agy / Dsh / Claude<br>Generic CLI / OpenAI API)"]
    Adapters <-->|Bearer Token 作用域鉴权| MCP["共享 Streamable HTTP MCP<br>http://127.0.0.1:4388/mcp"]
    MCP <--> DB
    Adapters --> WT["Git Worktree 隔离层<br>(.worktrees/ · Junction 共享目录<br>merge-tree 预检 · 安全合并)"]
```

- **下行控制（中控 → Agent）**：通过结构化事件流实时采集会话 ID、工具调用、助手输出与精确 Token 用量。
- **横向通信（Agent ↔ Agent）**：统一挂载本地 Streamable HTTP MCP 总线（支持 Stdio 桥接与 CLI 兜底），每次运行签发独立随机 `GCDWORK_BUS_TOKEN`，仅授权当前 `(taskId, agentId)`，运行结束即刻吊销。

---

## 核心功能全景

### 1. 可插拔多 Agent 适配器生态

基于统一的 `AdapterRegistry` 架构，支持开箱即用与按需扩展两类 Agent：

- **内置 4 大主流编程 CLI**：
  - **Codex CLI (`codex`)**：原生直连 `/mcp`，通过 `codex app-server` JSON-RPC 探测模型与账户限额，支持同目录 `codex exec resume` 续接与增量 Token 精准去重计费。
  - **Antigravity (`antigravity` / `agy`)**：内置 Windows 系统代理与常见端口自动探测（强制 `NO_PROXY=127.0.0.1,localhost,::1`），自动管理 `.agents/mcp_config.json` 并写入 `.git/info/exclude`（临时只读裁判会话退出后自动清理，不污染仓库），支持 `agy models` / `agy --print /usage` 自动探测。
  - **DeepSeek Harness (`deepseek` / `dsh`)**：通过 `--patch` 自动启用本地凭据并动态挂载 stdio MCP 桥接（`mcp__gcdwork-bus__*`），内置凭据余额与模型探测插件。
  - **Claude Code (`claude`)**：默认关闭、按需在设置抽屉一键启用，支持 `stream-json` 解析、临时 `--mcp-config` 桥接与 `--resume` 同目录续接。
- **动态自定义 Agent（设置抽屉即加即删）**：
  - **`generic_cli`（自定义命令行）**：支持 `{{prompt}}`、`{{workdir}}`、`{{model}}`、`{{taskId}}`、`{{agentId}}`、`{{mcpUrl}}` 单次安全展开及 `stdin` / `arg` 输入模式。
  - **`openai_compatible`（OpenAI 协议 API）**：可接入 Ollama、LM Studio、DeepSeek API、OpenRouter、硅基流动或自建网关，支持 `/models` 自动拉取模型列表与流式取消。
- **零明文密钥安全约束**：自定义 API Agent 仅允许配置系统**环境变量名**（严格校验 `ENV_VAR_PATTERN`），严禁将明文 API Key 写入 SQLite 数据库。

### 2. 协作模式与 Git Worktree 物理隔离

- **3 种内置协作模式**：
  - **单兵直派（`direct`）**：指定单个 Agent 在独立 Worktree 中精准修 Bug 或完成独立需求。
  - **流水线接力（`plan_code_review`）**：架构师写 `spec`/`contract` 黑板契约 → 编码 Agent 实现与测试 → 第三方 Agent 交叉审查收口。
  - **并行分治（`parallel_split`）**：多名 Agent 围绕同一任务协同推进或并行输出多套实现。
- **2 种工作树隔离粒度**：
  - **共享任务分支（`shared`）**：单任务独占 `.worktrees/<taskId>` 与 `gcdwork/<taskId>` 分支，配合 `reserve_paths` 文件路径软锁防止并发覆盖。
  - **按 Agent 独立工作树（`per_agent` / 赛马 & 真并行）**：为每个参与 Agent 分配独立目录 `.worktrees/<taskId>/<agentId>` 与独立分支 `gcdwork/<taskId>/<agentId>`，实现物理零冲突真并行、独立切换 Diff、独立跑验收、择优合并与一键清理其余未合并分支。
- **零配置新建项目 + Worktree 环境初始化**：
  - 派发新任务时可直接调起系统文件夹选择器（或直接输入新目录路径），选定后自动检测是否已有 Git：如无 Git 或尚无初始提交，自动执行 `git init -b main` 与初始提交并加入项目列表（内置磁盘根目录/系统目录防误操作保护）；
  - 首次建树自动向 `.git/info/exclude` 追加 `.worktrees/`，保持主仓库 `git status` 洁净；
  - 合并读取仓库 `.worktreeinclude` 与项目配置的忽略文件清单，在防路径遍历与 `.gitignore` 校验前提下安全复制 `.env` 等本地配置文件；
  - Windows 上通过原生 **NTFS Directory Junction** 零复制共享 `node_modules` 等大体积忽略目录，且在合并与删树前通过 `detachWorktreeLinks()` 优先安全解绑重解析点，**绝不误删主仓库原目录**；
  - 支持可信建树后初始化命令（Setup Hook），自动注入 `GCDWORK_WORKTREE_PATH`、`GCDWORK_ROOT_PATH`、`GCDWORK_BRANCH`。
- **防污染合并护栏**：
  - 单仓库串行 Git 锁彻底规避 Windows `.git/index.lock` 竞态；
  - 工作树或原仓库目录缺失时直接阻断操作，绝不静默回退到主目录执行；
  - `getDiff()` 使用临时 `GIT_INDEX_FILE` 将未提交改动与新增文件纳入 `git merge-tree --write-tree` 无损冲突预检；真正合并若发生冲突自动干净回滚并保留任务分支，不残留 `MERGE_HEAD`。

### 3. 共享 Streamable HTTP MCP 通信总线

本地 `/mcp` 端点默认提供 **7 个标准协作工具**，同时提供 `scripts/gcdwork-mcp-stdio.mjs` 桥接和 `scripts/gcdwork-bus.mjs` CLI 兜底。

| MCP 工具名 | 用途说明 |
| :--- | :--- |
| `get_task_context` | 获取任务详情、最近消息、活跃文件锁与黑板产物摘要；传入 `artifact_id` 可读取指定产物全文 |
| `send_message` | 向指定 Agent、`all` 或 `human` 发送协作消息，自动触发推拉唤醒与跳数计数 |
| `read_inbox` | 补读尚未投递的消息并标记已读。已随本轮指令送达的消息不会重复返回，运行成功后才自动确认 |
| `post_artifact` | 向共享黑板发布结构化产物（`spec` / `contract` / `review` / `test_report` / `diff_summary` / `note`），避免对话上下文膨胀 |
| `update_task_status` | 汇报任务状态（如 `ready_for_merge` / `blocked`）；在并行任务中会自动协调队友与自动化流水线状态，避免单方抢跑 |
| `reserve_paths` | 申请或释放相对路径软锁（带 TTL 过期清理与父子目录前缀冲突检测） |
| `request_human_approval` | 遇到高危命令、需求歧义、预算确认或方案拍板时暂停任务并向中控台发送结构化审批卡片 |

**可选的结构化收尾**。在「设置 → 全局默认与防死循环熔断」中开启「启用结构化收尾」并保存。默认关闭，设置仅影响后续运行。内置 CLI 在普通运行中可以用 `finish_turn` 一次提交消息、状态和可选产物。原有工具仍可用于中途沟通。独立裁判、通用 CLI、兼容 API 和操作员凭据不提供此工具。

交给共享任务内的其他成员时使用 `in_progress`，报告完成或阻塞时发给 `human`。返回 `staged: true` 表示申请暂存在本次运行中。CLI 成功退出并通过预算和状态检查后，工作台才会一并写入结果，按原有自动唤醒设置通知队友。失败、取消、超时或服务中断时未提交的申请不会生效。工具不会自动合并分支。

### 4. 并行全自动流水线与推拉自动唤醒

- **并行全自动流水线（`per_agent` 任务专属）**：
  - 支持在新建任务弹窗或任务详情右侧 Inspector 实时开关 **「完成后自动验收各分支」** 与 **「自动派发 AI 裁判对比评审」**（可自选裁判 Agent）；
  - 当所有编码分支运行结束时，后端自动按顺序逐个执行分支验收命令并留存 `test_report`，随后新开**干净只读临时会话**派发裁判 Agent 读取各分支 Diff 与验收结果，输出结构化横向对比报告（`review` 产物）；
  - 内置防重入指纹、防裁判递归护栏，且仅当全部活跃分支验收通过后才自动流转至 `ready_for_merge`（任一分支验收失败会清晰标注，绝不误报可合并）。
- **推拉自动唤醒（Push + Pull）**：
  - 共享分支模式下，Agent 调用 `send_message` 发给队友时自动唤醒对方继续接力；若目标 Agent 正忙则自动入队，待本轮结束后重新校验任务审批与熔断状态再决定是否唤醒。

### 5. Diff 行内评审批注托盘与一键验收门禁

- **行内 Code Review → 一键打回修复**：
  - Diff 查看器支持 **Unified / Split** 双栏切换、文件目录树跳转、中文路径无乱码显示与新增未跟踪文件完整展示；
  - 鼠标悬停代码行点击 `+` 或按快捷键 `c` 即可就地添加行内批注（支持行内编辑/删除，并通过 `sessionStorage` 跨页签自动保留草稿）；
  - 底部浮动 **批注队列托盘** 聚合所有待发意见，支持点击定位到对应代码行、可选同步写入共享黑板 `review` 产物，一键打包为按文件/行号分组的 Markdown 审查清单发回指定 Agent 集中修复。
- **一键验收门禁（Verify Runner）**：
  - 直接在目标工作树内运行项目验收命令（如 `npm.cmd run build; if ($LASTEXITCODE -eq 0) { npm.cmd run test }`），Windows PowerShell 下精准透传退出码、超时自动强杀进程树；
  - 验收日志自动截断存档并生成 `test_report` 黑板产物，合并按钮旁实时联动展示各分支最新验收结论。

### 6. 多项目管理、规范注入与可复用模板

- **多项目仓库收藏**：一键切换不同本地 Git 仓库，实时显示当前主分支名、脏文件数与活跃任务数。
- **项目级规范约束（`systemPrompt`）**：可为每个项目维护编码规范、架构约定与禁止事项；工作台在每个会话**首轮派发时自动注入**，同目录续接轮次不再重复注入，兼顾约束力与 Token 经济性。
- **可复用任务模板（`task_templates`）**：内置 4 套受保护高频模板（**Bug 快速定位与修复**、**Plan → Code → Review 接力**、**多 Agent 独立分支赛马**、**代码重构与深度审查**），支持创建全局/项目级自定义模板，或在「派发新任务」弹窗中一键将当前参数存为模板。

### 7. 预算护栏、实时账单与结构化人工审批

- **预算阈值护栏（`budgetGuard`）**：
  - 支持配置**单任务 Token 上限**、**单任务费用上限（CNY）**、**每日全站费用上限（CNY）**以及「是否计入订阅制估算费用」；
  - 达到预警比例（默认 80%）时发送去重预警提示与桌面通知；达到 100% 时可配置仅提醒或**自动挂起进入 `budget` 审批卡**；
  - 批准后自动为当前任务追加 **+50% 临时额度**，或支持显式选择单任务豁免继续执行；若在 `per_agent` 全员编码完成后的自动流水线阶段触发预算暂停，批准后会直接续跑待执行的自动验收与 AI 裁判流程，不会误唤醒已完工的编码 Agent。
- **结构化审批卡片 + 熔断保护**：
  - 顶部置顶固定展示（不随长对话滚动消失），支持 `permission`、`decision`、`budget`、`other` 分类标签、待执行敏感命令/涉及文件路径高亮、快捷选项一键点击与自定义批复放行目标；
  - 配合 `maxHops`（默认 6 轮）与 `maxConsecutiveFailures`（默认 3 次）双熔断及浏览器桌面通知提醒，让开发者保持高效的 On-the-Loop 掌控感。
- **实时消耗账单页（`#billing`）**：
  - 顶部实时展示今日预算进度条与开关，支持「今日 / 近 7 天 / 全部」筛选；
  - 全量 SQL 聚合展示总运行次数、Token 构成、缓存命中率、总耗时、估算费用，以及按 Agent / 按任务拆解，提供 100 条/页服务端分页明细与当前页 CSV 导出。

### 8. 双主题现代工作台与可观测性

- **双主题切换**：内置 **Obsidian 炭黑** 与 **Swiss 冷白** 两套高对比度精调主题，一键切换并持久化记忆。
- **Conductor 风格布局**：左侧项目与任务导航、中间总线/Diff/运行日志/黑板四标签主区、右侧可折叠分栏概览（实时分支、验收状态、自动化流水线开关、文件锁与产物速览），全量适配窄屏与抽屉交互。
- **按 Run 懒加载运行日志**：支持按运行记录切换、倒序游标向上翻页加载历史日志、按流类型（`assistant` / `tool` / `stdout` / `stderr` / `system`）筛选、关键词安全检索高亮与自动滚底切换。

---

## 环境要求与快速启动

### 环境要求

- **操作系统**：Windows 10 / 11（核心逻辑兼容跨平台，一键启动脚本与 Junction / 系统代理探测深度优化 Windows 原生体验）
- **Node.js**：`>= 24.0.0`（使用内置 `node:sqlite`，无需安装 Visual Studio / Python / `node-gyp`）
- **Git**：`>= 2.38`（需支持 `git worktree` 与 `git merge-tree --write-tree`）
- **Agent CLI / API（至少具备其一）**：[Codex CLI](https://github.com/openai/codex) (`codex`)、[Antigravity CLI](https://antigravity.google/docs/cli/headless/) (`agy`)、DeepSeek Harness (`dsh`)、Claude Code (`claude`)，或任意本地/云端 OpenAI-Compatible API 服务

### 安装与启动

克隆本实验仓库后，在项目根目录打开 PowerShell。

```powershell
npm.cmd install
```

#### 方式一：Windows 一键双击脚本（推荐日常使用）

- **双击 [启动gcdwork.cmd](启动gcdwork.cmd)**：智能检测端口——若已在运行直接打开浏览器，否则自动完成首次构建并后台静默拉起 `http://127.0.0.1:4388`。
- **双击 [更新并重启gcdwork.cmd](更新并重启gcdwork.cmd)**：拉取或修改代码后，一键完成「优雅退出旧服务 → 重新构建前后端 → 后台拉起 → 打开浏览器」。
- **双击 [停止gcdwork.cmd](停止gcdwork.cmd)**（或在网页右上角点击 **「退出」**）：安全终止运行中子进程、落盘 SQLite 状态并退出。

#### 方式二：终端 npm 命令

```powershell
# 智能后台启动 / 重新构建并重启 / 停止 / 查看运行状态
npm.cmd run up
npm.cmd run restart
npm.cmd run stop
npm.cmd run status

# 开发模式（后端 :4388 热重载 + Vite 前端 :5173 热更新）
npm.cmd run dev

# 构建前后端生产产物 & 运行全部 54 项自动化集成测试
npm.cmd run build
npm.cmd run test
```

> 💡 从早期版本升级说明：首次以 `gcdwork` 启动时，若检测到旧库 `data/aiwork.sqlite` 且尚无 `data/gcdwork.sqlite`，服务会自动无损迁移数据库文件；同时向下兼容读取旧版 `AIWORK_*` 环境变量与浏览器主题偏好。

---

## 典型使用流程

1. **配置项目与 Agent**：点击顶栏 **「项目」** 添加本地 Git 仓库，按需配置默认验收命令、项目级 `systemPrompt` 与共享目录（如 `node_modules`）；在 **「设置」** 抽屉启用/注册所需 Agent 与预算护栏。
2. **派发任务**：点击左侧 **「派发新任务」**（或按快捷键 `N`），可直接套用内置模板，选择协作模式（单兵 / 接力 / 并行）与工作树隔离方式（共享分支 / 按 Agent 独立分支），并行任务可勾选「自动验收 + 自动 AI 裁判对比」。
3. **实时协作与介入**：在「协作总线」观察 Agent 互发消息与产物交接；需要拍板、权限放行或预算确认时，在置顶审批卡一键处理；也可随时通过底部输入框向指定 Agent 追问或纠偏。
4. **审查与安全合并**：在 **Diff** 页签切换各 Agent 分支、查看冲突预检与一键验收结果、阅读 AI 裁判对比报告；发现问题时直接行内批注并一键打回修复；验收满意后一键 **「提交并合并」**，并清理其余未选用的赛马分支。

---

## 模型、额度与总线安全说明

### 顶栏模型与实时额度探测

顶栏中间的 Agent 状态条可展开「模型与实时额度」浮窗，支持实时切换各 Agent 全局默认模型，也支持在单个任务顶部设置**任务级角色模型覆盖**：

- **Codex CLI**：通过 `codex app-server` 读取当前登录账户限额、剩余比例与重置时间，页面打开时自动定时刷新。
- **Antigravity (`agy`)**：自动探测本机代理并查询 `agy models` 与 `agy --print /usage`（1.5.20+ 原生支持）。旧版可将下方 `statusLine` 合并至 `%USERPROFILE%\.gemini\antigravity-cli\settings.json`，再于 CLI 中执行 `/usage`：

```json
{
  "statusLine": {
    "type": "command",
    "command": "node <path-to-gcdwork>/scripts/agy-quota-statusline.mjs",
    "stack_with_default": true
  }
}
```

- **DeepSeek Harness (`dsh`)**：在 Harness 进程内通过只读探测插件安全读取当前 `deepseek-official` 路由 API Key 的账户余额与可用模型列表，凭据不离开 Harness 进程。
- **OpenAI-Compatible**：直接请求已配置的 `/models` 端点刷新可选模型，API Key 仅从进程环境变量实时读取。

### 本机安全与总线鉴权

- 服务默认仅绑定 `127.0.0.1:4388`，所有 HTTP / WebSocket 请求均执行本机回环 `Host`、非 `cross-site` 与同源 `Origin` 校验。
- 由工作台派发的每个 Agent 子进程会自动注入仅在本轮运行、当前任务与本人身份下有效的随机 `GCDWORK_BUS_TOKEN`，运行结束立即吊销。
- 如需从外部本机 CLI 调试总线，可在服务启动环境与外部 CLI 环境中配置相同的 `GCDWORK_BUS_TOKEN`，HTTP MCP 请求携带 `Authorization: Bearer <GCDWORK_BUS_TOKEN>`。**切勿将令牌或 API Key 写入仓库代码或任务描述中。**

---

## 开发、测试与项目文档

- **自动化测试覆盖（54 / 54 通过）**：涵盖数据库 CRUD 与倒序分页、MCP 权限与产物全文读取、Worktree 隔离 / 文件夹自动 Git 初始化 / Junction 共享目录安全解绑 / 合并冲突回滚、多适配器参数与流式解析、Codex `resume` 增量去重计费、Diff 行内批注打包、并行全自动验收与裁判流水线、预算护栏审批联动、Launcher 防误杀过期 PID 等核心链路。
- **深入阅读**：
  - [docs/PROJECT_STRUCTURE.md](docs/PROJECT_STRUCTURE.md) — 完整架构图、目录树、SQLite 9 张表结构、Agent 适配细节与 MCP 工具清单
  - [docs/ARCHITECTURE_PLAN.md](docs/ARCHITECTURE_PLAN.md) — 架构设计原则、安全护栏与分阶段实施进度（Phase 0–3 已完成，Phase 4 面向低门槛桌面软件分发）

## 课程实验说明

本仓库基于 [gcdwork](https://github.com/lingjiu12/gcdwork) 的 `3f77818` 版本。后端在 `apps/server`，前端在 `apps/web`，启动脚本在 `scripts`。参与开发请阅读 [贡献指南](CONTRIBUTING.md)，授权条款见 [MIT LICENSE](LICENSE)。
