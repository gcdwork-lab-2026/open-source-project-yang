<div align="center">

# gcdwork

**ローカルファーストのマルチ Agent コーディングワークベンチ**

**Codex CLI**・**Antigravity (`agy`)**・**DeepSeek Harness (`dsh`)**・**Claude Code (`claude`)**、およびカスタム CLI / OpenAI 互換 API エージェントをひとつのコンソールに統合。独立した **Git Worktree** で並列・リレー開発を行い、ローカルの共有 **Streamable HTTP MCP バス** 経由で連携し、自動検証・AI ジャッジ比較・インライン Diff レビュー・予算ガードレールのもとで安全にマージできます。

[![Node.js](https://img.shields.io/badge/Node.js-24%2B%20(node%3Asqlite)-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/Windows-Native-0078D6?logo=windows&logoColor=white)](#動作環境とクイックスタート)
[![Protocol](https://img.shields.io/badge/MCP-Streamable%20HTTP-6366F1)](#3-共有-streamable-http-mcp-通信バス)
[![Frontend](https://img.shields.io/badge/React-19%20%2B%20Tailwind%20v4-0EA5E9?logo=react&logoColor=white)](#8-デュアルテーマ-ui-と可観測性)
[![Tests](https://img.shields.io/badge/Tests-54%20Passing-10B981)](#テストとドキュメント)

<p>
  <a href="./README.md">English</a> ·
  <a href="./README.zh-CN.md">简体中文</a> ·
  <strong>日本語</strong> ·
  <a href="./README.ko.md">한국어</a>
</p>

</div>

---

> 📘 **詳細ドキュメント（中国語）**：[docs/PROJECT_STRUCTURE.md](docs/PROJECT_STRUCTURE.md) · [docs/ARCHITECTURE_PLAN.md](docs/ARCHITECTURE_PLAN.md)

## gcdwork が解決する課題

複数の AI コーディングエージェントを手動で別々のターミナルから動かすと、以下の問題が頻発します。

| 手動マルチターミナルの課題 | gcdwork の解決アプローチ |
| :--- | :--- |
| 同一ディレクトリでの上書き競合や `.git/index.lock` エラー | **Git Worktree による物理分離** + リポジトリ単位の Git 排他ロック + パスソフトロック（`reserve_paths`） |
| Windows での文字化け・WSL2 / `tmux` 依存 | **ネイティブ構造化ストリーム**（NDJSON / Stream-JSON）+ `cross-spawn` により Windows ネイティブで動作 |
| 設計書・レビュー結果のコピペによる手動引き継ぎ | **ローカル共有 MCP バス（`/mcp`）** + 共有黒板（Artifacts）+ Push/Pull 自動ウェイクアップ |
| 複数案の比較や行単位のレビュー差し戻しが煩雑 | **エージェント別独立 Worktree** + **自動検証 & AI ジャッジ比較** + **インライン Diff コメントトレイ** |
| エージェント同士の無限ループやトークン・費用暴走 | **二重サーキットブレーカー**（`maxHops` / 連続失敗）+ **予算ガードレール** + **構造化承認カード** |
| Windows 上での SQLite C++ ネイティブビルド失敗 | **Node.js 24 標準の `node:sqlite`**（WAL モード）を採用し、MSVC / `node-gyp` 不要 |

---

## システムアーキテクチャ概要

```mermaid
flowchart LR
    UI["Web コンソール<br>(React 19 + Tailwind v4<br>Obsidian / Swiss テーマ)"] <-->|同一オリジン REST + WS /ws| Server["gcdwork サーバー<br>(Node.js 24 + Fastify 5)"]
    Server <--> DB[("SQLite WAL<br>data/gcdwork.sqlite")]
    Server --> Orch["オーケストレーター<br>(排他制御・自動起動・パイプライン・予算)"]
    Orch --> Adapters["プラガブル AdapterRegistry<br>(Codex / Agy / Dsh / Claude<br>Generic CLI / OpenAI API)"]
    Adapters <-->|実行単位 Bearer Token| MCP["共有 Streamable HTTP MCP<br>http://127.0.0.1:4388/mcp"]
    MCP <--> DB
    Adapters --> WT["Git Worktree 分離レイヤー<br>(.worktrees/・NTFS Junction<br>merge-tree 事前検査・安全マージ)"]
```

- **下り制御（サーバー → Agent）**：構造化ストリームからセッション ID、ツール呼び出し、出力、正確なトークン使用量をリアルタイム収集します。
- **横連携（Agent ↔ Agent）**：全エージェントが単一の `/mcp` サーバーに接続し、実行ごとに発行・即時失効される `(taskId, agentId)` スコープの `GCDWORK_BUS_TOKEN` で権限を厳密に分離します。

---

## 主な機能

### 1. プラガブルなマルチ Agent アダプター基盤

統一された `AdapterRegistry` により、標準搭載 CLI とカスタムエージェントをシームレスに扱えます。

- **4 つの組み込み CLI アダプター**：
  - **Codex CLI (`codex`)**：`/mcp` へネイティブ接続。`codex app-server` によるモデル・レート制限の取得、同一ディレクトリでの `codex exec resume` 再開、再開時の累積トークン重複を除去した正確な差分課金に対応。
  - **Antigravity (`antigravity` / `agy`)**：Windows システムプロキシおよびローカルポートを自動検出（`NO_PROXY=127.0.0.1,localhost,::1` を強制）。`.agents/mcp_config.json` を自動管理して `.git/info/exclude` に登録し、一時ジャッジ終了後に自動クリーンアップ。`agy models` / `agy --print /usage` の自動取得にも対応。
  - **DeepSeek Harness (`deepseek` / `dsh`)**：一時 `--patch` でローカル認証と stdio MCP ブリッジ（`mcp__gcdwork-bus__*`）を自動マウントし、プロセス内で残高とモデル一覧を安全に取得。
  - **Claude Code (`claude`)**：既定オフ・設定画面からワンクリックで有効化可能。`stream-json` 解析、一時 `--mcp-config` ブリッジ、`--resume` に対応。
- **カスタム Agent の動的追加・削除**：
  - **`generic_cli`**：`{{prompt}}`・`{{workdir}}`・`{{model}}`・`{{taskId}}`・`{{agentId}}`・`{{mcpUrl}}` の 1 パス安全展開と `stdin` / `arg` 入力モードをサポート。
  - **`openai_compatible`**：Ollama、LM Studio、OpenRouter、DeepSeek API などの OpenAI 互換エンドポイントに接続でき、`/models` の自動取得と実行中断に対応。
- **平文シークレット保存禁止**：API キーはシステム**環境変数名のみ**を保存（`ENV_VAR_PATTERN` で厳密検証）し、SQLite へ平文キーを一切書き出しません。

### 2. コラボレーションモードと Git Worktree 物理分離

- **3 つのワークフロー**：単独実行（`direct`）、設計 → 実装 → レビューのリレー（`plan_code_review`）、並列分割・競合実装（`parallel_split`）。
- **2 段階の分離粒度**：
  - **共有ブランチ（`shared`）**：タスク専用の `.worktrees/<taskId>` と `gcdwork/<taskId>` を作成し、`reserve_paths` によるファイルパスソフトロックで競合を防止。
  - **エージェント別独立 Worktree（`per_agent`）**：各エージェントに `.worktrees/<taskId>/<agentId>` と `gcdwork/<taskId>/<agentId>` を割り当て。完全無衝突の並列実行、ブランチ切替 Diff、個別検証、選択マージ、未採用ブランチの一括破棄に対応。
- **ゼロ設定 Git 自動初期化 & Worktree ブートストラップ**：
  - 新規タスク作成時にネイティブのフォルダ選択ダイアログ（または新規パス入力）から任意の空フォルダを選ぶだけで、Git 未初期化や初回コミット未作成を自動検出し、`git init -b main` と初期コミット・プロジェクト登録まで一括完了します；
  - 初回作成時に `.git/info/exclude` へ `.worktrees/` を自動追加；
  - `.worktreeinclude` やプロジェクト設定に記載された `.env` 等の無視ファイルをパストラバーサル検証付きで安全コピー；
  - `node_modules` 等の大容量ディレクトリを Windows ネイティブの **NTFS Directory Junction** でゼロコピー共有し、削除・マージ前に `detachWorktreeLinks()` で必ずリンク解除して**ホスト側の原本を絶対に削除しません**；
  - 作成後 Setup Hook（`GCDWORK_WORKTREE_PATH` / `GCDWORK_ROOT_PATH` / `GCDWORK_BRANCH` 自動注入）を実行可能。
- **安全なマージ保護**：リポジトリ単位の直列 Git ロック、欠損 Worktree 時の即時ブロック、未コミット変更・新規ファイルを含む一時インデックスでの `git merge-tree --write-tree` 衝突事前検査、実マージ競合時のクリーンロールバックを実装。

### 3. 共有 Streamable HTTP MCP 通信バス

ローカル `/mcp` で **7 つの標準コラボレーションツール**を提供（stdio 向け `scripts/gcdwork-mcp-stdio.mjs` と CLI フォールバック `scripts/gcdwork-bus.mjs` を同梱）：

- `get_task_context`：タスク状態・最新メッセージ・ロック・成果物要約を取得（`artifact_id` 指定で全文取得）
- `send_message`：他エージェント・`all`・`human` へ送信し、自動ウェイクアップとホップ数カウントを発火
- `read_inbox`：未読受信箱を取得して既読化
- `post_artifact`：設計書・契約・レビュー・テスト結果などを共有黒板へ保存（`spec` / `contract` / `review` / `test_report` / `diff_summary` / `note`）
- `update_task_status`：完了・ブロック等の状態を報告（`per_agent` モードでは他メンバーや自動パイプラインと同期調整）
- `reserve_paths`：TTL 付きファイルパスソフトロックの取得・解放
- `request_human_approval`：権限承認・設計判断・予算確認のため一時停止し、構造化承認カードを送信

### 4. 並列オートパイプラインと自動ウェイクアップ

- **`per_agent` 全自動パイプライン**：全コーディングブランチ完了後、各ブランチの検証コマンドを順次実行して `test_report` を保存し、続いて**クリーンな読み取り専用の一時セッション**で AI ジャッジを起動して比較レビュー（`review`）を生成。再入防止フィンガープリントと再帰防止ガードを備え、全アクティブブランチの検証が通った場合のみ `ready_for_merge` へ遷移します。
- **Push/Pull 自動ウェイクアップ**：共有ブランチでは `send_message` で相手エージェントを自動起動（稼働中ならキューに積み、完了後に承認・ブレーカー状態を再検証してから起動）。

### 5. インライン Diff レビューとワンクリック検証ゲート

- **行単位レビュー → まとめ差し戻し**：Unified / Split 切替、UTF-8/日本語パス正常デコード、新規未追跡ファイルの表示に対応。任意の行にホバーして `+`（または `c` キー）でコメントを付与でき、`sessionStorage` でタブをまたいで下書き保持。下部の**コメントトレイ**からファイル・行番号別の Markdown レビューを一括生成（任意で共有黒板にも保存）し、対象エージェントへ差し戻せます。
- **ワンクリック検証ゲート（`VerifyRunner`）**：対象 Worktree 内でプロジェクトの検証コマンドを実行（PowerShell の終了コード正確な伝播、タイムアウト時のプロセスツリー強制終了、`test_report` 自動記録）。

### 6. マルチプロジェクト管理・ルール注入・タスクテンプレート

- **プロジェクト一覧とリアルタイム Git 状態**：ブランチ名・未コミット変更数・稼働タスク数を一覧表示。
- **プロジェクト別 `systemPrompt`**：コーディング規約や禁止事項を各セッションの**初回ターンのみ**自動注入（再開ターンは省略してトークンを節約）。
- **再利用タスクテンプレート**：保護された 4 種の標準テンプレート（バグ修正 / Plan→Code→Review / 並列比較 / リファクタリング）に加え、カスタムテンプレートの CRUD とワンクリック保存に対応。

### 7. 予算ガードレール・リアルタイム課金・構造化承認

- **予算ガードレール**：タスク単位のトークン上限・費用上限（CNY）・日次全体費用上限を設定可能。80% 到達で重複排除アラート、100% 到達で警告のみまたは `budget` 承認カードで自動一時停止（承認で +50% 枠追加または単一タスク免除）。並列実装完了後のパイプライン段階で停止した場合は、承認後にコーダーを再起動せず検証・ジャッジ工程へ直接復帰します。
- **上部固定の構造化承認カード**：全タブ共通で最上部に固定表示され、`permission` / `decision` / `budget` / `other` の種別、対象コマンド、対象パス、クイック選択肢、デスクトップ通知に対応。
- **リアルタイム課金ダッシュボード（`#billing`）**：本日の予算プログレスバー、期間フィルタ、全量 SQL 集計（トークン・キャッシュヒット率・所要時間・推定費用）、100 件/ページ履歴、CSV エクスポート。

### 8. デュアルテーマ UI と可観測性

- **Obsidian ダーク / Swiss ライト**：高コントラストな 2 テーマをワンクリック切替。
- **Conductor スタイルの右インスペクター**：ブランチ・検証状態・自動パイプライン切替・ファイルロック・成果物を俯瞰表示し、狭い画面ではドロワーに最適化。
- **Run 別遅延ロードログ**：逆順カーソルによる過去ログ読み込み、ストリーム種別フィルタ、エスケープ済みキーワード検索ハイライトに対応。

---

## 動作環境とクイックスタート

### 必要環境

- **OS**：Windows 10 / 11（サーバー・Web 本体はクロスプラットフォーム対応、ランチャー・Junction・プロキシ検出は Windows ネイティブ最適化）
- **Node.js**：`>= 24.0.0`（標準 `node:sqlite` 使用、C++ ビルド不要）
- **Git**：`>= 2.38`（`git worktree` および `git merge-tree --write-tree` 対応）
- **Agent CLI または OpenAI 互換 API（いずれか 1 つ以上）**：Codex CLI / Antigravity CLI (`agy`) / DeepSeek Harness (`dsh`) / Claude Code (`claude`) / Ollama 等の OpenAI 互換 API

### インストールと起動

この実験用リポジトリをクローンし、ルートで PowerShell を開きます。

```powershell
npm.cmd install
```

#### 方法 1：Windows ワンクリックランチャー（推奨）

- **[启动gcdwork.cmd](启动gcdwork.cmd) をダブルクリック**：初回は自動ビルド後、`http://127.0.0.1:4388` をバックグラウンド起動してブラウザを開きます（起動済みなら即座に開きます）。
- **[更新并重启gcdwork.cmd](更新并重启gcdwork.cmd) をダブルクリック**：安全停止 → 再ビルド → バックグラウンド再起動を一括実行。
- **[停止gcdwork.cmd](停止gcdwork.cmd) をダブルクリック**（または UI 右上の終了ボタン）：実行中サブプロセスを安全に終了し DB をフラッシュして停止。

#### 方法 2：ターミナルコマンド

```powershell
npm.cmd run up       # バックグラウンド起動
npm.cmd run restart  # 再ビルドして再起動
npm.cmd run stop     # 安全停止
npm.cmd run status   # 稼働確認
npm.cmd run dev      # 開発モード（Server :4388 + Vite :5173）
npm.cmd run build    # プロダクションビルド
npm.cmd run test     # 全 54 件の自動テスト実行
```

> 💡 旧 `AIWork` からの移行：初回起動時に `data/aiwork.sqlite` を検出すると自動的に `data/gcdwork.sqlite` へ移行され、旧 `AIWORK_*` 環境変数も後方互換で読み込まれます。

---

## モデル・クォータとローカルセキュリティ

- **モデルとクォータのリアルタイム確認**：トップバー中央のエージェントバーから Codex レート制限、Antigravity モデル・`/usage`、DeepSeek 残高、OpenAI 互換 `/models` を確認でき、全体・タスク単位でモデルを切り替えられます。
- **ローカル限定セキュリティ**：`127.0.0.1:4388` のみにバインドし、ループバック `Host` と同一オリジンを厳密検証。各エージェント実行ごとに有効範囲限定のランダム `GCDWORK_BUS_TOKEN` を自動発行し、終了時に即時失効します。トークンや API キーはリポジトリへコミットしないでください。

---

## テストとドキュメント

- **自動テスト 54 / 54 合格**：SQLite 永続化・MCP 権限・自動 Git 初期化 & Worktree / Junction 安全解除・コンフリクトロールバック・Codex 再開差分課金・Diff レビューまとめ送信・並列自動パイプライン・予算ガードレール・ランチャー PID 検証を網羅。
- **関連ドキュメント**：
  - [docs/PROJECT_STRUCTURE.md](docs/PROJECT_STRUCTURE.md) — システム図・ディレクトリ構成・SQLite 9 テーブル・MCP ツール仕様
  - [docs/ARCHITECTURE_PLAN.md](docs/ARCHITECTURE_PLAN.md) — 設計原則・安全ガードレール・フェーズ別ロードマップ（Phase 0〜3 完了、Phase 4 でデスクトップアプリ化を計画中）

[貢献ガイド](CONTRIBUTING.md) · [ライセンス](LICENSE)
