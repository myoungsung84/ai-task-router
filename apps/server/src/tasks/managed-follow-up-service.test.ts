import { testDataDir } from "./test-data-dir";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, it, mock } from "node:test";
import type { ManagedFollowUpChain, Task, WorkflowStep } from "@ai-task-router/shared";
import { managedChainNotifier, notifier, type NotifyPayload } from "../notifications/notifier";
import { workflowStepRunner } from "../runners/agent-runner";
import type { AgentRunOutcome } from "../runners/agent-types";
import { parseReviewJson, type ManagedReviewContext } from "../runners/review-prompt";
import { settingsService } from "../settings/settings-service";
import {
  CRITERIA,
  reviewRaw,
  type PriorIssueFixture,
  type ReviewFixture,
} from "./managed-follow-up-fixtures";
import { settleManagedTask, stopInterruptedManagedChains } from "./managed-follow-up-service";
import { recoverInterruptedTasks } from "./recover-interrupted";
import { taskService, TaskServiceError } from "./task-service";
import { taskStore } from "./task-store";

/**
 * 관리형 후속 작업의 서버 흐름 검증. Claude/Codex CLI는 한 번도 실행하지 않는다 —
 * 앞쪽 묶음은 Task 결과를 저장소에 직접 써 넣고, 뒤쪽 묶음은 실행기에 합성 Step 실행기를
 * 끼워 실제 실행 경로(상태 전이, 알림, 후속 시작)를 그대로 태운다.
 */

taskStore.init();

const ROOT_INSTRUCTION = "최초 지시사항: 합성 기능을 구현한다. 범위 밖 파일은 건드리지 않는다.";
const ISSUE_A = { file: "src/a.ts", message: "null 처리가 빠졌다" };
const ISSUE_B = { file: "src/b.ts", message: "오류를 삼킨다" };

/** 관리형 체인 알림(최종 결과·판단 필요). */
let notifications: NotifyPayload[] = [];
/** 일반 Task 종료 알림. 제목과 경로가 실리는 쪽이다. */
let taskNotifications: NotifyPayload[] = [];
let startedTaskIds: string[] = [];

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ai-task-router-project-"));
}

function createRoot(projectPath = tempDir()): Task {
  return taskService.createTask({
    projectPath,
    instruction: ROOT_INSTRUCTION,
    purpose: "implement",
    managedFollowUp: true,
    acceptanceCriteria: CRITERIA,
  });
}

function requireTask(id: string): Task {
  const task = taskStore.get(id);
  assert.ok(task, `Task가 저장소에 없습니다: ${id}`);
  return task;
}

function chainOf(rootId: string): ManagedFollowUpChain {
  const chain = requireTask(rootId).managedFollowUp?.chain;
  assert.ok(chain, "체인 상태가 최초 Task에 없습니다.");
  return chain;
}

function latestOf(rootId: string): Task {
  return requireTask(chainOf(rootId).taskIds.at(-1) ?? "");
}

/** 실행기와 같은 일반 파서로 읽은 Step 결과. `priorIssues`는 리뷰어가 전달받은 재검토 대상이다. */
function reviewOf(fixture: ReviewFixture, priorIssues: PriorIssueFixture[] = []) {
  const parsed = parseReviewJson(reviewRaw(fixture, priorIssues));
  assert.ok(parsed.ok);
  return parsed.review;
}

/** 이 Task의 리뷰어가 재검토 대상으로 전달받았을 과거 지적. */
function priorIssuesFor(task: Task): PriorIssueFixture[] {
  const rootId = task.managedFollowUp?.rootTaskId;
  return rootId ? (taskStore.get(rootId)?.managedFollowUp?.chain?.issueOccurrences ?? []) : [];
}

/** 실행기가 남겼을 결과를 저장소에 직접 써 넣는다. */
function finishWithReview(taskId: string, fixture: ReviewFixture): void {
  const task = requireTask(taskId);
  const review = reviewOf(fixture, priorIssuesFor(task));
  taskStore.update(taskId, {
    status: review.result === "PASS" ? "READY" : "WARNING",
    completedAt: "2026-01-01T00:00:00.000Z",
    workflow: {
      steps: task.workflow.steps.map((step) => ({
        ...step,
        status: "SUCCESS" as const,
        result:
          step.action === "review"
            ? { exitCode: 0, success: true, summary: null, review }
            : { exitCode: 0, success: true, summary: "구현을 마쳤다", review: null },
      })),
    },
  });
}

/** 체인의 마지막 Task를 주어진 리뷰로 끝내고 서버 판정을 돌린다. */
async function settleLatest(rootId: string, fixture: ReviewFixture): Promise<Task> {
  const latest = latestOf(rootId);
  finishWithReview(latest.id, fixture);
  await settleManagedTask(latest.id);
  return requireTask(latest.id);
}

