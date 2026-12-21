import {
  MANAGED_FOLLOW_UP_MAX_ITERATIONS,
  MANAGED_FOLLOW_UP_REPEAT_LIMIT,
  MANAGED_FOLLOW_UP_STOP_REASON_LABEL,
  hasBlockingSecurityIssue,
  type AcceptanceCriterion,
  type ManagedFollowUpChain,
  type ManagedFollowUpStopReason,
  type ManagedIssueOccurrence,
  type ReviewIssue,
  type ReviewOutcome,
  type Task,
  type TaskChainMember,
  type TaskChainView,
  type WorkflowStep,
} from "@ai-task-router/shared";
import type { ManagedReviewContext } from "../runners/review-prompt";
import { parseManagedReview, type ManagedReview } from "./managed-review";

/**
 * 관리형 후속 작업의 판정 규칙. 저장소·프로세스·알림을 모르는 순수 함수만 둔다.
 * 실제 Task 생성과 상태 기록은 `managed-follow-up-service.ts`가 맡는다.
 */

export function createManagedChain(rootTaskId: string, now: string): ManagedFollowUpChain {
  return {
    status: "ACTIVE",
    stopReason: null,
    stopDetail: null,
    taskIds: [rootTaskId],
    evaluatedTaskIds: [],
    issueOccurrences: [],
    resolvedTaskIds: [],
    finalSummary: null,
    updatedAt: now,
  };
}

const ISSUE_ID_PREFIX = "MI-";

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * 식별자 없이 다시 적힌 지적을 맞춰 보는 보조 키. 위치(location)와 심각도는 수정이
 * 진행되면서 바뀌므로 넣지 않는다. 문구가 달라진 지적을 같은 문제로 묶는 일은 이 키가
 * 아니라 리뷰어가 적는 `priorIssueId`가 맡는다.
 */
function issueKey(issue: ReviewIssue): string {
  return [
    "issue",
    issue.category ?? "OTHER",
    normalizeText(issue.file),
    normalizeText(issue.message),
  ].join("|");
}

function criterionEntryId(criterionId: string): string {
  return `AC:${criterionId}`;
}

type NewOccurrence = Omit<ManagedIssueOccurrence, "count" | "firstTaskId" | "lastTaskId" | "open">;

/**
 * 리뷰 한 건을 체인의 지적 기록에 반영한다.
 *
 * 한 리뷰에서 같은 항목은 한 번만 센다. 같은 문제가 `priorIssueId`, 같은 문구, 이전 지적의
 * UNRESOLVED 판정으로 겹쳐 보고돼도 모두 한 식별자로 모이므로 이중 집계되지 않는다.
 * 이번 리뷰에 없는 항목의 횟수는 그대로 둔다 — 중간에 빠졌다가 다시 나와도 누적된다.
 */
export function recordReviewInLedger(
  previous: ManagedIssueOccurrence[],
  managed: ManagedReview,
  criteria: AcceptanceCriterion[],
  taskId: string,
): ManagedIssueOccurrence[] {
  const idByKey = new Map(previous.map((o) => [o.key, o.id]));
  const sighted = new Set<string>();
  const added = new Map<string, NewOccurrence>();
  let issueCount = previous.filter((o) => o.kind === "ISSUE").length;

  managed.review.issues.forEach((issue, index) => {
    const key = issueKey(issue);
    const knownId = managed.priorIssueIds[index] ?? idByKey.get(key);
    if (knownId) {
      sighted.add(knownId);
      return;
    }
    if (added.has(key)) return;
    issueCount += 1;
    added.set(key, {
      id: `${ISSUE_ID_PREFIX}${String(issueCount)}`,
      kind: "ISSUE",
      key,
      severity: issue.severity,
      category: issue.category ?? null,
      file: issue.file,
      message: issue.message,
    });
  });

  for (const verdict of managed.priorVerdicts) {
    if (verdict.status === "UNRESOLVED") sighted.add(verdict.id);
  }

  const criterionText = new Map(criteria.map((c) => [c.id, c.text]));
  for (const graded of managed.review.acceptanceCriteria ?? []) {
    if (graded.result !== "FAIL") continue;
    const id = criterionEntryId(graded.id);
    if (previous.some((o) => o.id === id)) {
      sighted.add(id);
      continue;
    }
    added.set(id, {
      id,
      kind: "CRITERION",
      key: id,
      severity: null,
      category: "REQUIREMENT",
      file: "",
      message: `완료 조건 ${graded.id} FAIL: ${criterionText.get(graded.id) ?? "(원문 없음)"}`,
    });
  }

  // 판단을 미룬(UNCERTAIN) 항목은 해결됐다고도 남았다고도 적지 않고 이전 상태를 둔다.
  const uncertain = new Set(
    managed.priorVerdicts.filter((v) => v.status === "UNCERTAIN").map((v) => v.id),
  );
  const updated = previous.map((o) => {
    if (sighted.has(o.id)) return { ...o, count: o.count + 1, lastTaskId: taskId, open: true };
    return uncertain.has(o.id) ? o : { ...o, open: false };
  });
  const created = [...added.values()].map((occurrence) => ({
    ...occurrence,
    count: 1,
    firstTaskId: taskId,
    lastTaskId: taskId,
    open: true,
  }));
  return [...updated, ...created];
}

