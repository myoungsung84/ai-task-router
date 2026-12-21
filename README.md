# ai-task-router

로컬 개발용 AI 작업 관제 도구. 여러 로컬 프로젝트에 대해 Claude/Codex CLI
작업을 병렬 실행하고, Claude와 Codex를 AI 팀 구성원으로 삼아 진행 상황을 웹
대시보드에서 실시간으로 확인합니다. Task를 만들 때는 **목적**(`implement`
구현 / `analyze` 분석 / `review` 리뷰)만 정하면 되고, 실제로 어떤 Agent·모델이
그 목적을 수행할지는 Settings의 **역할**(구현 담당/분석 담당/리뷰 담당) 설정을
따릅니다 — Custom Workflow를 직접 조립하는 화면은 없습니다. 내부적으로는
여전히 Agent × Action × Permission Step의 순서열(**Workflow**)로 실행되며,
리뷰 Step은 실제 git diff가 있을 때만 수행됩니다.

자세한 구조는 [docs/architecture.md](docs/architecture.md), 상태 전이는
[docs/task-lifecycle.md](docs/task-lifecycle.md), 사용량 패널은
[docs/usage-panel.md](docs/usage-panel.md)를 참고하세요.

## 요구 사항

- Node.js 18.18 이상
- [pnpm](https://pnpm.io) 9 이상
- Git
- **Claude CLI** (`claude`) — PATH에 있고 이미 로그인/인증되어 있어야 합니다.
  ```bash
  claude --version
  ```
- **Codex CLI** (`codex`) — PATH에 있고 이미 로그인/인증되어 있어야 합니다.
  ```bash
  codex --version
  ```

두 CLI 모두 이 도구가 대신 로그인하지 않습니다. 최초 1회 각 CLI에서 직접
인증을 완료해두세요.

## 설치

```bash
pnpm install
```

`postinstall`에서 `packages/shared`를 자동 빌드합니다. 이후 `apps/server`,
`apps/web`은 이 빌드 결과(`packages/shared/dist`)를 참조합니다. `packages/shared`의
타입을 수정했다면 다시 빌드해야 반영됩니다.

```bash
pnpm --filter @ai-task-router/shared build
```

## 환경 변수

```bash
cp apps/server/.env.example apps/server/.env
cp apps/web/.env.local.example apps/web/.env.local
```

기본값(서버 `9914`포트, 웹 `9913`포트)
그대로도 로컬에서 바로 동작합니다. 각 파일의 주석을 참고해 필요한 값만
조정하세요.

Claude 쓰기 작업은 기본적으로 Claude의 사용자·프로젝트 권한 설정을 따릅니다.
`CLAUDE_PERMISSION_MODE`를 지정하면 쓰기 작업에만 해당 모드를 적용하며,
읽기 전용 작업은 항상 `plan`을 사용합니다. 비대화형 실행에서는 권한 승인 질문에
응답할 수 없으므로 필요한 명령이 Claude 설정에서 허용되어 있어야 합니다.

## 사용량 패널 (선택)

작업 목록 위에 Claude/Codex의 요금제 한도와 오늘 토큰 사용량을 표시합니다.
Codex는 설정 없이 바로 동작하고, **Claude의 한도 게이지만** 상태줄 훅이
필요합니다.

```bash
pnpm setup:usage-hook      # 변경 내용을 보여주고 확인 후 설치
pnpm uninstall:usage-hook  # 이전 상태줄로 되돌리기
```

기존 상태줄이 있으면 감싸서 그대로 실행하므로 터미널 출력은 바뀌지 않습니다.
설치하지 않아도 나머지 항목은 정상 표시됩니다. 자세한 내용과 한계는
[docs/usage-panel.md](docs/usage-panel.md) 참고.

## 개발 실행

루트에서 web + server를 동시에 실행:

```bash
pnpm dev
```

- Web: http://localhost:9913
- Server: http://localhost:9914 (`GET /health`로 확인 가능)

개별 실행도 가능합니다.

```bash
pnpm dev:server
pnpm dev:web
```

## 실행 (자동 재시작 없음)

`pnpm dev`는 파일이 바뀌면 서버를 다시 띄웁니다. Task를 실행해 두고 쓰는 중이라면
그 재시작이 실행 중인 CLI 프로세스를 잃게 만들 수 있으므로, 그럴 때는 빌드 결과를
그대로 실행하는 `pnpm start`를 씁니다. watch도 hot reload도 없습니다.

최초 1회:

```bash
pnpm install   # postinstall이 packages/shared를 빌드합니다
pnpm build     # 서버 + 웹
```

시작:

```bash
pnpm start
```

- Web: http://localhost:9913
- Server: http://localhost:9914

종료는 `Ctrl+C`입니다. 서버와 웹 중 하나가 먼저 죽으면 나머지도 함께 정리되므로,
포트를 잡고 있는 프로세스가 남지 않습니다.

코드를 고친 뒤에는 다시 빌드해야 반영됩니다 — `pnpm start`는 빌드 결과만 실행합니다.

```bash
pnpm build                                  # 전체
pnpm build:server                           # 서버만
pnpm build:web                              # 웹만
pnpm --filter @ai-task-router/shared build  # 공용 타입만
```

빌드 결과가 없으면 `pnpm start`는 시작하지 않고 어떤 산출물이 없는지와 실행할 명령을
알려줍니다.

## 테스트

```bash
pnpm test
```

로컬 단위 테스트만 실행하며 CLI나 외부 API를 호출하지 않습니다.

## 기본 Task 실행 흐름

1. 헤더의 **새 작업** 버튼 → 다이얼로그에서 생성합니다(작업 생성 전용
   페이지는 없습니다). 제목 입력란은 없습니다 — 서버가 `instruction`으로부터
   자동 생성합니다.
2. **프로젝트**를 고릅니다 — 최근 사용한 프로젝트가 기본 선택되며, 직접
   드롭다운에서 고르거나 다른 경로를 입력할 수 있습니다. 존재하고 Git
   저장소인 경로만 실행 가능합니다.
3. `implement`(구현) 목적일 때만 **브랜치** 컨트롤이 프로젝트 옆에 나타나
   "현재 브랜치" 또는 "새 브랜치"를 고를 수 있습니다. `analyze`/`review`는
   읽기 전용이라 브랜치 생성 옵션이 아예 보이지 않습니다.
4. **작업 지시**를 적고 **작업 유형**(구현/분석/리뷰)을 고릅니다. 각 선택지는
   실제로 어떤 AI가 그 역할을 맡는지(설정의 역할별 기본값)를 바로 보여주며,
   그 아래 **담당 AI 변경**을 펼치면 이 작업에서만 담당 AI/모델을 바꿀 수
   있습니다.
5. 서버가 목적 + 역할 설정으로부터 실제 Workflow(Agent × Action ×
   Permission Step의 순서열)를 만들어 순서대로 실행합니다.
   - 프로젝트 경로/Git 저장소 여부 확인, branch 확인/생성
   - 각 Step의 stdout/stderr를 SSE로 실시간 표시
   - `review` Step은 실행 직전 git diff를 확인해, 변경사항이 없으면
     **SKIPPED(NO_CHANGES)** 처리하고 CLI를 아예 실행하지 않습니다
   - 모든 Step 완료 후 어떤 리뷰든 WARNING을 반환했다면 `WARNING`, 아니면
     `READY`; `implement`/`analyze` Step이 실패하면 즉시 `FAILED`
6. Task 상세 화면은 상단에 상태·제목·실행 액션을 두고, 그 아래를 두 열로
   나눠 왼쪽에 검토 결과/실패 배너와 단계별 결과·작업 지시·변경 파일·
   리뷰/변경 내용/실행 로그 탭을, 오른쪽에 진행 단계와 프로젝트·브랜치·담당
   AI·시간을 보여줍니다. 핵심 결과가 항상 로그와 기술 정보보다 먼저 보입니다.
7. 실행 중인 Task는 **작업 중단** 버튼(확인 다이얼로그 포함)으로 취소 가능
   (해당 Task의 프로세스만 종료)

리뷰가 WARNING을 반환해도 기본적으로는 다른 Agent가 자동으로 재작업하지
않습니다 — 최종 수정 여부는 사용자가 직접 판단합니다. 후속 수정까지 서버에
맡기려면 Task를 만들 때 명시적으로 요청해야 합니다(아래 "관리형 후속 작업").

## 관리형 후속 작업 (`managedFollowUp`)

Task 생성 입력(MCP `run_task`/`run_tasks`, REST `POST /api/tasks` 공통)에
`managedFollowUp: true`를 주면, 리뷰가 WARNING을 반환했을 때 서버가 후속 수정
Task와 재검토를 직접 이어서 실행합니다. Settings의 Auto Fix 설정
(`autoFixEnabled`, `maxReviewLoops`)과는 별개 경로입니다 — 그 설정이 꺼져
있어도 이 옵션을 준 Task에서만 동작하고, 옵션이 없는 Task의 동작은 바뀌지
않습니다.

**허용 조건.** `purpose: "implement"`를 명시한 기본 워크플로(쓰기 구현 →
읽기 전용 리뷰)에서만 받습니다. `analyze`/`review` 목적, `purpose` 생략,
`workflow` 직접 지정, `parentTaskId`/`linkKind` 동시 지정은 400으로
거부합니다. 읽기 전용으로 요청한 작업이 후속 "수정" 단계에서 쓰기 작업으로
바뀌는 일이 없게 하기 위해서입니다. 사용자가 그 구현 작업의 자동 후속 수정까지
승인했는지는 서버가 확인할 수 없으므로, 호출하는 쪽(스킬 등)이 지켜야 하는
계약입니다.

**서버가 유지하는 것.** 후속 Task는 매번 최초 Task의 지시사항·범위·완료
조건을 그대로 싣고, 최초 Task가 쓴 역할(Agent/모델)로 실행합니다. 서버는
후속 Task에 브랜치를 넘기지 않으며(checkout을 다시 하지 않음), 지시사항에도
커밋·푸시·브랜치 전환 등 Git 상태를 바꾸는 조작 금지를 넣습니다. 최초 실행
때와 브랜치가 달라져 있으면 후속을 시작하지 않고 멈춥니다. 체인 소속은
서버가 Task에 남긴 표식(`managedFollowUp`)으로만 판단합니다 — 외부에서
`parentTaskId`로 이어 붙인 Task는 체인에 들어오지 않고, 체인의 WARNING을
완료시킬 수도 없습니다.

**멈추는 조건.** 아래 중 하나면 후속을 만들지 않고 "판단 필요"로 멈춥니다.

- 같은 이슈가 최초 발견을 포함해 **4번째** 발견됨. 이슈별로 따로 세며, 다른
  지적과 섞여 나오거나 중간 리뷰에서 빠졌다가 다시 나와도 누적됩니다. 한
  리뷰에서는 같은 이슈를 1회만 셉니다(아래 "같은 이슈 추적").
- 후속 수정이 전체 상한 **10회**에 도달함 (전역 `maxReviewLoops`와 무관).
- 보안 HIGH/CRITICAL 이슈, 모호한 요구사항(`needsClarification`), 위험한 변경
  (`riskyChangeDetected`).
- 리뷰 채점을 그대로 믿을 수 없음(`REVIEW_INCONSISTENT`) — 아래 "엄격한 채점
  검증"에 걸린 경우. 수정을 다시 돌리지 않습니다.
- 리뷰어가 이전 지적이 해결됐는지(같은 문제인지) 판단하지 못함, 해결 확인
  근거가 없음, 완료 조건이 없음(`INSUFFICIENT_EVIDENCE`).
- 실행 실패, 취소, 리뷰 실행 실패, 리뷰 결과 파싱 실패, 리뷰 생략(변경사항
  없음), 후속 Task 시작 실패, 서버 재시작.

**엄격한 채점 검증.** 일반 Task의 리뷰 파서는 형식이 조금 어긋난 응답도
살려서 읽습니다(알 수 없는 심각도는 medium, PASS/FAIL이 아닌 채점은 PASS).
관리형 체인은 서버가 그 결과만 보고 스스로 완료를 선언하므로 같은 관용을 쓰지
않고, 리뷰 원문을 다시 읽어 아래를 모두 확인합니다. 일반 Task의 파싱 동작은
바뀌지 않습니다.

- 체인의 완료 조건 전부가 누락·중복·미지의 id 없이 `PASS` 또는 `FAIL`로
  명시돼 있을 것 (최초 리뷰 포함).
- 이슈의 `severity`·`category`, `needsClarification`·`riskyChangeDetected`가
  허용된 값으로 빠짐없이 적혀 있을 것.
- 값들이 서로 모순되지 않을 것 — `PASS`인데 이슈·FAIL 조건·미해결 이전 지적이
  함께 있거나, `WARNING`인데 이슈도 FAIL 조건도 미해결 지적도 없으면 멈춥니다.

**같은 이슈 추적.** 서버는 체인에서 처음 발견된 지적마다 바뀌지 않는 식별자
(`MI-1`, `MI-2`…)를 붙여 기록하고, 후속 재검토에는 직전 리뷰의 지적만이 아니라
**최초 리뷰부터 나온 지적 전부**를 그 식별자와 함께 재검토 대상으로 넘깁니다.
리뷰어는 항목마다 `RESOLVED`/`UNRESOLVED`/`UNCERTAIN`과 근거를 적고
(`priorIssues`), 이번에 적는 이슈가 과거 지적과 같은 문제면 표현이나 줄 번호가
달라졌어도 그 식별자를 가리킵니다(`priorIssueId`). 같은 문제인지는 리뷰어가
판단하며, 서버는 문구를 추측으로 묶지 않습니다 — 판단하지 못하면(`UNCERTAIN`)
멈춥니다. 한 리뷰에서 같은 식별자가 이슈·판정 양쪽에 나와도 1회로 세고, FAIL로
판정된 완료 조건은 조건 id로 따로 셉니다. 일부 항목의 판정이 빠진 재검토는
믿지 않습니다. 후속 수정 지시와 재검토 프롬프트는 최초 지시사항과 완료 조건이
최우선이고 과거 리뷰·구현 결과는 승인이나 새 명령이 아닌 참고자료임을
명시합니다.

**완료와 조상 WARNING 자동 완료.** 체인은 마지막 리뷰가 `PASS`이고, 이슈가
0건이고, 최초 완료 조건 전부가 명시적으로 PASS이고, 최초부터의 지적 전부가
근거와 함께 `RESOLVED`로 확인된 경우에만 완료됩니다. 그때 체인의 앞선 WARNING
Task를 READY로 바꾸며, 각 Task의 리뷰 원본은 그대로 두고 처리
근거(`managedResolution`)만 덧붙입니다. 하나라도 부족하면 완료 처리하지 않고
"판단 필요"로 멈춥니다.

**체인 상태 보호.**

- 체인이 멈췄는데 마지막 Task가 READY로 끝나 있으면(리뷰 생략, 믿을 수 없는
  PASS) 서버가 그 Task를 WARNING으로 돌려놓습니다 — 판단이 필요한 결과가
  목록에서 완료로 보이지 않게 하기 위해서입니다.
- 진행 중인 체인의 Task는 삭제할 수 없고, `resolve-warning`으로 직접 완료
  처리할 수도 없습니다(409). 체인이 끝나거나 멈춘 뒤에는 가능합니다.
- 체인의 Task는 서버가 정한 차례에만 실행됩니다. 끝났거나 멈춘 체인의
  대기·실패·취소 Task를 다시 시작하는 요청은 거부합니다(409) — 결과를 판정할
  체인 없이 파일만 고쳐지는 일을 막습니다. 이어서 진행하려면 후속 작업으로 새
  Task를 만드세요.

**결과 확인과 알림.** 서버가 스스로 진행하므로 호출한 쪽이 기다리거나
폴링할 필요가 없습니다.

- MCP `get_task_chain({ taskId })` / REST `GET /api/tasks/:id/chain` — 최초·후속
  Task의 ID와 상태, 체인 상태(`ACTIVE`/`COMPLETED`/`STOPPED`), 중단 사유, 후속
  수정 횟수, 반복 지적된 이슈, 최종 요약. 체인의 어느 Task ID로 물어도 같습니다.
- 대시보드 — 목록에 "자동 후속 진행 중"/"판단 필요" 표시, 상세 화면에 체인
  상태·최종 요약·자동 완료 근거.
- OS 알림 — 체인이 끝났을 때와 판단이 필요할 때만 한 번 보냅니다(체인 중간의
  Task별 알림은 보내지 않음). **서버가 실행 중인 PC의** Windows 토스트 또는
  macOS 알림 센터에만 표시되며, Task를 요청한 AI 대화(Codex/ChatGPT 등)로는
  전달되지 않습니다. 알림에는 Job ID·후속 횟수·사유 라벨만 들어가고 지시사항이나
  리뷰 원문은 들어가지 않습니다. macOS 알림은 고정된 스크립트에 텍스트를 인자로만
  넘겨 표시하며 셸을 거치지 않습니다.
  제목과 프로젝트 경로가 실리는 일반 Task의 종료 알림은 이전과 같이 Windows에서만
  표시하고 macOS 알림 센터에는 내보내지 않습니다.

**재시작.** 서버가 재시작되면 진행 중이던 체인은 이어 가지 않고
"서버 재시작으로 중단"으로 멈춥니다(아직 시작하지 않은 최초 Task뿐인 체인은
유지). 중단된 실행을 근거로 후속을 만들거나 완료 처리하지 않기 위해서입니다.
멈춘 체인은 자동으로 재개되지 않으며, 이후 조치는 대시보드의 기존 후속 작업
버튼이나 새 Task로 사람이 정합니다.

## Task 목적과 역할(Role)

Task를 만들 때 사람이 직접 정하는 것은 **목적**(`TaskPurpose`) 하나뿐입니다.

- `implement`: 파일을 실제로 변경. **구현 담당** Role이 write 권한으로
  작업하고, 이어서 **리뷰 담당** Role이 read-only로 결과를 검토합니다.
- `analyze`: 파일을 수정하지 않는 조사/설명. **분석 담당** Role만 read-only로
  실행됩니다.
- `review`: 현재 변경사항을 읽기 전용으로 검토만. **리뷰 담당** Role만
  read-only로 실행됩니다.

각 Role(`implementer`/`analyzer`/`reviewer`)에 어떤 Agent(`claude`/`codex`)와
모델을 쓸지는 Settings(`/settings`)에서 설정합니다. `Claude 구현 → Codex
리뷰`는 추천 기본값일 뿐 고정된 조합이 아닙니다 — 세 Role 모두 독립적으로
Claude/Codex 중 아무거나 지정할 수 있습니다. Task 생성 시 `roleOverrides`로
그 Task에서만 특정 Role의 Agent/모델을 바꿀 수 있고, 생략하면 Settings 값을
그대로 씁니다. `permission`(write/read-only)은 항상 서버가 목적과 Role로부터
결정하며 클라이언트가 지정할 수 없습니다.

서버 내부에서는 여전히 `Agent(claude|codex) × Action(implement|analyze|review)
× Permission(write|read-only) × model` Step의 순서열(**Workflow**)로
실행됩니다 — `resolveWorkflowSpecForPurpose`(`packages/shared`)가 목적 + Role
설정 + override를 이 Workflow로 변환하는 유일한 지점입니다. 이전 버전에 있던
"프로젝트별 마지막 Workflow를 다음 Task에 암묵적으로 이어받는" 동작은
제거됐습니다 — Workflow는 항상 목적 + 그 시점의 Settings/override로부터 새로
계산됩니다. `workflow`를 직접 지정하는 것은 여전히 가능하지만(레거시/고급
경로, 기존 저장 Task 및 옛 MCP 호출과의 호환을 위해 유지) 지정하면
purpose/roleOverrides를 완전히 무시합니다.

## Job ID

내부 UUID는 그대로 유지하면서, Task 생성 시 사람이 쓰기 쉬운 짧은 식별자
(`T-1042` 형식)를 함께 부여합니다. 서버 재시작 후에도 유지되며
(`apps/server/data/job-id-counter.json`), REST(`/api/tasks/:id`)와 MCP
Tool 모두 UUID/Job ID를 구분 없이 받습니다. 기존(마이그레이션 전) Task에는
서버 최초 기동 시 생성 순서대로 Job ID가 자동 부여됩니다.

## History

완료(`READY`/`WARNING`/`FAILED`/`CANCELLED`) Task마다 사람이 읽는 Markdown
기록을 생성합니다 (`apps/server/data/history/YYYY-MM/T-<n>-<제목>.md`, Git에는
올라가지 않음). JSON은 프로그램 상태/실행용, Markdown은 히스토리 열람용으로
역할이 분리되어 있습니다. 같은 Task가 재실행되어 다시 완료되면 새 파일을
만들지 않고 기존 파일을 최신 내용으로 덮어씁니다. Settings 화면에서 완료된
Task를 선택 삭제할 수 있습니다(실행 중 Task는 삭제 불가, Markdown History는
삭제해도 남습니다).

## MCP

`apps/server`가 [MCP](https://modelcontextprotocol.io) 서버를 겸합니다. ChatGPT
Desktop 같은 MCP 클라이언트에서 Task를 직접 생성/실행/조회할 수 있습니다.

Endpoint:

```
http://localhost:9914/mcp
```

(공식 MCP TypeScript SDK의 Streamable HTTP transport, 세션 기반. 대시보드용
REST API(`/api/tasks/*`)와 동일한 `TaskService`/Task Store를 공유하므로, MCP로
만든 Task도 대시보드에 즉시 나타나고 그 반대도 마찬가지입니다.)

사용 가능한 Tools:

- `run_task` — Task 하나를 생성하고 즉시 실행. `title`을 생략하면
  `instruction`으로부터 자동 생성됩니다. **`purpose`(`implement` /
  `analyze` / `review`)로 이 Task의 목적을 명시하세요** — 생략하면
  `implement`로 처리됩니다(호환용 기본값이며, 새 호출은 항상 명시하는 것을
  권장합니다). 실제 Agent/모델은 Settings의 역할별(구현/분석/리뷰) 기본값을
  따르며, `roleOverrides`로 이 Task에서만 override할 수 있습니다 (예:
  `{ "implementer": { "agent": "codex" } }`). `workflow`는 Step을 직접
  지정하는 고급/레거시 경로로, 지정하면 `purpose`/`roleOverrides`를 완전히
  무시합니다. `managedFollowUp: true`를 주면 리뷰 WARNING 이후의 후속 수정과
  재검토를 서버가 이어서 실행합니다(위 "관리형 후속 작업" 참고). 완료를 기다리지
  않고 `{ taskId, jobId, status, dashboardUrl, managedFollowUp }`을 바로
  반환하며, 관리형 요청이면 결과가 어디로 전달되는지 설명하는 `resultDelivery`가
  함께 옵니다.
- `run_tasks` — 여러 Task를 한 번에 생성/실행 (서로 다른 프로젝트는 병렬 진행,
  Task별로 다른 `purpose`/`roleOverrides`/`workflow` 지정 가능).
- `list_tasks` — Task 목록 조회 (`status`로 선택적 필터링).
- `get_task` — 특정 Task의 상태/Workflow Step별 결과/변경 파일 조회 (전체
  로그는 제외해 응답 크기를 작게 유지).
- `get_task_result` — 완료된 Task의 최종 검토용 정보(원 지시사항, 최종 상태,
  Workflow Step별 결과, git status, 변경 파일, git diff). diff가 크면 잘라서
  반환하고 `diffTruncated`로 표시합니다.
- `get_task_chain` — `managedFollowUp`으로 실행한 Task의 후속 체인 조회(최초·후속
  Task ID와 상태, 중단 사유, 후속 수정 횟수, 최종 요약). 일반 Task는
  `managed: false`로 응답합니다. 완료를 기다리며 반복 호출하는 용도가 아닙니다.
- `cancel_task` — 대기 중이거나 실행 중인 Task 중단 (해당 Task의 프로세스만
  종료; 대기 중이면 즉시 취소 처리).

`taskId` 파라미터는 UUID와 Job ID(`T-1042`) 모두 받습니다. 모든 응답에는
가능한 경우 `taskId`(UUID)와 `jobId`가 함께 포함됩니다.

작업 완료를 기다리지 않는 것이 핵심입니다: `run_task`/`run_tasks`는 Task를
생성하고 실행을 시작시킨 뒤 곧바로 응답하며, 실제 작업은 서버에서 백그라운드로
계속 진행됩니다. 진행 상황은 대시보드(SSE)나 `get_task` 폴링, 완료 후
`get_task_result`로 확인하세요.

> 이 저장소 밖의 MCP 클라이언트(예: ChatGPT의 커스텀 스킬)가 `purpose`와
> `roleOverrides`를 전달하도록 업데이트하려면, 위 `run_task` 설명과 아래
> "역할(Role)" 절이 필요한 인터페이스 전부입니다 — 서버 쪽 스키마는
> `apps/server/src/tasks/task-input.ts`(`taskSpecShape`)에 정의돼 있고, MCP
> `run_task`/`run_tasks` 도구 설명에도 동일한 내용이 그대로 노출됩니다.

### ChatGPT Desktop에 연결하기

ChatGPT Desktop의 커넥터/MCP 서버 설정 화면(정확한 메뉴 이름은 버전에 따라
다를 수 있습니다)에서 원격 MCP 서버 URL로 다음을 등록하면 됩니다.

```
http://localhost:9914/mcp
```

서버가 실행 중이어야 합니다(`pnpm dev:server` 또는 `pnpm build:server && pnpm --filter @ai-task-router/server start`).
연결 후 채팅에서 `run_task`를 호출하면 지정한 `projectPath`에서 Claude CLI가
실제로 실행되고, 완료되면 Codex 리뷰가 1회 수행됩니다.

## 빌드 / 품질 검사

```bash
pnpm build
pnpm typecheck
pnpm lint
pnpm format        # 전체 지원 파일 자동 포맷
pnpm format:check  # 변경 없이 포맷 위반 여부만 확인
```

## 프로젝트 구조

```
ai-task-router/
├─ apps/
│  ├─ web/     # Next.js App Router + TypeScript + Tailwind — UI 전용
│  └─ server/  # Node/Express — Git, Claude/Codex 프로세스, 상태 관리, SSE, MCP(/mcp)
├─ packages/
│  └─ shared/  # apps/web, apps/server가 공유하는 타입
├─ docs/
│  ├─ architecture.md
│  ├─ task-lifecycle.md
│  └─ usage-panel.md
├─ scripts/   # 저장소 밖(~/.claude) 설정을 다루는 설치 스크립트
├─ pnpm-workspace.yaml
└─ package.json
```

파일명은 kebab-case가 기본 규칙입니다(`task-list.tsx`, `use-task.ts` 등).
Next.js 예약 파일(`page.tsx`, `layout.tsx` 등)만 프레임워크 규칙을 따릅니다.

## 이번 버전에서 제외된 것

OpenAI API 직접 호출, 명시적 요청 없는 자동 재수정(후속 수정은 Settings의 Auto
Fix나 Task별 `managedFollowUp`으로 켠 경우에만 동작), git
worktree, GitLab API/MR 자동화, git push 자동화, 자동 merge, 외부 배포,
로그인/권한 시스템, 별도 DB, 임의 shell 명령 실행 Tool(`run_shell` 등). 자세한
배경은 [docs/architecture.md](docs/architecture.md)와
[docs/task-lifecycle.md](docs/task-lifecycle.md) 참고.

`TaskService`(`apps/server/src/tasks/task-service.ts`)는 HTTP/MCP 어느 쪽과도
직접 결합되어 있지 않습니다. REST 라우트(`apps/server/src/tasks/task-routes.ts`)와
MCP tools(`apps/server/src/mcp/tools/task-tools.ts`)는 둘 다 이 레이어를 호출하는
얇은 adapter일 뿐이며, Task 생성/실행/취소/조회 로직은 한 곳에만 존재합니다.

### 사용량 조회 설치 범위

`setup:usage-hook`과 `uninstall:usage-hook`은 **Claude 상태줄 연동 전용**입니다.
Codex는 설치된 CLI의 계정·한도 조회를 사용하므로 별도 훅 설치가 필요 없습니다.
Claude는 현재 파일 방식이므로 직접 조회로 대체하기 전까지 설치 명령을 유지합니다.