function warning(issues: ReviewFixture["issues"]): ReviewFixture {
  return { result: "WARNING", issues };
}

beforeEach(() => {
  mock.restoreAll();
  notifications = [];
  taskNotifications = [];
  startedTaskIds = [];
  mock.method(managedChainNotifier, "notify", (payload: NotifyPayload) => {
    notifications.push(payload);
  });
  mock.method(notifier, "notify", (payload: NotifyPayload) => {
    taskNotifications.push(payload);
  });
});

/**
 * CLI도 git도 쓰지 않는 묶음용: 후속 Task의 시작 요청만 기록한다. 시작 실패를 흉내 낼 때는
 * `mock.method`를 한 번 더 걸지 않고 `startTaskFails`를 켠다 — 같은 메서드에 mock을 겹쳐 걸면
 * `restoreAll`이 원본이 아니라 앞선 mock을 되돌려 놓아 뒤 테스트까지 가짜 시작을 쓰게 된다.
 */
let startTaskFails = false;

function recordStartsInsteadOfRunning(): void {
  startTaskFails = false;
  mock.method(taskService, "startTask", (id: string) => {
    if (startTaskFails) {
      return Promise.reject(
        new TaskServiceError("동일한 프로젝트 경로에서 이미 실행 중입니다.", 409),
      );
    }
    startedTaskIds.push(id);
    return Promise.resolve(requireTask(id));
  });
}

describe("managedFollowUp 요청 검증", () => {
  it("명시적 요청이 없는 Task에는 체인 표식을 만들지 않는다", () => {
    const task = taskService.createTask({
      projectPath: tempDir(),
      instruction: "일반 작업",
      purpose: "implement",
    });

    assert.equal("managedFollowUp" in task, false);
    assert.equal(taskService.getTaskChain(task.id).managed, false);
  });

  it("implement 기본 워크플로 요청은 쓰기 구현과 읽기 리뷰로 체인을 시작한다", () => {
    const root = createRoot();

    assert.deepEqual(
      root.workflow.steps.map((s) => [s.action, s.permission]),
      [
        ["implement", "write"],
        ["review", "read-only"],
      ],
    );
    assert.deepEqual(root.managedFollowUp?.rootTaskId, root.id);
    assert.equal(chainOf(root.id).status, "ACTIVE");
  });

  it("분석·리뷰 목적, purpose 생략, 직접 지정한 workflow, 외부 지정 연결을 거부한다", () => {
    const base = { projectPath: tempDir(), instruction: "작업", managedFollowUp: true };
    const rejected = [
      { ...base, purpose: "analyze" as const },
      { ...base, purpose: "review" as const },
      { ...base },
      {
        ...base,
        purpose: "implement" as const,
        workflow: {
          steps: [
            { agent: "claude" as const, action: "analyze" as const, permission: "write" as const },
          ],
        },
      },
      { ...base, purpose: "implement" as const, parentTaskId: "T-1" },
      { ...base, purpose: "implement" as const, linkKind: "fix_and_rereview" as const },
    ];
    const before = taskStore.list().length;

    for (const input of rejected) {
      assert.throws(() => taskService.createTask(input), TaskServiceError);
    }
    assert.equal(taskStore.list().length, before);
  });
});

