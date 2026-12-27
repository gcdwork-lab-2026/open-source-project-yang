<div align="center">

# gcdwork

**Local-First Multi-Agent Coding Workbench**

Orchestrate **Codex CLI**, **Antigravity (`agy`)**, **DeepSeek Harness (`dsh`)**, **Claude Code (`claude`)**, and custom CLI / OpenAI-compatible agents inside isolated Git worktrees — connected via a shared local **Streamable HTTP MCP bus**, with automated verification, ephemeral AI judge comparisons, inline Diff review comments, budget guardrails, and safe merges.

[![Node.js](https://img.shields.io/badge/Node.js-24%2B%20(node%3Asqlite)-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/Windows-Native-0078D6?logo=windows&logoColor=white)](#requirements--quick-start)
[![Protocol](https://img.shields.io/badge/MCP-Streamable%20HTTP-6366F1)](#3-shared-streamable-http-mcp-bus)
[![Frontend](https://img.shields.io/badge/React-19%20%2B%20Tailwind%20v4-0EA5E9?logo=react&logoColor=white)](#8-dual-theme-workbench--observability)
[![Tests](https://img.shields.io/badge/Tests-54%20Passing-10B981)](#testing--documentation)

<p>
  <strong>English</strong> ·
  <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="./README.ja.md">日本語</a> ·
  <a href="./README.ko.md">한국어</a>
</p>

</div>

---

> 📘 **Deep-dive docs (in Chinese)**: [docs/PROJECT_STRUCTURE.md](docs/PROJECT_STRUCTURE.md) · [docs/ARCHITECTURE_PLAN.md](docs/ARCHITECTURE_PLAN.md)

## Why gcdwork?

Running multiple AI coding agents side-by-side in manual terminals quickly runs into friction:

| Manual Multi-Terminal Pain | How gcdwork Solves It |
| :--- | :--- |
| Agents overwrite each other's files and trigger `.git/index.lock` errors | **Isolated Git worktrees** + per-repo Git mutex + soft path leases (`reserve_paths`) |
| Garbled Windows ConPTY output or mandatory WSL2 / `tmux` setup | **Native structured streaming** (NDJSON / Stream-JSON) + `cross-spawn`, built Windows-first |
| Copy-pasting specs, logs, and reviews across separate terminals | **Local Streamable HTTP MCP bus (`/mcp`)** + shared blackboard artifacts + push/pull auto-wakeup |
| Hard to compare competing implementations or give line-level review | **Per-agent parallel worktrees** + **auto-verify & AI judge** + **inline Diff comment tray** |
| Runaway agent loops or unexpected token / API spend | **Dual circuit breakers** (`maxHops` / consecutive failures) + **budget guardrails** + **structured approvals** |
| Native SQLite C++ build failures on Windows (`node-gyp` / MSVC) | Zero-compile **Node.js 24 built-in `node:sqlite`** (WAL mode) |

---

## Architecture Overview

```mermaid
flowchart LR
    UI["Web Console<br>(React 19 + Tailwind v4<br>Obsidian / Swiss Themes)"] <-->|Same-Origin REST + WS /ws| Server["gcdwork Server<br>(Node.js 24 + Fastify 5)"]
    Server <--> DB[("SQLite WAL<br>data/gcdwork.sqlite")]
    Server --> Orch["Orchestrator Engine<br>(Mutex · Wakeup · Auto-Pipeline · Budget)"]
    Orch --> Adapters["Pluggable AdapterRegistry<br>(Codex / Agy / Dsh / Claude<br>Generic CLI / OpenAI API)"]
    Adapters <-->|Scoped Bearer Token| MCP["Shared Streamable HTTP MCP<br>http://127.0.0.1:4388/mcp"]
    MCP <--> DB
    Adapters --> WT["Git Worktree Layer<br>(.worktrees/ · NTFS Junctions<br>merge-tree Preview · Safe Merge)"]
```

- **Downstream control (Server → Agent)**: Structured JSON streams capture session IDs, tool calls, assistant messages, and accurate token usage in real time.
- **Horizontal collaboration (Agent ↔ Agent)**: All agents connect to one local `/mcp` server (directly or via stdio bridge / CLI fallback) using ephemeral per-run `GCDWORK_BUS_TOKEN` credentials scoped strictly to `(taskId, agentId)`.

---

## Key Features

### 1. Pluggable Multi-Agent Adapter Ecosystem

Built on a unified `AdapterRegistry` supporting both built-in CLIs and dynamic custom agents:

- **4 Built-in Coding CLIs**:
  - **Codex CLI (`codex`)**: Native `/mcp` connection, live model & rate-limit discovery via `codex app-server`, directory-scoped `codex exec resume`, and accurate per-turn delta token billing across resumed sessions.
  - **Antigravity (`antigravity` / `agy`)**: Automatic Windows system proxy & port detection (`NO_PROXY=127.0.0.1,localhost,::1`), managed `.agents/mcp_config.json` excluded via `.git/info/exclude` (auto-cleaned after ephemeral judge sessions), and live `agy models` / `agy --print /usage` discovery.
  - **DeepSeek Harness (`deepseek` / `dsh`)**: Dynamic `--patch` injection enabling local credentials and stdio MCP bridge (`mcp__gcdwork-bus__*`), with an in-process read-only balance and model probe.
  - **Claude Code (`claude`)**: Disabled by default and ready to toggle on in Settings, with `stream-json` parsing, per-run `--mcp-config` bridging, and `--resume` continuity.
- **Dynamic Custom Agents (Add / Remove in Settings)**:
  - **`generic_cli`**: Flexible command templates supporting single-pass `{{prompt}}`, `{{workdir}}`, `{{model}}`, `{{taskId}}`, `{{agentId}}`, and `{{mcpUrl}}` substitution with `stdin` or `arg` input modes.
  - **`openai_compatible`**: Connect Ollama, LM Studio, OpenRouter, DeepSeek API, or any OpenAI-compatible gateway with live `/models` discovery and streaming abort support.
- **Zero Plaintext Secrets**: API agents only store **environment variable names** (validated against `ENV_VAR_PATTERN`). Raw API keys are never persisted to SQLite.

### 2. Collaboration Modes & Isolated Git Worktrees

- **3 Workflow Modes**:
  - **Direct (`direct`)**: Dispatch a single agent in an isolated worktree for targeted bugfixes or features.
  - **Plan → Code → Review (`plan_code_review`)**: Architect publishes a `spec`/`contract` artifact → coder implements & tests → reviewer verifies before merge.
  - **Parallel Split (`parallel_split`)**: Coordinate multiple agents on parallel sub-tasks or competing implementations.
- **2 Isolation Granularities**:
  - **Shared Task Branch (`shared`)**: Dedicated `.worktrees/<taskId>` and `gcdwork/<taskId>` branch, paired with `reserve_paths` soft file locks.
  - **Per-Agent Worktrees (`per_agent`)**: Separate `.worktrees/<taskId>/<agentId>` directories and `gcdwork/<taskId>/<agentId>` branches for zero-conflict parallel runs, branch-by-branch Diff switching, per-branch verification, selective merge, and one-click cleanup of remaining branches.
- **Zero-Friction Worktree Bootstrap & Auto-Git Init**:
  - Pick or create any empty folder directly inside the New Task flow — gcdwork detects missing Git repositories or commitless repos and automatically runs `git init -b main` plus an initial commit (with safety guards against system/root directories);
  - Automatically appends `.worktrees/` to `.git/info/exclude` to keep `git status` clean;
  - Safely copies ignored local files (such as `.env`) listed in `.worktreeinclude` and project settings with path-traversal and `.gitignore` enforcement;
  - Shares heavy ignored directories like `node_modules` via native Windows **NTFS Directory Junctions** (zero disk duplication) — `detachWorktreeLinks()` safely unlinks junctions before merge or worktree removal so host directories are **never deleted**;
  - Runs optional trusted post-create Setup Hooks with `GCDWORK_WORKTREE_PATH`, `GCDWORK_ROOT_PATH`, and `GCDWORK_BRANCH`.
- **Safe Merge Protection**:
  - Per-repo Git serialization lock prevents Windows `.git/index.lock` contention;
  - Missing worktree/repo paths fail fast instead of falling back to the main working tree;
  - Uncommitted edits and untracked new files are snapshotted via a temporary `GIT_INDEX_FILE` for non-destructive `git merge-tree --write-tree` conflict checks, with clean rollback on real merge conflicts.

### 3. Shared Streamable HTTP MCP Bus

The local `/mcp` endpoint exposes **7 collaboration tools** by default. It supports stdio clients through `scripts/gcdwork-mcp-stdio.mjs` and provides `scripts/gcdwork-bus.mjs` as a CLI fallback.

| MCP Tool | Purpose |
| :--- | :--- |
| `get_task_context` | Fetch task state, recent messages, active leases, and artifact summaries; pass `artifact_id` to read full artifact content |
| `send_message` | Message another agent, `all`, or `human`, triggering push/pull wakeup and hop counting |
| `read_inbox` | Read and acknowledge messages outside the current prompt. Messages delivered in the prompt are acknowledged when the run succeeds. |
| `post_artifact` | Publish structured blackboard artifacts (`spec`, `contract`, `review`, `test_report`, `diff_summary`, `note`) to keep chat concise |
| `update_task_status` | Update task status (`ready_for_merge`, `blocked`, etc.) with per-agent synchronization so teammates and pipelines finish cleanly |
| `reserve_paths` | Acquire or release TTL-expiring relative path leases with parent/child prefix conflict detection |
| `request_human_approval` | Pause execution and display a structured approval card for permissions, decisions, or budget confirmation |

**Optional structured handoff.** Enable `finish_turn` in Settings for subsequent built-in CLI runs. It is off by default and unavailable to comparison judges, generic CLIs, compatible API agents and operator tokens. The existing tools remain available for intermediate steps.

The agent sends a message, a status and an optional artifact in one call. Handoffs to other shared-task members use `in_progress`. Completion or blocking reports go to `human`. A `staged: true` response means the submission remains in memory until the CLI exits successfully and budget and task checks pass. The workbench then commits the results together and respects the existing auto-wakeup setting. Failed, cancelled, timed-out or interrupted runs discard uncommitted submissions. This tool never merges branches.

### 4. Parallel Auto-Pipeline & Push/Pull Auto-Wakeup

- **Per-Agent Auto-Pipeline**:
  - Toggle **Auto-Verify Branches** and **Auto-Compare with AI Judge** (with selectable judge agent) in the New Task modal or live in the task Inspector;
  - Once all coding branches complete, gcdwork sequentially verifies each active branch, records `test_report` artifacts, and launches a **clean read-only ephemeral judge session** to produce a comparative `review` report;
  - Protected by re-entry fingerprints, anti-recursion guards, and strict verification gating (tasks only move to `ready_for_merge` when all active branches pass).
- **Push/Pull Auto-Wakeup**:
  - In shared-branch tasks, `send_message` automatically wakes the target agent (or queues the wakeup if busy and re-checks approvals/circuit breakers once the current run finishes).

### 5. Inline Diff Review Comment Tray & Verify Gate

- **Inline Code Review → One-Click Send-Back**:
  - Unified & Split Diff views with file jump navigation, proper UTF-8/CJK path decoding, and full coverage of untracked new files;
  - Hover any line and click `+` (or press `c`) to write inline review comments persisted across tabs via `sessionStorage`;
  - The floating bottom **Comment Tray** collects pending comments, jumps back to lines, optionally records a shared `review` artifact, and sends a grouped Markdown critique directly to the target agent for focused fixes.
- **One-Click Verify Gate (`VerifyRunner`)**:
  - Runs project verification commands inside the target worktree with accurate PowerShell exit-code propagation, process-tree timeout termination, persistent logs, and automatic `test_report` blackboard artifacts.

### 6. Multi-Project Rules & Reusable Task Templates

- **Multi-Repo Project Registry**: Switch between local Git repositories with live branch, dirty-file count, and active-task indicators.
- **Project `systemPrompt` Injection**: Define coding conventions and architectural constraints per project — injected automatically on the first turn of each session and skipped on resumed turns to save tokens.
- **Task Templates (`task_templates`)**: Ships with 4 protected built-in templates (**Bugfix**, **Plan → Code → Review**, **Per-Agent Race**, **Refactor & Deep Review**) plus custom global/project templates and one-click "Save as Template".

### 7. Budget Guardrails, Live Billing & Structured Approvals

- **Budget Guardrails (`budgetGuard`)**:
  - Configure per-task token limits, per-task CNY spend caps, daily workspace spend caps, and whether subscription-mode estimates count toward limits;
  - Emits deduplicated warnings at 80% and optionally pauses at 100% into a structured `budget` approval card (+50% quota grant or per-task bypass);
  - Approving a budget pause during a completed `per_agent` run resumes directly into pending auto-verify/auto-compare stages without re-waking finished coders.
- **Pinned Structured Approval Card & Circuit Breakers**:
  - Pinned above the scrollable workspace across all tabs, displaying category badges (`permission` / `decision` / `budget` / `other`), commands, affected paths, quick-pick options, and desktop browser notifications;
  - Paired with `maxHops` (default 6) and `maxConsecutiveFailures` (default 3) circuit breakers.
- **Live Billing Dashboard (`#billing`)**:
  - Daily budget progress bar, Today / 7-Day / All-Time filters, full SQL aggregates (tokens, cache hit rate, duration, cost), per-agent & per-task breakdowns, 100-row paginated run history, and CSV export.

### 8. Dual-Theme Workbench & Observability

- **Obsidian Dark & Swiss Light Themes**: High-contrast dual themes with one-click switching and persistent preference.
- **Conductor-Style Workspace**: Collapsible right Inspector summarizing branches, verification results, live automation toggles, active file leases, and artifacts, with responsive narrow-screen drawers.
- **Lazy-Loaded Run Logs**: Per-run reverse-cursor pagination, stream filters (`assistant` / `tool` / `stdout` / `stderr` / `system`), escaped keyword search highlighting, and auto-scroll controls.

---

## Requirements & Quick Start

### Prerequisites

- **OS**: Windows 10 / 11 (core server/web are cross-platform; launchers, NTFS Junctions, and system proxy auto-detection are optimized for native Windows)
- **Node.js**: `>= 24.0.0` (built-in `node:sqlite`, zero C++ compilation)
- **Git**: `>= 2.38` (`git worktree` and `git merge-tree --write-tree`)
- **At least one Agent CLI or OpenAI-compatible API**: [Codex CLI](https://github.com/openai/codex), [Antigravity CLI](https://antigravity.google/docs/cli/headless/), DeepSeek Harness (`dsh`), Claude Code (`claude`), or Ollama / OpenRouter / custom gateway

### Install & Launch

Clone this lab repository and open its root directory in PowerShell.

```powershell
npm.cmd install
```

#### Option A — Windows One-Click Launchers (Recommended)

- **Double-click [启动gcdwork.cmd](启动gcdwork.cmd)**: Builds automatically on first run, starts the background server on `http://127.0.0.1:4388`, and opens the console in your browser (or focuses it if already running).
- **Double-click [更新并重启gcdwork.cmd](更新并重启gcdwork.cmd)**: Gracefully stops the running instance, rebuilds server & web bundles, and restarts in the background.
- **Double-click [停止gcdwork.cmd](停止gcdwork.cmd)** (or click **Exit** in the top-right UI): Safely terminates running agent subprocesses and flushes SQLite before exiting.

#### Option B — Terminal Scripts

```powershell
# Background start / rebuild & restart / stop / status
npm.cmd run up
npm.cmd run restart
npm.cmd run stop
npm.cmd run status

# Dev mode (Fastify :4388 + Vite HMR :5173)
npm.cmd run dev

# Production build & full 54-test integration suite
npm.cmd run build
npm.cmd run test
```

> 💡 **Upgrading from earlier `AIWork` installs**: On first launch, gcdwork automatically migrates `data/aiwork.sqlite` → `data/gcdwork.sqlite` and remains backward-compatible with legacy `AIWORK_*` environment variables and saved browser preferences.

---

## Models, Quotas & Local Security

- **Live Model & Quota Discovery**: Click the top-center agent strip to view real-time Codex rate limits, Antigravity models & `/usage` quotas, DeepSeek API balances, and OpenAI-compatible `/models` catalogs, or override models globally and per task.
  - For legacy Antigravity CLI versions (`< 1.5.20`), merge this `statusLine` snippet into `%USERPROFILE%\.gemini\antigravity-cli\settings.json` and run `/usage`:
    ```json
    {
      "statusLine": {
        "type": "command",
        "command": "node <path-to-gcdwork>/scripts/agy-quota-statusline.mjs",
        "stack_with_default": true
      }
    }
    ```
- **Localhost-Only Security Model**: Binds exclusively to `127.0.0.1:4388`, enforces loopback `Host` and same-origin checks on HTTP/WebSocket traffic, and issues short-lived per-run `GCDWORK_BUS_TOKEN` bearer tokens for `/mcp`. For external local CLI calls, set the same `GCDWORK_BUS_TOKEN` in both the server and client environments and never commit tokens or API keys to Git.

---

## Testing & Documentation

- **54 / 54 Automated Tests Passing** covering SQLite persistence & pagination, MCP authorization & artifact retrieval, Git worktrees / auto-Git bootstrap / NTFS Junction safety / conflict rollback, multi-adapter execution & Codex resume delta billing, Diff comment bundling, parallel auto-verify & judge pipelines, budget guardrails, and launcher PID verification.
- **Documentation**:
  - [docs/PROJECT_STRUCTURE.md](docs/PROJECT_STRUCTURE.md) — Architecture diagrams, directory layout, 9 SQLite tables, adapter specs, and MCP tool reference
  - [docs/ARCHITECTURE_PLAN.md](docs/ARCHITECTURE_PLAN.md) — Architectural rationale, safety guardrails, and phased roadmap (Phases 0–3 complete; Phase 4 targets packaged desktop distribution)

## Course project

Based on [gcdwork](https://github.com/lingjiu12/gcdwork) at `3f77818`. The server lives in `apps/server`, the web client in `apps/web`, and launch scripts in `scripts`. See [CONTRIBUTING.md](CONTRIBUTING.md) for the review process. See [MIT LICENSE](LICENSE) for the terms of use.