/** 후속 리뷰어에게 식별자와 함께 알려 줄 과거 지적. 최초 리뷰부터 나온 것 전부다. */
function priorIssuesOf(occurrences: ManagedIssueOccurrence[]): ManagedIssueOccurrence[] {
  return occurrences.filter((o) => o.kind === "ISSUE");
}

/**
 * 관리형 후속 Task의 재검토에 넘길 맥락. 최초 Task의 리뷰와 일반 Task는 null이며 그때의
 * 리뷰 프롬프트는 이전과 같다.
 */
export function managedReviewContextOf(
  task: Task,
  getTask: (id: string) => Task | undefined,
): ManagedReviewContext | null {
  const link = task.managedFollowUp;
  if (!link || link.iteration === 0) return null;
  const chain = getTask(link.rootTaskId)?.managedFollowUp?.chain;
  if (!chain) return null;
  return {
    priorIssues: priorIssuesOf(chain.issueOccurrences).map((o) => ({
      id: o.id,
      category: o.category,
      severity: o.severity,
      file: o.file,
      message: o.message,
      count: o.count,
    })),
  };
}

/** 체인에 기록된 Task 중 저장소에 남아 있는 것만, 기록된 순서대로. */
export function collectChainMembers(
  chain: ManagedFollowUpChain,
  getTask: (id: string) => Task | undefined,
): Task[] {
  const members: Task[] = [];
  for (const id of chain.taskIds) {
    const member = getTask(id);
    if (member) members.push(member);
  }
  return members;
}

/** 체인이 공유하는 완료 조건. 최초 Task의 것이 우선이고, 없으면 처음 도출한 후속 Task의 것을 쓴다. */
export function chainCriteriaOf(members: Task[]): AcceptanceCriterion[] {
  for (const member of members) {
    if (member.acceptanceCriteria && member.acceptanceCriteria.length > 0) {
      return member.acceptanceCriteria;
    }
  }
  return [];
}

function lastReviewStep(task: Task): WorkflowStep | undefined {
  return task.workflow.steps.filter((s) => s.action === "review").at(-1);
}

type TrustedReview =
  | { ok: true; managed: ManagedReview }
  | { ok: false; reason: ManagedFollowUpStopReason; detail: string };

/**
 * 판정에 쓸 수 있는 리뷰만 돌려준다. 저장된 `review` 객체가 아니라 원문(raw)을 다시
 * 읽는 이유는 둘이다. 파싱에 실패한 응답을 대신한 대체 결과가 실제 리뷰로 읽히면 안 되고
 * (`resolveWarning`과 같은 이유), 저장된 객체는 일반 파서가 이미 너그럽게 정규화한 값이라
 * 리뷰어가 실제로 무엇을 적었는지 알 수 없다.
 */