describe("settleManagedTask — 후속 수정과 재검토", () => {
  beforeEach(recordStartsInsteadOfRunning);

  it("전역 autoFixEnabled가 꺼져 있어도 WARNING이면 후속 Task를 만들어 시작한다", async () => {
    assert.equal(settingsService.get().autoFixEnabled, false);
    const root = createRoot();

    await settleLatest(root.id, warning([ISSUE_A]));

    const followUp = latestOf(root.id);
    assert.notEqual(followUp.id, root.id);
    assert.deepEqual(startedTaskIds, [followUp.id]);
    assert.equal(followUp.parentTaskId, root.id);
    assert.equal(followUp.linkKind, "fix_and_rereview");
    assert.deepEqual(followUp.managedFollowUp, {
      rootTaskId: root.id,
      iteration: 1,
      chain: null,
    });
    assert.equal(requireTask(root.id).status, "WARNING");
    assert.deepEqual(notifications, []);
  });

  it("후속 Task는 최초 지시·완료 조건·역할을 유지하고 브랜치 조작을 요청하지 않는다", async () => {
    const root = taskService.createTask({
      projectPath: tempDir(),
      instruction: ROOT_INSTRUCTION,
      purpose: "implement",
      managedFollowUp: true,
      acceptanceCriteria: CRITERIA,
      branch: "feature/synthetic",
      baseBranch: "main",
      roleOverrides: { implementer: { agent: "codex", model: "synthetic-model" } },
    });

    await settleLatest(root.id, warning([ISSUE_A]));
    await settleLatest(root.id, warning([ISSUE_B]));

    const second = latestOf(root.id);
    assert.equal(second.managedFollowUp?.iteration, 2);
    assert.ok(second.instruction.includes(ROOT_INSTRUCTION));
    assert.equal(second.instruction.split(ROOT_INSTRUCTION).length - 1, 1);
    assert.ok(second.instruction.includes(ISSUE_B.message));
    assert.match(second.instruction, /Git 상태를 바꾸는 조작을 하지 마라/);
    assert.deepEqual(second.acceptanceCriteria, CRITERIA);
    assert.deepEqual(
      second.workflow.steps.map((s) => [s.agent, s.action, s.permission, s.model]),
      root.workflow.steps.map((s) => [s.agent, s.action, s.permission, s.model]),
    );
    assert.equal(second.branch, null);
    assert.equal(second.baseBranch, null);
  });

  it("같은 종료 신호가 여러 번 들어와도 후속 Task는 하나만 만든다", async () => {
    const root = createRoot();
    finishWithReview(root.id, warning([ISSUE_A]));

    await Promise.all([settleManagedTask(root.id), settleManagedTask(root.id)]);
    await settleManagedTask(root.id);

    assert.equal(chainOf(root.id).taskIds.length, 2);
    assert.equal(startedTaskIds.length, 1);
    assert.equal(taskStore.list().filter((t) => t.parentTaskId === root.id).length, 1);
  });

  it("전역 maxReviewLoops(2)를 넘어 같은 이슈 4번째 발견까지 이어 간 뒤 사유와 함께 멈춘다", async () => {
    assert.equal(settingsService.get().maxReviewLoops, 2);
    const root = createRoot();

    for (let review = 1; review <= 4; review++) {
      await settleLatest(root.id, warning([ISSUE_A, { file: "src/x.ts", message: `${review}` }]));
    }

    const chain = chainOf(root.id);
    assert.equal(chain.taskIds.length, 4);
    assert.equal(chain.status, "STOPPED");
    assert.equal(chain.stopReason, "REPEATED_ISSUE");
    assert.match(chain.stopDetail ?? "", /src\/a\.ts/);
    assert.equal(latestOf(root.id).status, "WARNING");
    assert.deepEqual(
      notifications.map((n) => n.title),
      ["[ai-task-router] ⚠ 판단 필요"],
    );
  });

  it("보안 HIGH 이슈가 나오면 후속 Task를 만들지 않고 멈춘다", async () => {
    const root = createRoot();

    await settleLatest(
      root.id,
      warning([{ file: "src/a.ts", message: "토큰 노출", severity: "high", category: "SECURITY" }]),
    );

    assert.equal(chainOf(root.id).stopReason, "SECURITY_BLOCKING");
    assert.deepEqual(startedTaskIds, []);
  });

  it("후속 Task를 시작하지 못하면 체인을 멈추고 대기 중인 후속 Task를 취소한다", async () => {
    const root = createRoot();
    startTaskFails = true;

    await settleLatest(root.id, warning([ISSUE_A]));

    const chain = chainOf(root.id);
    assert.equal(chain.status, "STOPPED");
    assert.equal(chain.stopReason, "START_FAILED");
    assert.equal(latestOf(root.id).status, "CANCELLED");
    assert.equal(notifications.length, 1);
  });

  it("브랜치가 최초 실행 때와 달라졌으면 후속 Task를 만들지 않는다", async () => {
    const root = createRoot();
    taskStore.update(root.id, {
      gitInfo: {
        originalBranch: "main",
        requestedBaseBranch: null,
        requestedBranch: null,
        resolvedBranch: "feature/synthetic",
        branchCreated: false,
        hadUncommittedChangesBeforeStart: false,
      },
    });

    await settleLatest(root.id, warning([ISSUE_A]));

    assert.equal(chainOf(root.id).stopReason, "BRANCH_CHANGED");
    assert.equal(chainOf(root.id).taskIds.length, 1);
  });
});

