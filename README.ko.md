<div align="center">

# gcdwork

**로컬 우선 멀티 에이전트 코딩 워크벤치 (Multi-Agent Coding Workbench)**

**Codex CLI**, **Antigravity (`agy`)**, **DeepSeek Harness (`dsh`)**, **Claude Code (`claude`)** 및 커스텀 CLI / OpenAI 호환 API 에이전트를 하나의 콘솔에서 오케스트레이션합니다. 물리적으로 격리된 **Git Worktree**에서 병렬 또는 릴레이로 코딩하고, 로컬 공유 **Streamable HTTP MCP 버스**로 협업하며, 자동 검증·AI 심판 비교·인라인 Diff 리뷰·예산 가드레일과 함께 안전하게 병합하세요.

[![Node.js](https://img.shields.io/badge/Node.js-24%2B%20(node%3Asqlite)-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/Windows-Native-0078D6?logo=windows&logoColor=white)](#요구-사항-및-빠른-시작)
[![Protocol](https://img.shields.io/badge/MCP-Streamable%20HTTP-6366F1)](#3-공유-streamable-http-mcp-통신-버스)
[![Frontend](https://img.shields.io/badge/React-19%20%2B%20Tailwind%20v4-0EA5E9?logo=react&logoColor=white)](#8-듀얼-테마-워크벤치-및-관측성)
[![Tests](https://img.shields.io/badge/Tests-54%20Passing-10B981)](#테스트-및-문서)

<p>
  <a href="./README.md">English</a> ·
  <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="./README.ja.md">日本語</a> ·
  <strong>한국어</strong>
</p>

</div>

---

> 📘 **상세 아키텍처 문서 (중국어)**: [docs/PROJECT_STRUCTURE.md](docs/PROJECT_STRUCTURE.md) · [docs/ARCHITECTURE_PLAN.md](docs/ARCHITECTURE_PLAN.md)

## 왜 gcdwork인가?

여러 AI 코딩 에이전트를 수동 터미널로 동시에 실행할 때 반복적으로 겪는 문제를 해결합니다.

| 수동 멀티 터미널의 한계 | gcdwork의 해결 방식 |
| :--- | :--- |
| 여러 에이전트가 같은 디렉터리를 덮어쓰고 `.git/index.lock` 충돌 발생 | **Git Worktree 물리 격리** + 저장소별 Git 직렬 락 + 경로 소프트 락(`reserve_paths`) |
| Windows 터미널 깨짐, WSL2 / `tmux` 필수 설정 | **네이티브 구조화 스트림**(NDJSON / Stream-JSON) + `cross-spawn`으로 Windows 네이티브 실행 |
| 에이전트 간 컨텍스트와 리뷰를 수동으로 복사·붙여넣기 | **로컬 공유 MCP 버스(`/mcp`)** + 공유 칠판(Artifacts) + Push/Pull 자동 호출 |
| 여러 구현안 비교와 코드 라인 단위 피드백 전달이 번거로움 | **에이전트별 독립 Worktree** + **자동 검증 & AI 심판 비교** + **인라인 Diff 코멘트 트레이** |
| 무한 대화 루프나 예기치 않은 토큰·API 비용 폭주 | **이중 서킷 브레이커**(`maxHops` / 연속 실패) + **예산 가드레일** + **구조화 승인 카드** |
| Windows에서 SQLite 네이티브 C++ 빌드 오류 | **Node.js 24 내장 `node:sqlite`**(WAL 모드) 사용으로 MSVC / `node-gyp` 컴파일 불필요 |

---

## 시스템 아키텍처 개요

```mermaid
flowchart LR
    UI["웹 콘솔<br>(React 19 + Tailwind v4<br>Obsidian / Swiss 테마)"] <-->|동일 출처 REST + WS /ws| Server["gcdwork 서버<br>(Node.js 24 + Fastify 5)"]
    Server <--> DB[("SQLite WAL<br>data/gcdwork.sqlite")]
    Server --> Orch["오케스트레이터<br>(상호 배제 · 자동 호출 · 파이프라인 · 예산)"]
    Orch --> Adapters["플러그형 AdapterRegistry<br>(Codex / Agy / Dsh / Claude<br>Generic CLI / OpenAI API)"]
    Adapters <-->|실행 단위 Bearer 토큰| MCP["공유 Streamable HTTP MCP<br>http://127.0.0.1:4388/mcp"]
    MCP <--> DB
    Adapters --> WT["Git Worktree 격리 계층<br>(.worktrees/ · NTFS Junction<br>merge-tree 사전 검사 · 안전 병합)"]
```

- **하향 제어 (서버 → Agent)**: 구조화 이벤트 스트림으로 세션 ID, 도구 호출, 어시스턴트 출력 및 정확한 토큰 사용량을 실시간 수집합니다.
- **수평 협업 (Agent ↔ Agent)**: 모든 에이전트가 로컬 `/mcp` 서버를 공유하며, 실행마다 발급 후 즉시 폐기되는 `(taskId, agentId)` 범위의 `GCDWORK_BUS_TOKEN`으로 권한을 엄격히 격리합니다.

---

## 핵심 기능

### 1. 플러그형 멀티 에이전트 어댑터 생태계

통합 `AdapterRegistry`를 통해 기본 CLI와 커스텀 에이전트를 일관되게 관리합니다.

- **내장 4대 코딩 CLI**:
  - **Codex CLI (`codex`)**: `/mcp` 네이티브 연결, `codex app-server` 기반 모델 및 사용량 한도 조회, 동일 디렉터리 `codex exec resume` 이어하기 및 재개 시 누적 토큰 중복 제거 정밀 과금.
  - **Antigravity (`antigravity` / `agy`)**: Windows 시스템 프록시 및 로컬 포트 자동 감지(`NO_PROXY=127.0.0.1,localhost,::1` 강제), `.agents/mcp_config.json` 자동 관리 및 `.git/info/exclude` 등록(임시 심판 세션 종료 시 자동 정리), `agy models` / `agy --print /usage` 자동 탐색.
  - **DeepSeek Harness (`deepseek` / `dsh`)**: 임시 `--patch`로 로컬 자격 증명 및 stdio MCP 브리지(`mcp__gcdwork-bus__*`) 자동 마운트, 프로세스 내 안전한 잔액·모델 조회.
  - **Claude Code (`claude`)**: 기본 비활성화 상태로 설정에서 원클릭 활성화 가능, `stream-json` 파싱·임시 `--mcp-config` 브리지·`--resume` 지원.
- **동적 커스텀 에이전트 (설정에서 즉시 추가/삭제)**:
  - **`generic_cli`**: `{{prompt}}`, `{{workdir}}`, `{{model}}`, `{{taskId}}`, `{{agentId}}`, `{{mcpUrl}}` 단일 패스 안전 치환 및 `stdin`/`arg` 입력 모드 지원.
  - **`openai_compatible`**: Ollama, LM Studio, OpenRouter, DeepSeek API 등 OpenAI 호환 엔드포인트 연동, `/models` 자동 조회 및 스트리밍 중단 지원.
- **평문 시크릿 저장 금지**: API 에이전트는 시스템 **환경 변수 이름만** 저장하며(`ENV_VAR_PATTERN` 엄격 검증), SQLite에 평문 API 키를 절대 저장하지 않습니다.

### 2. 협업 모드 및 Git Worktree 물리 격리

- **3가지 워크플로**: 단독 실행(`direct`), 설계 → 구현 → 리뷰 릴레이(`plan_code_review`), 병렬 분할 및 경쟁 구현(`parallel_split`).
- **2가지 격리 단위**:
  - **공유 태스크 브랜치(`shared`)**: 태스크 전용 `.worktrees/<taskId>` 및 `gcdwork/<taskId>` 브랜치 사용, `reserve_paths` 파일 경로 소프트 락 지원.
  - **에이전트별 독립 Worktree(`per_agent`)**: 각 에이전트에 독립 디렉터리 `.worktrees/<taskId>/<agentId>`와 브랜치 `gcdwork/<taskId>/<agentId>`를 할당하여 충돌 없는 진정한 병렬 실행, 브랜치별 Diff 전환, 개별 검증, 선택 병합 및 잔여 브랜치 일괄 정리 지원.
- **원클릭 Git 자동 초기화 & Worktree 부트스트랩**:
  - 새 태스크 생성 시 네이티브 폴더 선택 창(또는 새 경로 입력)에서 빈 폴더를 고르면 Git 유무와 초기 커밋을 자동 감지해 `git init -b main`·초기 커밋·프로젝트 등록까지 자동으로 완료합니다;
  - 최초 생성 시 `.git/info/exclude`에 `.worktrees/` 자동 추가;
  - `.worktreeinclude` 및 프로젝트 설정에 지정된 `.env` 등 무시 파일을 경로 순회 검증과 함께 안전하게 복사;
  - `node_modules` 같은 대용량 디렉터리를 Windows 네이티브 **NTFS Directory Junction**으로 복사 없이 공유하고, 삭제/병합 전 `detachWorktreeLinks()`로 먼저 안전 해제하여 **호스트 원본 디렉터리를 절대 삭제하지 않음**;
  - 생성 후 신뢰 Setup Hook 실행(`GCDWORK_WORKTREE_PATH`, `GCDWORK_ROOT_PATH`, `GCDWORK_BRANCH` 자동 주입).
- **안전한 병합 가드레일**: 저장소 단위 직렬 Git 락, Worktree 누락 시 즉시 차단, 미커밋 수정·신규 파일을 임시 인덱스로 스냅샷한 `git merge-tree --write-tree` 사전 충돌 검사, 실제 병합 충돌 시 깨끗한 롤백.

### 3. 공유 Streamable HTTP MCP 통신 버스

로컬 `/mcp` 엔드포인트에서 **7가지 표준 협업 도구**를 제공합니다(`scripts/gcdwork-mcp-stdio.mjs` 브리지 및 무의존성 `scripts/gcdwork-bus.mjs` CLI 폴백 포함):

- `get_task_context`: 태스크 상태·최근 메시지·활성 락·산출물 요약 조회(`artifact_id` 전달 시 전문 조회)
- `send_message`: 다른 에이전트, `all`, `human`에게 메시지 전송 및 자동 호출·홉 카운트 트리거
- `read_inbox`: 미읽음 수신함 조회 및 읽음 처리
- `post_artifact`: 설계서·계약·리뷰·테스트 결과 등 구조화 산출물을 공유 칠판에 게시(`spec` / `contract` / `review` / `test_report` / `diff_summary` / `note`)
- `update_task_status`: 태스크 상태 갱신(`per_agent` 모드에서 동료 및 자동 파이프라인 상태와 자동 조율)
- `reserve_paths`: TTL 기반 상대 경로 소프트 락 획득 및 해제
- `request_human_approval`: 권한·의사결정·예산 확인 필요 시 실행을 일시 중지하고 구조화 승인 카드 표시

### 4. 병렬 자동 파이프라인 및 Push/Pull 자동 호출

- **`per_agent` 자동 파이프라인**: 모든 코딩 브랜치가 종료되면 각 활성 브랜치의 검증 명령을 순차 실행해 `test_report`를 저장하고, 이어서 **깨끗한 읽기 전용 임시 세션**으로 AI 심판을 호출해 비교 리뷰(`review`)를 작성합니다. 재진입 방지 지문과 재귀 방지 가드를 내장하며, 모든 활성 브랜치가 검증을 통과한 경우에만 `ready_for_merge`로 전환합니다.
- **Push/Pull 자동 호출**: 공유 브랜치 모드에서 `send_message`로 대상 에이전트를 자동 실행(실행 중이면 대기열에 넣고 종료 후 승인·서킷 브레이커 상태를 재확인하여 실행).

### 5. 인라인 Diff 리뷰 트레이 및 원클릭 검증 게이트

- **인라인 코드 리뷰 → 원클릭 수정 요청**: Unified / Split 뷰 전환, UTF-8/한글 경로 정상 디코딩, 미추적 신규 파일 포함 표시. 코드 라인에 마우스를 올려 `+` 클릭(또는 `c` 키)으로 인라인 코멘트를 작성할 수 있으며(`sessionStorage`로 탭 간 임시 저장), 하단 **코멘트 트레이**에서 파일·라인별로 정리된 Markdown 리뷰를 묶어 대상 에이전트에 즉시 전달합니다.
- **원클릭 검증 게이트(`VerifyRunner`)**: 대상 Worktree 내에서 프로젝트 검증 명령 실행(PowerShell 종료 코드 정확한 전달, 타임아웃 시 프로세스 트리 강제 종료, `test_report` 자동 저장).

### 6. 멀티 프로젝트 관리·규칙 주입·재사용 템플릿

- **다중 저장소 등록**: 로컬 Git 저장소의 브랜치, 변경 파일 수, 활성 태스크 수를 실시간으로 표시.
- **프로젝트별 `systemPrompt`**: 코딩 컨벤션과 아키텍처 제약을 각 세션 **첫 턴에만 자동 주입**(재개 턴에서는 생략하여 토큰 절약).
- **재사용 태스크 템플릿**: 보호된 4종 기본 템플릿(버그 수정 / Plan→Code→Review / 병렬 비교 / 리팩터링) 및 커스텀 템플릿 CRUD·원클릭 저장 지원.

### 7. 예산 가드레일·실시간 과금 대시보드·구조화 승인

- **예산 가드레일**: 태스크별 토큰 상한·비용 상한(CNY)·일일 전체 비용 상한을 설정할 수 있습니다. 80% 도달 시 중복 제거 경고, 100% 도달 시 알림 전용 또는 `budget` 승인 카드로 자동 일시 중지(승인 시 +50% 한도 추가 또는 해당 태스크 면제). 병렬 코딩 완료 후 파이프라인 단계에서 예산 중단된 경우, 승인 시 완료된 코더를 다시 깨우지 않고 자동 검증·심판 단계로 바로 이어집니다.
- **상단 고정 구조화 승인 카드**: 모든 탭 상단에 고정 표시되며 카테고리(`permission` / `decision` / `budget` / `other`), 실행 명령, 영향 경로, 빠른 선택지 및 브라우저 데스크톱 알림을 제공합니다.
- **실시간 과금 페이지(`#billing`)**: 오늘 예산 진행률 바, 기간 필터, 전체 SQL 집계(토큰·캐시 적중률·소요 시간·추정 비용), 100건/페이지 실행 내역 및 CSV 내보내기.

### 8. 듀얼 테마 워크벤치 및 관측성

- **Obsidian 다크 / Swiss 라이트 테마**: 고대비 듀얼 테마 원클릭 전환 및 설정 영구 저장.
- **Conductor 스타일 우측 인스펙터**: 브랜치, 검증 상태, 자동 파이프라인 스위치, 파일 락, 산출물을 한눈에 확인하며 좁은 화면에서는 드로어로 자동 대응.
- **Run별 지연 로딩 로그**: 역순 커서 페이지네이션, 스트림 필터, 이스케이프된 키워드 검색 하이라이트 지원.

---

## 요구 사항 및 빠른 시작

### 사전 요구 사항

- **OS**: Windows 10 / 11 (핵심 서버·웹은 크로스 플랫폼 호환, 런처·NTFS Junction·프록시 감지는 Windows 네이티브 최적화)
- **Node.js**: `>= 24.0.0` (내장 `node:sqlite` 사용, C++ 컴파일 불필요)
- **Git**: `>= 2.38` (`git worktree` 및 `git merge-tree --write-tree` 지원)
- **Agent CLI 또는 OpenAI 호환 API (1개 이상)**: Codex CLI / Antigravity CLI (`agy`) / DeepSeek Harness (`dsh`) / Claude Code (`claude`) / Ollama 등 OpenAI 호환 API

### 설치 및 실행

이 실습 저장소를 복제한 뒤 루트 디렉터리에서 PowerShell을 엽니다.

```powershell
npm.cmd install
```

#### 방법 1: Windows 원클릭 런처 (권장)

- **[启动gcdwork.cmd](启动gcdwork.cmd) 더블 클릭**: 최초 실행 시 자동 빌드 후 `http://127.0.0.1:4388`을 백그라운드로 실행하고 브라우저를 엽니다.
- **[更新并重启gcdwork.cmd](更新并重启gcdwork.cmd) 더블 클릭**: 기존 서비스 안전 종료 → 재빌드 → 백그라운드 재시작을 한 번에 수행합니다.
- **[停止gcdwork.cmd](停止gcdwork.cmd) 더블 클릭**(또는 UI 우측 상단 종료 버튼): 실행 중인 에이전트 프로세스를 안전하게 정리하고 DB를 저장한 뒤 종료합니다.

#### 방법 2: 터미널 명령어

```powershell
npm.cmd run up       # 백그라운드 실행
npm.cmd run restart  # 재빌드 후 재시작
npm.cmd run stop     # 안전 종료
npm.cmd run status   # 상태 확인
npm.cmd run dev      # 개발 모드 (Server :4388 + Vite :5173)
npm.cmd run build    # 프로덕션 빌드
npm.cmd run test     # 전체 54개 자동화 테스트 실행
```

> 💡 이전 `AIWork` 버전에서 업그레이드 시: 최초 실행에서 `data/aiwork.sqlite`가 감지되면 자동으로 `data/gcdwork.sqlite`로 마이그레이션되며 기존 `AIWORK_*` 환경 변수도 하위 호환됩니다.

---

## 모델·사용량 조회 및 로컬 보안

- **실시간 모델 및 한도 확인**: 상단 중앙 에이전트 바에서 Codex 사용량 한도, Antigravity 모델 및 `/usage`, DeepSeek 잔액, OpenAI 호환 `/models`를 실시간으로 확인하고 전역 또는 태스크별로 모델을 전환할 수 있습니다.
- **로컬 전용 보안 모델**: `127.0.0.1:4388`에만 바인딩하며 루프백 `Host` 및 동일 출처(Same-Origin)를 검증합니다. 각 에이전트 실행마다 일회성 범위 제한 `GCDWORK_BUS_TOKEN`이 자동 주입되고 종료 시 즉시 폐기됩니다. 토큰과 API 키는 절대 Git에 커밋하지 마세요.

---

## 테스트 및 문서

- **자동화 테스트 54 / 54 통과**: SQLite 영속성·MCP 권한·자동 Git 초기화 & Worktree/Junction 안전 해제·충돌 롤백·Codex 재개 차분 과금·Diff 리뷰 묶음 전송·병렬 자동 파이프라인·예산 가드레일·런처 PID 검증을 포괄합니다.
- **관련 문서**:
  - [docs/PROJECT_STRUCTURE.md](docs/PROJECT_STRUCTURE.md) — 아키텍처 다이어그램, 디렉터리 구조, SQLite 9개 테이블 및 MCP 도구 명세
  - [docs/ARCHITECTURE_PLAN.md](docs/ARCHITECTURE_PLAN.md) — 설계 원칙, 안전 가드레일 및 단계별 로드맵 (Phase 0–3 완료, Phase 4 데스크톱 배포 계획 중)

[기여 안내](CONTRIBUTING.md) · [라이선스](LICENSE)