function readTrustedReview(
  task: Task,
  criteria: AcceptanceCriterion[],
  previous: ManagedIssueOccurrence[],
): TrustedReview {
  const step = lastReviewStep(task);
  if (!step || (step.status !== "SUCCESS" && step.status !== "FAILED")) {
    return {
      ok: false,
      reason: "REVIEW_SKIPPED",
      detail: `${task.jobId}의 리뷰가 실행되지 않아(변경사항 없음 등) 결과를 검증하지 못했습니다.`,
    };
  }
  if (step.status === "FAILED") {
    return {
      ok: false,
      reason: "REVIEW_FAILED",
      detail: `${task.jobId}의 리뷰 실행이 실패했습니다.${step.error ? ` (${step.error})` : ""}`,
    };
  }

  const raw = step.result?.review?.raw;
  const parsed = raw
    ? parseManagedReview(raw, {
        criteria,
        priorIssueIds: priorIssuesOf(previous).map((o) => o.id),
      })
    : null;
  if (!parsed || (!parsed.ok && parsed.kind === "PARSE_FAILED")) {
    return {
      ok: false,
      reason: "REVIEW_PARSE_FAILED",
      detail: `${task.jobId}의 리뷰 결과를 구조화하지 못했습니다.`,
    };
  }
  if (!parsed.ok) {
    return {
      ok: false,
      reason: "REVIEW_INCONSISTENT",
      detail: `${task.jobId}의 리뷰 채점을 그대로 믿을 수 없습니다. ${parsed.problems.join(" ")}`,
    };
  }
  return { ok: true, managed: parsed.managed };
}

/**
 * 값들이 서로 어긋나는 리뷰인지. 어긋난 리뷰는 무엇을 고쳐야 하는지도, 정말 끝났는지도
 * 말해 주지 못하므로 수정을 다시 돌리지 않고 사람에게 넘긴다.
 */
function contradictionOf(managed: ManagedReview): string | null {
  const issueCount = managed.review.issues.length;
  const failed = (managed.review.acceptanceCriteria ?? [])
    .filter((c) => c.result === "FAIL")
    .map((c) => c.id);
  const notResolved = managed.priorVerdicts.filter((v) => v.status !== "RESOLVED").map((v) => v.id);

  if (managed.declaredResult === "PASS") {
    const conflicts = [
      issueCount > 0 ? `이슈 ${String(issueCount)}건` : null,
      failed.length > 0 ? `FAIL 완료 조건 ${failed.join(", ")}` : null,
      notResolved.length > 0 ? `해결되지 않은 이전 지적 ${notResolved.join(", ")}` : null,
    ].filter((conflict): conflict is string => conflict !== null);
    if (conflicts.length > 0)
      return `result는 PASS인데 ${conflicts.join(", ")}이(가) 함께 있습니다.`;
  } else if (issueCount === 0 && failed.length === 0 && notResolved.length === 0) {
    return "result는 WARNING인데 이슈도, FAIL 완료 조건도, 미해결 이전 지적도 없어 판단 근거가 없습니다.";
  }

  const resolved = new Set(
    managed.priorVerdicts.filter((v) => v.status === "RESOLVED").map((v) => v.id),
  );
  const reopened = managed.priorIssueIds.filter(
    (id): id is string => id !== null && resolved.has(id),
  );
  if (reopened.length > 0) {
    return `${[...new Set(reopened)].join(", ")}을(를) 해결됐다고 판정하면서 같은 문제를 다시 지적했습니다.`;
  }
  return null;
}

function describeOccurrence(occurrence: ManagedIssueOccurrence): string {
  const where = occurrence.file ? `${occurrence.file}: ` : "";
  return `- ${occurrence.id} ${where}${occurrence.message.slice(0, 200)} (${String(occurrence.count)}회)`;
}

type CompletionEvidence = { ok: true; evidence: string } | { ok: false; detail: string };

/**
 * 완료라고 말해도 되는 근거가 있는지 본다. 여기까지 온 리뷰는 이미 이슈 0건, 모든 완료 조건
 * 명시적 PASS, 모든 이전 지적 RESOLVED다(그렇지 않은 PASS는 모순으로 먼저 걸러진다). 남은
 * 확인은 그 판정에 실제 근거가 붙어 있는지다.
 */
function completionEvidenceOf(
  task: Task,
  managed: ManagedReview,
  criteria: AcceptanceCriterion[],
): CompletionEvidence {
  if (criteria.length === 0) {
    return {
      ok: false,
      detail: "완료 조건이 없어 작업이 끝났는지 확인할 근거가 없습니다.",
    };
  }

  const unexplained = managed.priorVerdicts.filter((v) => !v.reason).map((v) => v.id);
  if (unexplained.length > 0) {
    return {
      ok: false,
      detail: `이전 지적 ${unexplained.join(", ")}을(를) 해결됐다고 판정했지만 확인한 근거가 적혀 있지 않습니다.`,
    };
  }

  return {
    ok: true,
    evidence:
      `${task.jobId} 최종 재리뷰 PASS · 완료 조건 ${String(criteria.length)}건 모두 PASS · ` +
      `이슈 0건 · 이전 지적 ${String(managed.priorVerdicts.length)}건 해결 확인`,
  };
}