describe("settleManagedTask — 조상 WARNING 자동 완료", () => {
  beforeEach(recordStartsInsteadOfRunning);

  it("최종 재리뷰 PASS와 완료 조건 근거가 있으면 조상 WARNING을 READY로 바꾸고 원본을 남긴다", async () => {
    const root = createRoot();
    const rootAfter = await settleLatest(root.id, warning([ISSUE_A]));
    const firstFollowUp = await settleLatest(root.id, warning([ISSUE_B]));
    const rootReviewBefore = rootAfter.workflow.steps.at(-1)?.result?.review;

    const final = await settleLatest(root.id, { result: "PASS" });

    const chain = chainOf(root.id);
    assert.equal(chain.status, "COMPLETED");
    assert.deepEqual(chain.resolvedTaskIds, [root.id, firstFollowUp.id]);
    assert.match(chain.finalSummary ?? "", /후속 수정 2회/);
    for (const id of [root.id, firstFollowUp.id]) {
      const resolved = requireTask(id);
      assert.equal(resolved.status, "READY");
      assert.equal(resolved.managedResolution?.resolvedByTaskId, final.id);
      assert.match(resolved.managedResolution?.evidence ?? "", /완료 조건 2건 모두 PASS/);
    }
    const rootReviewAfter = requireTask(root.id).workflow.steps.at(-1)?.result?.review;
    assert.deepEqual(rootReviewAfter, rootReviewBefore);
    assert.equal(rootReviewAfter?.result, "WARNING");
    assert.deepEqual(
      notifications.map((n) => n.title),
      ["[ai-task-router] ✅ 자동 후속 완료"],
    );
  });

  it("자동 완료 결과가 task.json에도 그대로 저장된다", async () => {
    const root = createRoot();
    await settleLatest(root.id, warning([ISSUE_A]));
    await settleLatest(root.id, { result: "PASS" });

    const stored = JSON.parse(
      fs.readFileSync(path.join(testDataDir, "tasks", root.id, "task.json"), "utf8"),
    ) as Task;

    assert.equal(stored.status, "READY");
    assert.equal(stored.managedFollowUp?.chain?.status, "COMPLETED");
    assert.ok(stored.managedResolution);
  });

  it("근거가 부족한 PASS는 조상을 완료하지 않고 판단을 요청한다", async () => {
    const root = createRoot();
    await settleLatest(root.id, warning([ISSUE_A]));

    await settleLatest(root.id, { result: "PASS", gradedCriteria: ["AC-1"] });

    assert.equal(chainOf(root.id).stopReason, "REVIEW_INCONSISTENT");
    assert.equal(requireTask(root.id).status, "WARNING");
    assert.equal(requireTask(root.id).managedResolution, undefined);
  });

  it("후속 Task가 실패·취소되거나 리뷰가 생략되면 조상을 완료하지 않는다", async () => {
    const endings: { patch: Partial<Task>; reason: string }[] = [
      { patch: { status: "FAILED", error: "합성 실패" }, reason: "EXECUTION_FAILED" },
      { patch: { status: "CANCELLED" }, reason: "CANCELLED" },
      { patch: { status: "READY" }, reason: "REVIEW_SKIPPED" },
    ];

    for (const ending of endings) {
      const root = createRoot();
      await settleLatest(root.id, warning([ISSUE_A]));
      const followUp = latestOf(root.id);
      taskStore.update(followUp.id, ending.patch);

      await settleManagedTask(followUp.id);

      assert.equal(chainOf(root.id).stopReason, ending.reason);
      assert.equal(requireTask(root.id).status, "WARNING");
      assert.notEqual(requireTask(followUp.id).status, "READY");
    }
  });

  it("클라이언트가 parentTaskId로 이어 붙인 PASS Task는 체인의 WARNING을 완료하지 못한다", async () => {
    const root = createRoot();
    finishWithReview(root.id, warning([ISSUE_A]));
    const forged = taskService.createTask({
      projectPath: root.projectPath,
      instruction: "외부에서 만든 후속",
      purpose: "implement",
      parentTaskId: root.id,
      linkKind: "fix_and_rereview",
      acceptanceCriteria: CRITERIA,
    });
    finishWithReview(forged.id, { result: "PASS" });

    await settleManagedTask(forged.id);

    assert.equal(requireTask(root.id).status, "WARNING");
    assert.equal(chainOf(root.id).status, "ACTIVE");
    assert.deepEqual(chainOf(root.id).taskIds, [root.id]);
  });
});

