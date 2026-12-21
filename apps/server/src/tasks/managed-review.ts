import { z } from "zod";
import type { AcceptanceCriterion, ReviewOutcome } from "@ai-task-router/shared";
import { extractLastJsonObject, parseReviewJson } from "../runners/review-prompt";

/**
 * 관리형 체인 전용의 엄격한 리뷰 판독.
 *
 * 일반 리뷰 파서(`parseReviewJson`)는 오래된 응답과 형식이 조금 어긋난 응답을 살리려고
 * 일부러 너그럽다 — 알 수 없는 심각도는 medium으로, PASS/FAIL이 아닌 채점은 PASS로
 * 읽는다. 사람이 결과를 직접 보는 일반 Task에서는 그게 맞지만, 서버가 그 결과만 보고
 * 스스로 "완료"를 선언하는 관리형 체인에서는 같은 관용이 거짓 완료가 된다. 그래서 여기서는
 * 정규화된 값이 아니라 원문을 다시 읽어, 판정을 좌우하는 값이 하나라도 명시적이지 않으면
 * 판독 자체를 실패로 돌려준다. 일반 파서는 건드리지 않는다.
 */

export type PriorIssueStatus = "RESOLVED" | "UNRESOLVED" | "UNCERTAIN";

export interface PriorIssueVerdict {
  id: string;
  status: PriorIssueStatus;
  reason: string | null;
}

export interface ManagedReview {
  /** 일반 파서가 정규화한 결과. 저장된 Step 결과와 같은 모양이다. */
  review: Pick<
    ReviewOutcome,
    | "result"
    | "issues"
    | "raw"
    | "acceptanceCriteria"
    | "needsClarification"
    | "riskyChangeDetected"
  >;
  /** 리뷰어가 적은 result 그대로. 일반 파서는 FAIL 조건이 있으면 PASS를 WARNING으로 바꾼다. */
  declaredResult: "PASS" | "WARNING";
  /** `review.issues`와 같은 순서. 리뷰어가 같은 문제라고 가리킨 과거 지적의 식별자. */
  priorIssueIds: (string | null)[];
  priorVerdicts: PriorIssueVerdict[];
}

export type ManagedReviewParseResult =
  | { ok: true; managed: ManagedReview }
  | { ok: false; kind: "PARSE_FAILED" | "INVALID"; problems: string[] };

export interface ManagedReviewExpectation {
  /** 체인이 공유하는 완료 조건. 비어 있으면 채점 대상 id는 검사하지 않는다. */
  criteria: AcceptanceCriterion[];
  /** 이 리뷰가 다시 확인했어야 하는 과거 지적의 식별자 전부. */
  priorIssueIds: string[];
}

const nonEmptyText = z.string().refine((value) => value.trim() !== "");

const strictReviewSchema = z.object({
  result: z.enum(["PASS", "WARNING"]),
  issues: z.array(
    z.object({
      severity: z.enum(["low", "medium", "high", "critical"]),
      category: z.enum(["SECURITY", "REQUIREMENT", "CODE_QUALITY", "OTHER"]),
      file: z.string(),
      message: nonEmptyText,
      priorIssueId: z.string().nullish(),
    }),
  ),
  acceptanceCriteria: z.array(
    z.object({
      id: nonEmptyText,
      result: z.enum(["PASS", "FAIL"]),
    }),
  ),
  priorIssues: z
    .array(
      z.object({
        id: nonEmptyText,
        status: z.enum(["RESOLVED", "UNRESOLVED", "UNCERTAIN"]),
        reason: z.string().nullish(),
      }),
    )
    .nullish(),
  needsClarification: z.boolean(),
  riskyChangeDetected: z.boolean(),
});

function duplicatesOf(ids: string[]): string[] {
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) duplicated.add(id);
    seen.add(id);
  }
  return [...duplicated];
}

/** 기대한 id 집합과 실제 응답의 차이를 사람이 읽을 문장으로. 문제가 없으면 빈 배열. */
function coverageProblems(label: string, expected: string[], actual: string[]): string[] {
  const problems: string[] = [];
  const duplicated = duplicatesOf(actual);
  if (duplicated.length > 0)
    problems.push(`${label} ${duplicated.join(", ")} 판정이 중복됐습니다.`);

  const actualSet = new Set(actual);
  const missing = expected.filter((id) => !actualSet.has(id));
  if (missing.length > 0) problems.push(`${label} ${missing.join(", ")} 판정이 빠졌습니다.`);

  const expectedSet = new Set(expected);
  const unknown = [...actualSet].filter((id) => !expectedSet.has(id));
  if (unknown.length > 0) {
    problems.push(`${label}에 없는 id(${unknown.join(", ")})가 판정에 들어 있습니다.`);
  }
  return problems;
}

/**
 * 원문을 엄격하게 읽는다. 구조만 본다 — 값들이 서로 모순되는지(이슈가 있는 PASS 등)는
 * 보안·위험 신호를 먼저 확인해야 하므로 `managed-follow-up.ts`의 판정 순서 안에서 따진다.
 */
export function parseManagedReview(
  raw: string,
  expectation: ManagedReviewExpectation,
): ManagedReviewParseResult {
  const legacy = parseReviewJson(raw);
  const jsonText = legacy.ok ? extractLastJsonObject(raw) : null;
  if (!legacy.ok || !jsonText) {
    return { ok: false, kind: "PARSE_FAILED", problems: ["리뷰 결과를 구조화하지 못했습니다."] };
  }

  const strict = strictReviewSchema.safeParse(JSON.parse(jsonText));
  if (!strict.success) {
    const fields = [...new Set(strict.error.issues.map((issue) => issue.path.join(".")))];
    return {
      ok: false,
      kind: "INVALID",
      problems: [`허용되지 않거나 빠진 값이 있습니다: ${fields.join(", ")}`],
    };
  }

  const data = strict.data;
  const gradedIds = data.acceptanceCriteria.map((c) => c.id.trim());
  const expectedCriteria = expectation.criteria.map((c) => c.id);
  const problems =
    expectedCriteria.length > 0
      ? coverageProblems("완료 조건", expectedCriteria, gradedIds)
      : coverageProblems("완료 조건", gradedIds, gradedIds);

  const priorVerdicts: PriorIssueVerdict[] = (data.priorIssues ?? []).map((verdict) => ({
    id: verdict.id.trim(),
    status: verdict.status,
    reason: verdict.reason?.trim() || null,
  }));
  problems.push(
    ...coverageProblems(
      "이전 지적",
      expectation.priorIssueIds,
      priorVerdicts.map((verdict) => verdict.id),
    ),
  );

  const priorIssueIds = data.issues.map((issue) => issue.priorIssueId?.trim() || null);
  const knownPrior = new Set(expectation.priorIssueIds);
  const unknownLinks = priorIssueIds.filter(
    (id): id is string => id !== null && !knownPrior.has(id),
  );
  if (unknownLinks.length > 0) {
    problems.push(
      `issues가 목록에 없는 이전 지적(${[...new Set(unknownLinks)].join(", ")})을 가리킵니다.`,
    );
  }

  if (problems.length > 0) return { ok: false, kind: "INVALID", problems };
  return {
    ok: true,
    managed: { review: legacy.review, declaredResult: data.result, priorIssueIds, priorVerdicts },
  };
}