export type ManagedDecision =
  | {
      kind: "STOP";
      reason: ManagedFollowUpStopReason;
      detail: string;
      issueOccurrences: ManagedIssueOccurrence[];
    }
  /** `evidence`가 null이면 완료 처리할 조상이 없는 경우(최초 리뷰가 바로 PASS)다. */
  | { kind: "COMPLETE"; evidence: string | null; issueOccurrences: ManagedIssueOccurrence[] }
  | { kind: "FOLLOW_UP"; review: ReviewOutcome; issueOccurrences: ManagedIssueOccurrence[] };

/**
 * 종료된 체인의 마지막 Task를 보고 다음 행동을 정한다.
 *
 * 순서가 계약이다: 실행 실패·취소 → 믿을 수 없는 리뷰(생략·실패·파싱 실패·채점 불완전)
 * → 보안·모호함·위험(즉시 중단) → 모순된 리뷰 → 판단을 미룬 이전 지적 → PASS 근거 확인
 * → 같은 이슈 반복 → 전체 상한 → 후속 수정. 앞 단계에서 멈출 사유가 있으면 뒤 단계의
 * 자동 수정은 시도하지 않는다.
 */
export function decideManagedNextStep(
  task: Task,
  chain: ManagedFollowUpChain,
  criteria: AcceptanceCriterion[],
): ManagedDecision {
  const previous = chain.issueOccurrences;
  const stop = (reason: ManagedFollowUpStopReason, detail: string): ManagedDecision => ({
    kind: "STOP",
    reason,
    detail,
    issueOccurrences: previous,
  });

  if (task.status === "CANCELLED") {
    return stop("CANCELLED", `${task.jobId}이(가) 취소되어 자동 후속을 멈췄습니다.`);
  }
  if (task.status === "FAILED") {
    return stop("EXECUTION_FAILED", `${task.jobId} 실행이 실패해 자동 후속을 멈췄습니다.`);
  }

  const trusted = readTrustedReview(task, criteria, previous);
  if (!trusted.ok) return stop(trusted.reason, trusted.detail);

  const { managed } = trusted;
  const { review } = managed;
  const issueOccurrences = recordReviewInLedger(previous, managed, criteria, task.id);
  const stopWithIssues = (reason: ManagedFollowUpStopReason, detail: string): ManagedDecision => ({
    kind: "STOP",
    reason,
    detail,
    issueOccurrences,
  });

  if (hasBlockingSecurityIssue(review.issues)) {
    return stopWithIssues(
      "SECURITY_BLOCKING",
      `${task.jobId} 리뷰가 보안 HIGH/CRITICAL 이슈를 보고했습니다. 사람이 직접 확인해야 합니다.`,
    );
  }
  if (review.needsClarification) {
    return stopWithIssues(
      "NEEDS_CLARIFICATION",
      `${task.jobId} 리뷰가 요구사항이 모호하거나 선택이 필요하다고 판단했습니다.`,
    );
  }
  if (review.riskyChangeDetected) {
    return stopWithIssues(
      "RISKY_CHANGE",
      `${task.jobId} 리뷰가 수정에 위험한 변경(데이터·권한·배포 등)이 필요하다고 판단했습니다.`,
    );
  }

  const contradiction = contradictionOf(managed);
  if (contradiction) {
    return stopWithIssues(
      "REVIEW_INCONSISTENT",
      `${task.jobId} 리뷰 결과가 서로 맞지 않습니다. ${contradiction}`,
    );
  }

  const uncertain = managed.priorVerdicts.filter((v) => v.status === "UNCERTAIN").map((v) => v.id);
  if (uncertain.length > 0) {
    return stopWithIssues(
      "INSUFFICIENT_EVIDENCE",
      `${task.jobId} 리뷰가 이전 지적 ${uncertain.join(", ")}의 해결 여부(같은 문제인지)를 판단하지 못했습니다.`,
    );
  }

  if (managed.declaredResult === "PASS") {
    if (task.status !== "READY") {
      return stopWithIssues(
        "INSUFFICIENT_EVIDENCE",
        `${task.jobId} 리뷰는 PASS지만 Task가 ${task.status} 상태로 끝났습니다.`,
      );
    }
    const evidence = completionEvidenceOf(task, managed, criteria);
    if (!evidence.ok) return stopWithIssues("INSUFFICIENT_EVIDENCE", evidence.detail);
    return {
      kind: "COMPLETE",
      evidence: chain.taskIds.length === 1 ? null : evidence.evidence,
      issueOccurrences,
    };
  }

  const repeated = issueOccurrences.filter((o) => o.count >= MANAGED_FOLLOW_UP_REPEAT_LIMIT);
  if (repeated.length > 0) {
    return stopWithIssues(
      "REPEATED_ISSUE",
      [
        `같은 이슈가 ${String(MANAGED_FOLLOW_UP_REPEAT_LIMIT)}번째 발견되어 자동 후속을 멈췄습니다.`,
        ...repeated.map(describeOccurrence),
      ].join("\n"),
    );
  }

  if (chain.taskIds.length - 1 >= MANAGED_FOLLOW_UP_MAX_ITERATIONS) {
    return stopWithIssues(
      "ITERATION_LIMIT",
      `후속 수정이 전체 상한 ${String(MANAGED_FOLLOW_UP_MAX_ITERATIONS)}회에 도달했지만 리뷰가 아직 WARNING입니다.`,
    );
  }

  return { kind: "FOLLOW_UP", review, issueOccurrences };
}