describe("체인 상태 보호", () => {
  beforeEach(recordStartsInsteadOfRunning);

  it("진행 중인 체인의 Task는 삭제할 수 없고 체인이 끝나면 삭제할 수 있다", async () => {
    const root = createRoot();
    await settleLatest(root.id, warning([ISSUE_A]));

    assert.throws(() => taskService.deleteTask(root.id), TaskServiceError);

    await settleLatest(root.id, { result: "PASS" });
    taskService.deleteTask(root.id);
    assert.equal(taskStore.get(root.id), undefined);
  });

  it("대기 중인 후속 Task를 취소하면 체인이 멈춘다", async () => {
    const root = createRoot();
    await settleLatest(root.id, warning([ISSUE_A]));

    taskService.cancelTask(latestOf(root.id).id);
    await settleManagedTask(latestOf(root.id).id);

    assert.equal(chainOf(root.id).stopReason, "CANCELLED");
  });

  it("재시작 시 진행 중이던 체인은 멈추고 시작 전인 체인은 그대로 둔다", async () => {
    const waiting = createRoot();
    const interrupted = createRoot();
    await settleLatest(interrupted.id, warning([ISSUE_A]));
    taskStore.update(latestOf(interrupted.id).id, { status: "RUNNING" });
    notifications = [];

    recoverInterruptedTasks();
    const stopped = stopInterruptedManagedChains();

    assert.ok(stopped.includes(requireTask(interrupted.id).jobId));
    assert.equal(chainOf(interrupted.id).stopReason, "SERVER_RESTARTED");
    assert.equal(latestOf(interrupted.id).status, "FAILED");
    assert.equal(requireTask(interrupted.id).status, "WARNING");
    assert.equal(chainOf(waiting.id).status, "ACTIVE");
    assert.deepEqual(stopInterruptedManagedChains(), []);
  });

  it("멈춘 체인의 Task가 나중에 PASS로 끝나도 조상을 완료하지 않는다", async () => {
    const root = createRoot();
    await settleLatest(root.id, warning([ISSUE_A]));
    taskService.cancelTask(latestOf(root.id).id);
    await settleManagedTask(latestOf(root.id).id);

    await settleLatest(root.id, { result: "PASS" });

    assert.equal(chainOf(root.id).status, "STOPPED");
    assert.equal(requireTask(root.id).status, "WARNING");
  });
});

describe("판단 필요로 멈춘 체인이 완료처럼 보이지 않게 한다", () => {
  beforeEach(recordStartsInsteadOfRunning);

  it("최초 리뷰가 PASS와 이슈를 함께 적으면 완료하지 않고 최초 Task를 확인 필요로 돌린다", async () => {
    const root = createRoot();

    const settled = await settleLatest(root.id, { result: "PASS", issues: [ISSUE_A] });

    const chain = chainOf(root.id);
    assert.equal(chain.status, "STOPPED");
    assert.equal(chain.stopReason, "REVIEW_INCONSISTENT");
    assert.equal(chain.taskIds.length, 1);
    assert.deepEqual(startedTaskIds, []);
    assert.equal(settled.status, "WARNING");
    assert.equal(settled.managedResolution, undefined);
    assert.equal(settled.workflow.steps.at(-1)?.result?.review?.result, "PASS");
    assert.ok(settled.logs.some((log) => log.text.includes("확인 필요 상태로 표시")));
    assert.deepEqual(
      notifications.map((n) => n.title),
      ["[ai-task-router] ⚠ 판단 필요"],
    );
  });

  it("완료 조건 채점이 빠졌거나 PASS/FAIL이 아닌 최초 PASS도 READY로 남지 않는다", async () => {
    const fixtures: ReviewFixture[] = [
      { result: "PASS", gradedCriteria: ["AC-1"] },
      {
        result: "PASS",
        override: {
          acceptanceCriteria: [
            { id: "AC-1", text: "AC-1", result: "PASS", reason: null },
            { id: "AC-2", text: "AC-2", result: "OTHER", reason: null },
          ],
        },
      },
    ];

    for (const fixture of fixtures) {
      const root = createRoot();

      const settled = await settleLatest(root.id, fixture);

      assert.equal(chainOf(root.id).stopReason, "REVIEW_INCONSISTENT");
      assert.equal(settled.status, "WARNING");
    }
  });

  it("리뷰가 생략돼 멈춘 체인에는 READY로 보이는 Task가 남지 않는다", async () => {
    const root = createRoot();
    await settleLatest(root.id, warning([ISSUE_A]));
    const followUp = latestOf(root.id);
    taskStore.update(followUp.id, { status: "READY", completedAt: "2026-01-01T00:00:00.000Z" });

    await settleManagedTask(followUp.id);

    const view = taskService.getTaskChain(root.id);
    assert.equal(view.stopReason, "REVIEW_SKIPPED");
    assert.equal(view.needsDecision, true);
    assert.deepEqual(
      view.tasks.map((member) => member.status),
      ["WARNING", "WARNING"],
    );
  });

  it("진행 중인 체인의 선행 WARNING은 수동 완료 처리할 수 없고, 체인이 멈춘 뒤에는 할 수 있다", async () => {
    const root = createRoot();
    await settleLatest(root.id, warning([ISSUE_A]));

    assert.throws(
      () => taskService.resolveWarning(root.id),
      (err: unknown) => err instanceof TaskServiceError && err.statusCode === 409,
    );
    assert.equal(requireTask(root.id).status, "WARNING");

    taskService.cancelTask(latestOf(root.id).id);
    await settleManagedTask(latestOf(root.id).id);

    assert.equal(chainOf(root.id).status, "STOPPED");
    assert.equal(taskService.resolveWarning(root.id).status, "READY");
  });
});

