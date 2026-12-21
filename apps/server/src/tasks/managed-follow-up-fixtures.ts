/** 관리형 후속 작업 테스트가 함께 쓰는 합성 리뷰 응답. 실제 CLI 출력이나 저장소 내용은 담지 않는다. */

export const CRITERIA = [
  { id: "AC-1", text: "요청한 동작이 구현된다" },
  { id: "AC-2", text: "기존 동작이 바뀌지 않는다" },
];

export interface IssueFixture {
  file: string;
  message: string;
  severity?: string;
  category?: string;
  /** 리뷰어가 "같은 문제"라고 가리킨 과거 지적. 생략하면 같은 파일·문구의 과거 지적에 자동으로 잇는다. */
  priorIssueId?: string | null;
}

export interface PriorVerdictFixture {
  id: string;
  status: string;
  reason?: string | null;
}

/** 리뷰어에게 재검토 대상으로 전달된 과거 지적. 체인 기록과 리뷰 맥락 양쪽에서 만들 수 있는 최소 모양이다. */
export interface PriorIssueFixture {
  id: string;
  file: string;
  message: string;
  kind?: string;
}

export interface ReviewFixture {
  result: "PASS" | "WARNING";
  issues?: IssueFixture[];
  failedCriteria?: string[];
  gradedCriteria?: string[];
  needsClarification?: boolean;
  riskyChangeDetected?: boolean;
  /** 이전 지적 판정을 직접 적는다. 생략하면 성실한 리뷰어처럼 전달받은 전부를 판정한다. */
  priorIssues?: PriorVerdictFixture[];
  /** 응답 최상위 값을 덮어쓴다(undefined면 그 키를 뺀다). 형식이 어긋난 응답을 만들 때만 쓴다. */
  override?: Record<string, unknown>;
}

function sameIssue(issue: IssueFixture, prior: PriorIssueFixture): boolean {
  return issue.file === prior.file && issue.message === prior.message;
}

/**
 * 합성 리뷰 원문. `priorIssues`는 리뷰어가 재검토 대상으로 전달받은 과거 지적이다 — 직접
 * 지정하지 않은 판정은, 이번 issues에 같은 지적이 있으면 UNRESOLVED, 없으면 근거와 함께
 * RESOLVED로 채운다.
 */
export function reviewRaw(fixture: ReviewFixture, priorIssues: PriorIssueFixture[] = []): string {
  const graded = fixture.gradedCriteria ?? CRITERIA.map((c) => c.id);
  const reviewable = priorIssues.filter((prior) => (prior.kind ?? "ISSUE") === "ISSUE");
  const issues = (fixture.issues ?? []).map((issue) => ({
    ...issue,
    priorIssueId:
      issue.priorIssueId !== undefined
        ? issue.priorIssueId
        : (reviewable.find((prior) => sameIssue(issue, prior))?.id ?? null),
  }));
  const verdicts =
    fixture.priorIssues ??
    reviewable.map((prior) =>
      issues.some((issue) => issue.priorIssueId === prior.id)
        ? { id: prior.id, status: "UNRESOLVED", reason: "아직 같은 문제가 남아 있다" }
        : { id: prior.id, status: "RESOLVED", reason: "수정된 코드를 직접 확인했다" },
    );
  const managedAnswer = reviewable.length > 0 || fixture.priorIssues !== undefined;

  const answer: Record<string, unknown> = {
    result: fixture.result,
    issues: issues.map((issue) => ({
      severity: issue.severity ?? "medium",
      category: issue.category ?? "CODE_QUALITY",
      file: issue.file,
      location: null,
      message: issue.message,
      suggestion: null,
      ...(managedAnswer ? { priorIssueId: issue.priorIssueId } : {}),
    })),
    acceptanceCriteria: graded.map((id) => ({
      id,
      text: id,
      result: fixture.failedCriteria?.includes(id) ? "FAIL" : "PASS",
      reason: null,
    })),
    ...(managedAnswer ? { priorIssues: verdicts } : {}),
    needsClarification: fixture.needsClarification ?? false,
    riskyChangeDetected: fixture.riskyChangeDetected ?? false,
  };
  for (const [key, value] of Object.entries(fixture.override ?? {})) {
    if (value === undefined) delete answer[key];
    else answer[key] = value;
  }
  return JSON.stringify(answer);
}