function toChainMember(task: Task, resolvedTaskIds: string[]): TaskChainMember {
  const step = lastReviewStep(task);
  const review = step?.status === "SUCCESS" ? step.result?.review : null;
  const iteration = task.managedFollowUp?.iteration ?? 0;
  return {
    taskId: task.id,
    jobId: task.jobId,
    role: iteration === 0 ? "ROOT" : "FOLLOW_UP",
    iteration,
    status: task.status,
    reviewResult: review?.result ?? null,
    issueCount: review?.issues.length ?? 0,
    autoResolved: resolvedTaskIds.includes(task.id),
  };
}

/**
 * 체인 조회 응답. 체인 소속은 Task에 서버가 남긴 `managedFollowUp`만으로 판단하고
 * `parentTaskId`는 보지 않는다 — 그 값은 외부 입력으로도 채워질 수 있다.
 */
export function buildTaskChainView(
  task: Task,
  getTask: (id: string) => Task | undefined,
): TaskChainView {
  const root = task.managedFollowUp ? getTask(task.managedFollowUp.rootTaskId) : undefined;
  const chain = root?.managedFollowUp?.chain;
  if (!root || !chain) {
    return {
      managed: false,
      rootTaskId: task.id,
      rootJobId: task.jobId,
      status: null,
      needsDecision: false,
      stopReason: null,
      stopReasonLabel: null,
      stopDetail: null,
      iterationCount: 0,
      maxIterations: MANAGED_FOLLOW_UP_MAX_ITERATIONS,
      repeatLimit: MANAGED_FOLLOW_UP_REPEAT_LIMIT,
      tasks: [toChainMember(task, [])],
      repeatedIssues: [],
      finalSummary: null,
    };
  }

  const members = collectChainMembers(chain, getTask);
  return {
    managed: true,
    rootTaskId: root.id,
    rootJobId: root.jobId,
    status: chain.status,
    needsDecision: chain.status === "STOPPED",
    stopReason: chain.stopReason,
    stopReasonLabel: chain.stopReason
      ? MANAGED_FOLLOW_UP_STOP_REASON_LABEL[chain.stopReason]
      : null,
    stopDetail: chain.stopDetail,
    iterationCount: chain.taskIds.length - 1,
    maxIterations: MANAGED_FOLLOW_UP_MAX_ITERATIONS,
    repeatLimit: MANAGED_FOLLOW_UP_REPEAT_LIMIT,
    tasks: members.map((member) => toChainMember(member, chain.resolvedTaskIds)),
    repeatedIssues: chain.issueOccurrences.filter((o) => o.count >= 2),
    finalSummary: chain.finalSummary,
  };
}