describe("resolveWarning — 리뷰 결과 판정", () => {
  it("구조화하지 못한 리뷰는 수동 완료 처리도 거부한다", () => {
    const task = taskService.createTask({
      projectPath: tempDir(),
      instruction: "일반 작업",
      purpose: "implement",
    });
    taskStore.update(task.id, {
      status: "WARNING",
      workflow: {
        steps: task.workflow.steps.map((step) => ({
          ...step,
          status: "SUCCESS" as const,
          result: {
            exitCode: 0,
            success: true,
            summary: null,
            review:
              step.action === "review"
                ? { result: "WARNING" as const, issues: [], raw: "문제 없어 보입니다" }
                : null,
          },
        })),
      },
    });

    assert.throws(() => taskService.resolveWarning(task.id), TaskServiceError);
    assert.equal(requireTask(task.id).status, "WARNING");
  });

  it("정상적으로 파싱되는 WARNING 리뷰는 기존처럼 완료 처리한다", () => {
    const task = taskService.createTask({
      projectPath: tempDir(),
      instruction: "일반 작업",
      purpose: "implement",
    });
    finishWithReview(task.id, warning([ISSUE_A]));

    assert.equal(taskService.resolveWarning(task.id).status, "READY");
  });
});

// ---------------------------------------------------------------------------
// 실행기 경로: 임시 git 저장소 + 합성 Step 실행기
// ---------------------------------------------------------------------------

function gitProject(): string {
  const dir = tempDir();
  execFileSync("git", ["init", "--quiet"], { cwd: dir });
  return dir;
}

function outcome(patch: Partial<AgentRunOutcome>): AgentRunOutcome {
  return {
    exitCode: 0,
    success: true,
    cancelled: false,
    summary: null,
    review: null,
    failure: null,
    ...patch,
  };
}

/** 구현 Step은 파일을 하나 고치고, 리뷰 Step은 준비된 응답을 차례로 돌려준다. */
function runScriptedSteps(reviews: ReviewFixture[]): {
  instructions: string[];
  reviewContexts: (ManagedReviewContext | null)[];
} {
  const instructions: string[] = [];
  const reviewContexts: (ManagedReviewContext | null)[] = [];
  let reviewIndex = 0;
  mock.method(
    workflowStepRunner,
    "run",
    (
      step: Pick<WorkflowStep, "action">,
      instruction: string,
      _title: string,
      cwd: string,
      ...rest: unknown[]
    ) => {
      if (step.action !== "review") {
        instructions.push(instruction);
        fs.writeFileSync(path.join(cwd, "change.txt"), `${String(instructions.length)}\n`);
        return {
          handle: { pid: undefined, cancel: () => {} },
          result: Promise.resolve(outcome({ summary: "구현을 마쳤다" })),
        };
      }
      const fixture = reviews[reviewIndex];
      reviewIndex += 1;
      assert.ok(fixture, "준비한 리뷰보다 많은 리뷰가 실행됐습니다.");
      // 실행기가 리뷰 Step에 넘긴 마지막 인자 — 합성 리뷰어는 여기 실린 지적만 재검토한다.
      const context = (rest[4] ?? null) as ManagedReviewContext | null;
      reviewContexts.push(context);
      return {
        handle: { pid: undefined, cancel: () => {} },
        result: Promise.resolve(outcome({ review: reviewOf(fixture, context?.priorIssues) })),
      };
    },
  );
  return { instructions, reviewContexts };
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("기다린 상태에 도달하지 못했습니다.");
}

