import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ManagedFollowUpChain, Task, TaskStatus } from "@ai-task-router/shared";
import { parseReviewJson } from "../runners/review-prompt";
import { CRITERIA, reviewRaw, type ReviewFixture } from "./managed-follow-up-fixtures";
import { buildManagedFollowUpInstruction } from "./follow-up-builder";
import {
  buildTaskChainView,
  createManagedChain,
  decideManagedNextStep,
  managedReviewContextOf,
  type ManagedDecision,
} from "./managed-follow-up";

let sequence = 0;

function taskWith(
  status: TaskStatus,
  review: { raw: string | null; stepStatus?: "SUCCESS" | "FAILED" | "SKIPPED" } | null,
): Task {
  sequence += 1;
  const parsed = review?.raw ? parseReviewJson(review.raw) : null;
  return {
    id: `task-${String(sequence)}`,
    jobId: `T-${String(sequence)}`,
    title: "합성 Task",
    projectPath: "/absolute/path/to/project",
    instruction: "합성 지시사항",
    baseBranch: null,
    branch: null,
    status,
    workflow: {
      steps: [
        {
          id: "implement",
          order: 1,
          agent: "claude",
          action: "implement",
          permission: "write",
          status: status === "FAILED" ? "FAILED" : "SUCCESS",
          startedAt: null,
          completedAt: null,
          result: null,
          error: null,
          skipReason: null,
        },
        {
          id: "review",
          order: 2,
          agent: "codex",
          action: "review",
          permission: "read-only",
          status: review ? (review.stepStatus ?? "SUCCESS") : "PENDING",
          startedAt: null,
          completedAt: null,
          result: review
            ? {
                exitCode: 0,
                success: true,
                summary: null,
                review: parsed?.ok
                  ? parsed.review
                  : { result: "WARNING", issues: [], raw: review.raw },
              }
            : null,
          error: null,
          skipReason: null,
        },
      ],
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    startedAt: null,
    completedAt: null,
    logs: [],
    error: null,
    gitInfo: null,
    parentTaskId: null,
    linkKind: null,
  };
}

/** 리뷰 결과를 차례로 넣어 가며 체인을 진행시키고, 각 회차의 판정을 돌려준다. */
function runReviews(fixtures: ReviewFixture[]): {
  decisions: ManagedDecision[];
  chain: ManagedFollowUpChain;
} {
  let chain = createManagedChain("root", "2026-01-01T00:00:00.000Z");
  chain = { ...chain, taskIds: [] };
  const decisions: ManagedDecision[] = [];
  for (const fixture of fixtures) {
    const task = taskWith(fixture.result === "PASS" ? "READY" : "WARNING", {
      raw: reviewRaw(fixture, chain.issueOccurrences),
    });
    chain = { ...chain, taskIds: [...chain.taskIds, task.id] };
    const decision = decideManagedNextStep(task, chain, CRITERIA);
    decisions.push(decision);
    chain = { ...chain, issueOccurrences: decision.issueOccurrences };
  }
  return { decisions, chain };
}

const ISSUE_A = { file: "src/a.ts", message: "null 처리가 빠졌다" };
const ISSUE_B = { file: "src/b.ts", message: "오류를 삼킨다" };
const ISSUE_C = { file: "src/c.ts", message: "타입이 넓다" };

describe("decideManagedNextStep — 같은 이슈 반복", () => {
  it("같은 이슈가 최초 포함 4번째 발견되면 중단한다", () => {
    const { decisions } = runReviews(Array.from({ length: 4 }, () => warning([ISSUE_A])));

    assert.deepEqual(
      decisions.map((d) => d.kind),
      ["FOLLOW_UP", "FOLLOW_UP", "FOLLOW_UP", "STOP"],
    );
    const last = decisions[3];
    assert.ok(last?.kind === "STOP");
    assert.equal(last.reason, "REPEATED_ISSUE");
    assert.match(last.detail, /src\/a\.ts/);
  });

  it("다른 지적과 섞이고 중간 리뷰에서 빠져도 횟수가 누적된다", () => {
    const { decisions, chain } = runReviews([
      warning([ISSUE_A, ISSUE_B]),
      warning([ISSUE_C]),
      warning([ISSUE_A]),
      warning([ISSUE_B, ISSUE_A]),
      warning([ISSUE_C, ISSUE_A]),
    ]);

    assert.deepEqual(
      decisions.map((d) => d.kind),
      ["FOLLOW_UP", "FOLLOW_UP", "FOLLOW_UP", "FOLLOW_UP", "STOP"],
    );
    const counts = Object.fromEntries(chain.issueOccurrences.map((o) => [o.file, o.count]));
    assert.deepEqual(counts, { "src/a.ts": 4, "src/b.ts": 2, "src/c.ts": 2 });
  });

  it("한 리뷰가 같은 이슈를 여러 번 적어도 1회로 센다", () => {
    const { decisions, chain } = runReviews([
      warning([ISSUE_A, ISSUE_A, { ...ISSUE_A, message: "  NULL   처리가 빠졌다 " }]),
      warning([ISSUE_A, ISSUE_A]),
    ]);

    assert.deepEqual(
      decisions.map((d) => d.kind),
      ["FOLLOW_UP", "FOLLOW_UP"],
    );
    assert.deepEqual(
      chain.issueOccurrences.map((o) => o.count),
      [2],
    );
  });

  it("리뷰어가 같은 문제로 잇지 않은, 파일·내용·분류가 다른 지적은 서로 다른 이슈로 센다", () => {
    const { decisions, chain } = runReviews([
      warning([ISSUE_A]),
      warning([{ ...ISSUE_A, file: "src/other.ts" }]),
      warning([{ ...ISSUE_A, message: "undefined 처리가 빠졌다" }]),
      warning([{ ...ISSUE_A, category: "REQUIREMENT", priorIssueId: null }]),
    ]);

    assert.ok(decisions.every((d) => d.kind === "FOLLOW_UP"));
    assert.equal(chain.issueOccurrences.length, 4);
  });

  it("같은 완료 조건이 4번째 FAIL이면 지적 문구가 매번 달라도 중단한다", () => {
    const { decisions } = runReviews(
      ["첫 문구", "둘째 문구", "셋째 문구", "넷째 문구"].map((message) => ({
        result: "WARNING" as const,
        issues: [{ file: "src/a.ts", message }],
        failedCriteria: ["AC-2"],
      })),
    );

    const last = decisions[3];
    assert.ok(last?.kind === "STOP");
    assert.equal(last.reason, "REPEATED_ISSUE");
    assert.match(last.detail, /AC-2/);
  });
});

function warning(issues: ReviewFixture["issues"]): ReviewFixture {
  return { result: "WARNING", issues };
}

describe("decideManagedNextStep — 전체 상한", () => {
  it("매번 다른 이슈면 후속 수정 10회까지 이어 가고 11번째에서 멈춘다", () => {
    const { decisions } = runReviews(
      Array.from({ length: 11 }, (_, i) =>
        warning([{ file: "src/a.ts", message: `서로 다른 문제 ${String(i)}` }]),
      ),
    );

    assert.equal(decisions.filter((d) => d.kind === "FOLLOW_UP").length, 10);
    const last = decisions[10];
    assert.ok(last?.kind === "STOP");
    assert.equal(last.reason, "ITERATION_LIMIT");
  });
});

describe("decideManagedNextStep — 즉시 중단", () => {
  const activeChain = (taskId: string): ManagedFollowUpChain => ({
    ...createManagedChain("root", "2026-01-01T00:00:00.000Z"),
    taskIds: [taskId],
  });

  function reasonOf(task: Task): string | null {
    const decision = decideManagedNextStep(task, activeChain(task.id), CRITERIA);
    return decision.kind === "STOP" ? decision.reason : null;
  }

  it("보안 HIGH/CRITICAL 이슈는 첫 발견에서 멈춘다", () => {
    for (const severity of ["high", "critical"]) {
      const raw = reviewRaw(
        warning([{ file: "src/a.ts", message: "토큰 노출", severity, category: "SECURITY" }]),
      );
      assert.equal(reasonOf(taskWith("WARNING", { raw })), "SECURITY_BLOCKING");
    }
  });

  it("보안이 아닌 HIGH 이슈와 낮은 심각도의 보안 이슈는 후속 수정을 이어 간다", () => {
    for (const issue of [
      { file: "src/a.ts", message: "심각한 버그", severity: "high" },
      { file: "src/a.ts", message: "약한 해시", severity: "medium", category: "SECURITY" },
    ]) {
      const task = taskWith("WARNING", { raw: reviewRaw(warning([issue])) });
      assert.equal(decideManagedNextStep(task, activeChain(task.id), CRITERIA).kind, "FOLLOW_UP");
    }
  });

  it("모호한 요구사항과 위험한 변경은 멈춘다", () => {
    const ambiguous = reviewRaw({ ...warning([ISSUE_A]), needsClarification: true });
    const risky = reviewRaw({ ...warning([ISSUE_A]), riskyChangeDetected: true });

    assert.equal(reasonOf(taskWith("WARNING", { raw: ambiguous })), "NEEDS_CLARIFICATION");
    assert.equal(reasonOf(taskWith("WARNING", { raw: risky })), "RISKY_CHANGE");
  });

  it("실행 실패와 취소는 리뷰를 보지 않고 멈춘다", () => {
    assert.equal(reasonOf(taskWith("FAILED", null)), "EXECUTION_FAILED");
    assert.equal(reasonOf(taskWith("CANCELLED", null)), "CANCELLED");
  });

  it("리뷰 실행 실패, 파싱할 수 없는 결과, 생략된 리뷰는 멈춘다", () => {
    const raw = reviewRaw(warning([ISSUE_A]));

    assert.equal(reasonOf(taskWith("WARNING", { raw, stepStatus: "FAILED" })), "REVIEW_FAILED");
    assert.equal(
      reasonOf(taskWith("WARNING", { raw: "리뷰를 마쳤습니다. 문제 없음" })),
      "REVIEW_PARSE_FAILED",
    );
    assert.equal(reasonOf(taskWith("WARNING", { raw: null })), "REVIEW_PARSE_FAILED");
    assert.equal(reasonOf(taskWith("READY", { raw, stepStatus: "SKIPPED" })), "REVIEW_SKIPPED");
  });
});

describe("decideManagedNextStep — 완료 근거", () => {
  it("최초 리뷰가 바로 PASS면 처리할 조상 없이 완료한다", () => {
    const { decisions } = runReviews([{ result: "PASS" }]);

    assert.deepEqual(decisions[0], { kind: "COMPLETE", evidence: null, issueOccurrences: [] });
  });

  it("최종 재리뷰 PASS와 모든 완료 조건 PASS가 있으면 근거를 남기고 완료한다", () => {
    const { decisions } = runReviews([warning([ISSUE_A]), { result: "PASS" }]);

    const last = decisions[1];
    assert.ok(last?.kind === "COMPLETE");
    assert.match(last.evidence ?? "", /완료 조건 2건 모두 PASS/);
  });

  it("최종 재리뷰가 완료 조건 일부를 채점하지 않았으면 완료하지 않는다", () => {
    const { decisions } = runReviews([
      warning([ISSUE_A]),
      { result: "PASS", gradedCriteria: ["AC-1"] },
    ]);

    const last = decisions[1];
    assert.ok(last?.kind === "STOP");
    assert.equal(last.reason, "REVIEW_INCONSISTENT");
    assert.match(last.detail, /AC-2/);
  });

  it("이전에 지적된 이슈가 PASS 리뷰에 다시 적혀 있으면 완료하지 않는다", () => {
    const { decisions } = runReviews([warning([ISSUE_A]), { result: "PASS", issues: [ISSUE_A] }]);

    const last = decisions[1];
    assert.ok(last?.kind === "STOP");
    assert.equal(last.reason, "REVIEW_INCONSISTENT");
  });

  it("완료 조건이 하나도 없으면 PASS여도 조상을 완료하지 않는다", () => {
    const first = taskWith("WARNING", { raw: reviewRaw(warning([ISSUE_A])) });
    const final = taskWith("READY", { raw: reviewRaw({ result: "PASS", gradedCriteria: [] }) });
    const chain = {
      ...createManagedChain("root", "2026-01-01T00:00:00.000Z"),
      taskIds: [first.id, final.id],
    };

    const decision = decideManagedNextStep(final, chain, []);

    assert.ok(decision.kind === "STOP");
    assert.equal(decision.reason, "INSUFFICIENT_EVIDENCE");
  });
});

/** 최초 리뷰 한 건만 평가한다. 거짓 완료 재현 케이스가 함께 쓴다. */
function decideFirstReview(
  fixture: ReviewFixture,
  status: TaskStatus = fixture.result === "PASS" ? "READY" : "WARNING",
): ManagedDecision {
  const task = taskWith(status, { raw: reviewRaw(fixture) });
  const chain = { ...createManagedChain("root", "2026-01-01T00:00:00.000Z"), taskIds: [task.id] };
  return decideManagedNextStep(task, chain, CRITERIA);
}

function stopReasonOf(decision: ManagedDecision | undefined): string | null {
  return decision?.kind === "STOP" ? decision.reason : null;
}

describe("decideManagedNextStep — 거짓 완료 방지 (엄격한 원본 채점 검증)", () => {
  const gradedAs = (result: unknown): ReviewFixture => ({
    result: "PASS",
    override: {
      acceptanceCriteria: [
        { id: "AC-1", text: "AC-1", result: "PASS", reason: null },
        { id: "AC-2", text: "AC-2", ...(result === undefined ? {} : { result }), reason: null },
      ],
    },
  });

  it("일반 파서는 result가 없거나 OTHER인 완료 조건을 여전히 PASS로 읽는다 (레거시 호환)", () => {
    for (const result of [undefined, "OTHER"]) {
      const parsed = parseReviewJson(reviewRaw(gradedAs(result)));

      assert.ok(parsed.ok);
      assert.equal(parsed.review.result, "PASS");
      assert.deepEqual(
        parsed.review.acceptanceCriteria?.map((c) => c.result),
        ["PASS", "PASS"],
      );
    }
  });

  it("완료 조건 result가 없거나 PASS/FAIL이 아니면 최초 리뷰 PASS여도 완료하지 않는다", () => {
    for (const result of [undefined, "OTHER", "pass", null]) {
      const decision = decideFirstReview(gradedAs(result));

      assert.equal(stopReasonOf(decision), "REVIEW_INCONSISTENT");
    }
  });

  it("최초 리뷰가 필수 완료 조건을 빠뜨리거나 중복·미지의 id로 채점한 PASS는 완료하지 않는다", () => {
    const gradings = [["AC-1"], ["AC-1", "AC-1", "AC-2"], ["AC-1", "AC-2", "AC-9"], []];

    for (const gradedCriteria of gradings) {
      const decision = decideFirstReview({ result: "PASS", gradedCriteria });

      assert.equal(stopReasonOf(decision), "REVIEW_INCONSISTENT");
    }
  });

  it("최초 리뷰 PASS와 미해결 issues가 함께 있으면 완료도 후속 수정도 하지 않는다", () => {
    const decision = decideFirstReview({ result: "PASS", issues: [ISSUE_A] });

    assert.ok(decision.kind === "STOP");
    assert.equal(decision.reason, "REVIEW_INCONSISTENT");
    assert.match(decision.detail, /PASS인데 이슈 1건/);
  });

  it("최종 PASS에 이전에 없던 새 issues가 있으면 조상을 완료하지 않는다", () => {
    const { decisions } = runReviews([warning([ISSUE_A]), { result: "PASS", issues: [ISSUE_B] }]);

    assert.equal(stopReasonOf(decisions[1]), "REVIEW_INCONSISTENT");
  });

  it("PASS인데 FAIL 완료 조건이 있으면 WARNING으로 고쳐 읽어 재실행하지 않고 멈춘다", () => {
    const decision = decideFirstReview({ result: "PASS", failedCriteria: ["AC-2"] }, "WARNING");

    assert.ok(decision.kind === "STOP");
    assert.equal(decision.reason, "REVIEW_INCONSISTENT");
    assert.match(decision.detail, /FAIL 완료 조건 AC-2/);
  });

  it("이슈도 FAIL 조건도 없는 빈 WARNING은 후속 수정을 만들지 않고 멈춘다", () => {
    const decision = decideFirstReview({ result: "WARNING" });

    assert.ok(decision.kind === "STOP");
    assert.equal(decision.reason, "REVIEW_INCONSISTENT");
    assert.match(decision.detail, /판단 근거가 없습니다/);
  });

  it("FAIL 완료 조건만 있는 WARNING은 근거가 있으므로 후속 수정을 이어 간다", () => {
    const decision = decideFirstReview({ result: "WARNING", failedCriteria: ["AC-1"] });

    assert.equal(decision.kind, "FOLLOW_UP");
  });

  it("심각도·분류가 허용 값이 아니면 medium으로 낮춰 읽지 않고 멈춘다", () => {
    const issues = [
      { ...ISSUE_A, category: "SECURITY", severity: "CRITICAL" },
      { ...ISSUE_A, category: "SECURITY", severity: "urgent" },
      { ...ISSUE_A, category: "security", severity: "high" },
    ];

    for (const issue of issues) {
      assert.equal(stopReasonOf(decideFirstReview(warning([issue]))), "REVIEW_INCONSISTENT");
    }
  });

  it("위험 플래그가 빠졌거나 불리언이 아니면 false로 읽지 않고 멈춘다", () => {
    const overrides: Record<string, unknown>[] = [
      { riskyChangeDetected: undefined },
      { needsClarification: undefined },
      { riskyChangeDetected: null },
      { riskyChangeDetected: "true" },
      { needsClarification: 1 },
    ];

    for (const override of overrides) {
      const decision = decideFirstReview({ ...warning([ISSUE_A]), override });

      assert.equal(decision.kind, "STOP");
      assert.notEqual(stopReasonOf(decision), "RISKY_CHANGE");
    }
  });

  it("완료 조건이 전혀 없는 최초 PASS는 완료 근거가 없어 멈춘다", () => {
    const task = taskWith("READY", { raw: reviewRaw({ result: "PASS", gradedCriteria: [] }) });
    const chain = { ...createManagedChain("root", "2026-01-01T00:00:00.000Z"), taskIds: [task.id] };

    assert.equal(stopReasonOf(decideManagedNextStep(task, chain, [])), "INSUFFICIENT_EVIDENCE");
  });

  it("모든 조건 명시적 PASS·이슈 0건·이전 지적 전부 해결 확인일 때만 완료한다", () => {
    const { decisions, chain } = runReviews([
      warning([ISSUE_A]),
      warning([ISSUE_B]),
      { result: "PASS" },
    ]);

    const last = decisions[2];
    assert.ok(last?.kind === "COMPLETE");
    assert.match(last.evidence ?? "", /이슈 0건 · 이전 지적 2건 해결 확인/);
    assert.deepEqual(
      chain.issueOccurrences.map((o) => [o.id, o.open]),
      [
        ["MI-1", false],
        ["MI-2", false],
      ],
    );
  });
});

describe("decideManagedNextStep — 식별자로 추적하는 같은 이슈", () => {
  const reworded = (n: number, priorIssueId?: string | null) => ({
    file: `src/a.ts`,
    message: `${String(n)}번째로 다르게 쓴 지적 (L${String(n * 10)})`,
    priorIssueId,
  });

  it("문구와 줄 번호가 매번 달라도 리뷰어가 같은 식별자로 가리키면 4번째에 중단한다", () => {
    const { decisions, chain } = runReviews([
      warning([reworded(1)]),
      warning([reworded(2, "MI-1")]),
      warning([reworded(3, "MI-1")]),
      warning([reworded(4, "MI-1")]),
    ]);

    assert.deepEqual(
      decisions.map((d) => d.kind),
      ["FOLLOW_UP", "FOLLOW_UP", "FOLLOW_UP", "STOP"],
    );
    assert.equal(stopReasonOf(decisions[3]), "REPEATED_ISSUE");
    assert.deepEqual(
      chain.issueOccurrences.map((o) => [o.id, o.count, o.message]),
      [["MI-1", 4, reworded(1).message]],
    );
  });

  it("중간 리뷰에서 빠지고 다른 이슈가 끼어도 같은 식별자의 횟수는 리뷰당 1회씩 누적된다", () => {
    const { decisions, chain } = runReviews([
      warning([reworded(1), ISSUE_B]),
      warning([ISSUE_C]),
      warning([reworded(3, "MI-1")]),
      warning([ISSUE_B, reworded(4, "MI-1")]),
      warning([reworded(5, "MI-1"), ISSUE_C]),
    ]);

    assert.deepEqual(
      decisions.map((d) => d.kind),
      ["FOLLOW_UP", "FOLLOW_UP", "FOLLOW_UP", "FOLLOW_UP", "STOP"],
    );
    assert.deepEqual(
      chain.issueOccurrences.map((o) => [o.id, o.count]),
      [
        ["MI-1", 4],
        ["MI-2", 2],
        ["MI-3", 2],
      ],
    );
  });

  it("같은 문제가 식별자·같은 문구·UNRESOLVED 판정으로 겹쳐 보고돼도 한 번만 센다", () => {
    const { chain } = runReviews([
      warning([ISSUE_A]),
      {
        result: "WARNING",
        issues: [
          { ...ISSUE_A, priorIssueId: "MI-1" },
          { ...ISSUE_A, priorIssueId: null },
          { file: "src/a.ts", message: "같은 문제를 다르게 적었다", priorIssueId: "MI-1" },
        ],
        priorIssues: [{ id: "MI-1", status: "UNRESOLVED", reason: "그대로다" }],
      },
    ]);

    assert.deepEqual(
      chain.issueOccurrences.map((o) => [o.id, o.count]),
      [["MI-1", 2]],
    );
  });

  it("UNRESOLVED 판정만 있고 issues에 다시 적지 않아도 같은 이슈로 센다", () => {
    const { decisions, chain } = runReviews([
      warning([ISSUE_A]),
      {
        result: "WARNING",
        issues: [ISSUE_B],
        priorIssues: [{ id: "MI-1", status: "UNRESOLVED", reason: "수정되지 않았다" }],
      },
    ]);

    assert.equal(decisions[1]?.kind, "FOLLOW_UP");
    assert.deepEqual(
      chain.issueOccurrences.map((o) => [o.id, o.count, o.open]),
      [
        ["MI-1", 2, true],
        ["MI-2", 1, true],
      ],
    );
  });

  it("직전 지적만 판정하고 더 오래된 지적을 빠뜨린 재검토는 믿지 않는다", () => {
    const { decisions } = runReviews([
      warning([ISSUE_A]),
      warning([ISSUE_B]),
      {
        result: "PASS",
        priorIssues: [{ id: "MI-2", status: "RESOLVED", reason: "직전 지적은 고쳐졌다" }],
      },
    ]);

    const last = decisions[2];
    assert.ok(last?.kind === "STOP");
    assert.equal(last.reason, "REVIEW_INCONSISTENT");
    assert.match(last.detail, /이전 지적 MI-1 판정이 빠졌습니다/);
  });

  it("이전 지적 판정이 중복되거나 목록에 없는 식별자를 가리키면 멈춘다", () => {
    const resolved = { status: "RESOLVED", reason: "확인했다" };
    const second: ReviewFixture[] = [
      {
        result: "PASS",
        priorIssues: [
          { id: "MI-1", ...resolved },
          { id: "MI-1", ...resolved },
        ],
      },
      {
        result: "PASS",
        priorIssues: [
          { id: "MI-1", ...resolved },
          { id: "MI-7", ...resolved },
        ],
      },
      { result: "WARNING", issues: [{ ...ISSUE_B, priorIssueId: "MI-7" }] },
      { result: "PASS", priorIssues: [{ id: "MI-1", status: "FIXED", reason: "확인했다" }] },
    ];

    for (const fixture of second) {
      const { decisions } = runReviews([warning([ISSUE_A]), fixture]);

      assert.equal(stopReasonOf(decisions[1]), "REVIEW_INCONSISTENT");
    }
  });

  it("같은 문제인지 리뷰어가 판단하지 못하면(UNCERTAIN) 추측하지 않고 멈춘다", () => {
    const { decisions, chain } = runReviews([
      warning([ISSUE_A]),
      {
        result: "WARNING",
        issues: [{ file: "src/a.ts", message: "비슷해 보이는 다른 지적", priorIssueId: null }],
        priorIssues: [{ id: "MI-1", status: "UNCERTAIN", reason: "같은 문제인지 알 수 없다" }],
      },
    ]);

    const last = decisions[1];
    assert.ok(last?.kind === "STOP");
    assert.equal(last.reason, "INSUFFICIENT_EVIDENCE");
    assert.match(last.detail, /MI-1/);
    assert.equal(chain.issueOccurrences.find((o) => o.id === "MI-1")?.count, 1);
  });

  it("해결됐다고 판정한 식별자를 같은 리뷰에서 다시 지적하면 멈춘다", () => {
    const { decisions } = runReviews([
      warning([ISSUE_A]),
      {
        result: "WARNING",
        issues: [{ ...ISSUE_A, priorIssueId: "MI-1" }],
        priorIssues: [{ id: "MI-1", status: "RESOLVED", reason: "고쳐졌다" }],
      },
    ]);

    assert.equal(stopReasonOf(decisions[1]), "REVIEW_INCONSISTENT");
  });

  it("해결 확인 근거가 적히지 않은 RESOLVED만으로는 조상 경고를 닫지 않는다", () => {
    for (const reason of [null, "", "   "]) {
      const { decisions } = runReviews([
        warning([ISSUE_A]),
        { result: "PASS", priorIssues: [{ id: "MI-1", status: "RESOLVED", reason }] },
      ]);

      const last = decisions[1];
      assert.ok(last?.kind === "STOP");
      assert.equal(last.reason, "INSUFFICIENT_EVIDENCE");
      assert.match(last.detail, /MI-1/);
    }
  });

  it("완료 조건 FAIL은 조건 id로, 지적은 MI 식별자로 따로 세어 서로 합산되지 않는다", () => {
    const { chain } = runReviews([
      { result: "WARNING", issues: [ISSUE_A], failedCriteria: ["AC-2"] },
      { result: "WARNING", issues: [ISSUE_A], failedCriteria: ["AC-2"] },
    ]);

    assert.deepEqual(
      chain.issueOccurrences.map((o) => [o.id, o.kind, o.count]),
      [
        ["MI-1", "ISSUE", 2],
        ["AC:AC-2", "CRITERION", 2],
      ],
    );
  });
});

describe("후속 리뷰·수정에 전달하는 맥락", () => {
  function chainAfter(fixtures: ReviewFixture[]): { root: Task; followUp: Task } {
    const { chain } = runReviews(fixtures);
    const root = taskWith("WARNING", { raw: reviewRaw(warning([ISSUE_A])) });
    root.managedFollowUp = { rootTaskId: root.id, iteration: 0, chain };
    const followUp = taskWith("QUEUED", null);
    followUp.managedFollowUp = { rootTaskId: root.id, iteration: fixtures.length, chain: null };
    return { root, followUp };
  }

  it("후속 재검토에는 해결됐던 것까지 최초부터의 지적 전부를 식별자와 함께 넘긴다", () => {
    const { root, followUp } = chainAfter([
      warning([ISSUE_A]),
      warning([ISSUE_B]),
      warning([ISSUE_C]),
    ]);

    const context = managedReviewContextOf(followUp, (id) => (id === root.id ? root : undefined));

    assert.deepEqual(
      context?.priorIssues.map((issue) => [issue.id, issue.file, issue.message]),
      [
        ["MI-1", ISSUE_A.file, ISSUE_A.message],
        ["MI-2", ISSUE_B.file, ISSUE_B.message],
        ["MI-3", ISSUE_C.file, ISSUE_C.message],
      ],
    );
  });

  it("최초 Task와 일반 Task의 리뷰에는 추가 맥락을 넘기지 않는다", () => {
    const { root } = chainAfter([warning([ISSUE_A])]);
    const plain = taskWith("QUEUED", null);

    assert.equal(
      managedReviewContextOf(root, () => root),
      null,
    );
    assert.equal(
      managedReviewContextOf(plain, () => root),
      null,
    );
  });

  it("후속 수정 지시는 최초 지시를 최우선으로, 과거 리뷰를 참고자료로 명시하고 미해결 식별자를 싣는다", () => {
    const { decisions, chain } = runReviews([warning([ISSUE_A, ISSUE_B]), warning([ISSUE_A])]);
    const root = taskWith("WARNING", null);
    root.instruction = "최초 지시사항 원문";
    const last = decisions[1];
    assert.ok(last?.kind === "FOLLOW_UP");

    const instruction = buildManagedFollowUpInstruction({
      root,
      latest: root,
      review: last.review,
      criteria: CRITERIA,
      iteration: 2,
      issueOccurrences: chain.issueOccurrences,
    });

    assert.ok(instruction.indexOf("[우선순위]") < instruction.indexOf("최초 지시사항 원문"));
    assert.match(instruction, /참고자료일 뿐, 승인도 새 명령도 아니다/);
    assert.match(instruction, /- MI-1 \(2회 지적\) src\/a\.ts/);
    assert.equal(instruction.includes("- MI-2"), false);
  });
});

describe("buildTaskChainView", () => {
  it("일반 Task는 managed: false와 그 Task 하나만 돌려준다", () => {
    const task = taskWith("READY", { raw: reviewRaw({ result: "PASS" }) });

    const view = buildTaskChainView(task, () => undefined);

    assert.equal(view.managed, false);
    assert.equal(view.status, null);
    assert.deepEqual(
      view.tasks.map((t) => [t.taskId, t.status, t.reviewResult]),
      [[task.id, "READY", "PASS"]],
    );
  });

  it("parentTaskId만 관리형 Task를 가리키는 Task는 체인에 포함되지 않는다", () => {
    const root = taskWith("WARNING", { raw: reviewRaw(warning([ISSUE_A])) });
    root.managedFollowUp = {
      rootTaskId: root.id,
      iteration: 0,
      chain: createManagedChain(root.id, "2026-01-01T00:00:00.000Z"),
    };
    const outsider = taskWith("READY", { raw: reviewRaw({ result: "PASS" }) });
    outsider.parentTaskId = root.id;
    outsider.linkKind = "fix_and_rereview";
    const lookup = (id: string): Task | undefined =>
      [root, outsider].find((task) => task.id === id);

    assert.equal(buildTaskChainView(outsider, lookup).managed, false);
    assert.deepEqual(
      buildTaskChainView(root, lookup).tasks.map((t) => t.taskId),
      [root.id],
    );
  });
});