describe("실행기 경로의 관리형 체인", () => {
  it("WARNING → 후속 수정 → 재검토 PASS까지 서버가 이어 가고 최종 알림만 보낸다", async () => {
    settingsService.updateAutoFix({ autoFixEnabled: true, maxReviewLoops: 1 });
    const { instructions, reviewContexts } = runScriptedSteps([
      warning([ISSUE_A]),
      warning([ISSUE_B]),
      { result: "PASS" },
    ]);
    const root = createRoot(gitProject());
    const tasksBefore = taskStore.list().length;

    await taskService.startTask(root.id);
    await waitFor(() => chainOf(root.id).status !== "ACTIVE");

    const chain = chainOf(root.id);
    assert.equal(chain.status, "COMPLETED");
    assert.equal(chain.taskIds.length, 3);
    // 전역 Auto Fix가 켜져 있어도 같은 WARNING에 후속 Task가 이중으로 생기지 않는다.
    assert.equal(taskStore.list().length, tasksBefore + 2);
    assert.deepEqual(
      chain.taskIds.map((id) => requireTask(id).status),
      ["READY", "READY", "READY"],
    );
    assert.equal(instructions.length, 3);
    assert.ok(instructions.slice(1).every((text) => text.includes(ROOT_INSTRUCTION)));
    assert.deepEqual(
      notifications.map((n) => n.title),
      ["[ai-task-router] ✅ 자동 후속 완료"],
    );
    const notified = notifications.map((n) => `${n.title} ${n.message}`).join(" ");
    assert.equal(notified.includes(ROOT_INSTRUCTION), false);
    assert.equal(notified.includes(ISSUE_A.message), false);
    assert.deepEqual(taskNotifications, []);
    // 최초 리뷰는 일반 리뷰 그대로, 후속 재검토는 최초부터의 지적 전부를 식별자와 함께 받는다.
    assert.deepEqual(
      reviewContexts.map((context) => context?.priorIssues.map((issue) => issue.id) ?? null),
      [null, ["MI-1"], ["MI-1", "MI-2"]],
    );

    const view = taskService.getTaskChain(chain.taskIds[1] ?? "");
    assert.equal(view.managed, true);
    assert.equal(view.rootTaskId, root.id);
    assert.equal(view.needsDecision, false);
    assert.equal(view.iterationCount, 2);
    assert.deepEqual(
      view.tasks.map((t) => [t.role, t.iteration, t.reviewResult, t.autoResolved]),
      [
        ["ROOT", 0, "WARNING", true],
        ["FOLLOW_UP", 1, "WARNING", true],
        ["FOLLOW_UP", 2, "PASS", false],
      ],
    );
    settingsService.updateAutoFix({ autoFixEnabled: false, maxReviewLoops: 2 });
  });

  it("일반 Task는 기존처럼 Task마다 알리고 후속 Task를 만들지 않는다", async () => {
    runScriptedSteps([warning([ISSUE_A])]);
    const task = taskService.createTask({
      projectPath: gitProject(),
      instruction: "일반 작업",
      purpose: "implement",
    });
    const tasksBefore = taskStore.list().length;

    await taskService.startTask(task.id);
    await waitFor(() => requireTask(task.id).status === "WARNING");
    await waitFor(() => taskNotifications.length > 0);

    assert.deepEqual(
      taskNotifications.map((n) => n.title),
      ["[ai-task-router] ⚠ WARNING"],
    );
    assert.deepEqual(notifications, []);
    assert.equal(taskStore.list().length, tasksBefore);
  });

  it("실행 중인 체인 Task를 취소하면 후속 없이 멈추고 판단 필요를 한 번 알린다", async () => {
    let stepStarted = false;
    mock.method(workflowStepRunner, "run", () => {
      let finish: (value: AgentRunOutcome) => void = () => {};
      const result = new Promise<AgentRunOutcome>((resolve) => {
        finish = resolve;
      });
      stepStarted = true;
      return {
        handle: {
          pid: undefined,
          cancel: () => finish(outcome({ success: false, cancelled: true })),
        },
        result,
      };
    });
    const root = createRoot(gitProject());

    await taskService.startTask(root.id);
    await waitFor(() => stepStarted);
    taskService.cancelTask(root.id);
    await waitFor(() => chainOf(root.id).status !== "ACTIVE");

    assert.equal(requireTask(root.id).status, "CANCELLED");
    assert.equal(chainOf(root.id).stopReason, "CANCELLED");
    assert.equal(chainOf(root.id).taskIds.length, 1);
    assert.deepEqual(
      notifications.map((n) => n.title),
      ["[ai-task-router] ⚠ 판단 필요"],
    );
  });
});

describe("startTask — 시작 경쟁", () => {
  function plainTask(projectPath: string): Task {
    return taskService.createTask({ projectPath, instruction: "일반 작업", purpose: "implement" });
  }

  function conflictCount(results: PromiseSettledResult<Task>[]): number {
    return results.filter(
      (r) =>
        r.status === "rejected" &&
        r.reason instanceof TaskServiceError &&
        r.reason.statusCode === 409,
    ).length;
  }

  it("같은 Task의 시작 요청이 동시에 들어와도 한 번만 실행한다", async () => {
    const { instructions } = runScriptedSteps([warning([ISSUE_A])]);
    const task = plainTask(gitProject());

    const results = await Promise.allSettled([
      taskService.startTask(task.id),
      taskService.startTask(task.id),
    ]);
    await waitFor(() => requireTask(task.id).status === "WARNING");

    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(conflictCount(results), 1);
    assert.equal(instructions.length, 1);
  });

  it("같은 프로젝트의 서로 다른 Task가 동시에 시작되면 하나만 실행하고 나머지는 대기로 남는다", async () => {
    const { instructions } = runScriptedSteps([warning([ISSUE_A])]);
    const project = gitProject();
    const tasks = [plainTask(project), plainTask(project)];

    const results = await Promise.allSettled(tasks.map((t) => taskService.startTask(t.id)));
    await waitFor(() => tasks.some((t) => requireTask(t.id).status === "WARNING"));

    assert.equal(conflictCount(results), 1);
    assert.equal(instructions.length, 1);
    assert.deepEqual(tasks.map((t) => requireTask(t.id).status).sort(), ["QUEUED", "WARNING"]);
  });

  it("시작을 준비하는 사이 취소된 Task는 실행하지 않는다", async () => {
    const { instructions } = runScriptedSteps([]);
    const task = plainTask(gitProject());

    const starting = taskService.startTask(task.id);
    taskService.cancelTask(task.id);

    await assert.rejects(
      starting,
      (err: unknown) => err instanceof TaskServiceError && err.statusCode === 409,
    );
    assert.equal(requireTask(task.id).status, "CANCELLED");
    assert.equal(taskService._debugActiveRunCount(), 0);
    assert.equal(instructions.length, 0);
  });
});

describe("startTask — 관리형 체인 밖에서의 쓰기 실행 차단", () => {
  async function assertBlocked(taskId: string, message: RegExp): Promise<void> {
    await assert.rejects(
      taskService.startTask(taskId),
      (err: unknown) =>
        err instanceof TaskServiceError && err.statusCode === 409 && message.test(err.message),
    );
  }

  it("멈춘 체인의 대기·실패·취소 Task는 수동으로 다시 시작할 수 없다", async () => {
    const { instructions } = runScriptedSteps([]);
    const root = createRoot(gitProject());
    finishWithReview(root.id, warning([ISSUE_A]));
    // 후속 Task의 시작만 실패하게 해 체인을 멈춘다: 대기 중이던 후속 Task가 남는다.
    const start = mock.method(taskService, "startTask", () =>
      Promise.reject(new TaskServiceError("합성 시작 실패", 409)),
    );
    await settleManagedTask(root.id);
    start.mock.restore();
    const followUp = latestOf(root.id);
    assert.equal(chainOf(root.id).stopReason, "START_FAILED");

    for (const status of ["CANCELLED", "FAILED", "QUEUED"] as const) {
      taskStore.update(followUp.id, { status });

      await assertBlocked(followUp.id, /이미 끝났거나 멈춘/);

      assert.equal(requireTask(followUp.id).status, status);
    }
    taskStore.update(root.id, { status: "FAILED" });
    await assertBlocked(root.id, /이미 끝났거나 멈춘/);

    assert.equal(instructions.length, 0);
    assert.equal(taskService._debugActiveRunCount(), 0);
    assert.equal(chainOf(root.id).status, "STOPPED");
  });

  it("진행 중인 체인에서도 이미 판정이 끝난 Task는 다시 시작할 수 없다", async () => {
    const { instructions } = runScriptedSteps([]);
    const root = createRoot(gitProject());
    finishWithReview(root.id, warning([ISSUE_A]));
    const start = mock.method(taskService, "startTask", (id: string) =>
      Promise.resolve(requireTask(id)),
    );
    await settleManagedTask(root.id);
    start.mock.restore();
    assert.equal(chainOf(root.id).status, "ACTIVE");
    taskStore.update(root.id, { status: "FAILED" });

    await assertBlocked(root.id, /서버가 정한 순서/);

    assert.equal(instructions.length, 0);
  });

  it("체인의 다음 차례로 대기 중인 Task와 일반 Task의 재시작은 그대로 허용한다", async () => {
    const { instructions } = runScriptedSteps([{ result: "PASS" }, warning([ISSUE_A])]);
    const root = createRoot(gitProject());
    const plain = taskService.createTask({
      projectPath: gitProject(),
      instruction: "일반 작업",
      purpose: "implement",
    });
    taskStore.update(plain.id, { status: "FAILED" });

    await taskService.startTask(root.id);
    await waitFor(() => chainOf(root.id).status === "COMPLETED");
    await taskService.startTask(plain.id);
    await waitFor(() => requireTask(plain.id).status === "WARNING");

    assert.equal(instructions.length, 2);
  });
});
