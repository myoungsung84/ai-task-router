import {
  MANAGED_FOLLOW_UP_STOP_REASON_LABEL,
  isTerminalStatus,
  roleOverridesFromWorkflow,
  type ManagedFollowUpChain,
  type ManagedFollowUpStopReason,
  type ReviewOutcome,
  type Task,
} from "@ai-task-router/shared";
import { taskStore } from "./task-store";
import { emitSystemLog, taskService, TaskServiceError } from "./task-service";
import { taskEventBus } from "../stream/event-bus";
import { getCurrentBranch } from "../git/git-manager";
import { managedChainNotifier } from "../notifications/notifier";
import { generateHistoryForTask } from "../history/history-service";
import { buildManagedFollowUpInstruction } from "./follow-up-builder";
import { chainCriteriaOf, collectChainMembers, decideManagedNextStep } from "./managed-follow-up";

/**
 * 관리형 후속 작업 체인의 실행 담당.
 *
 * Task 하나가 끝날 때마다 `settleManagedTask`가 불리고, 여기서만 체인 상태가 바뀐다.
 * AI 클라이언트의 폴링이나 재호출에 기대지 않는다 — 다음 Task를 만드는 것도, 멈추는
 * 것도, 조상 WARNING을 완료 처리하는 것도 서버가 스스로 한다.
 *
 * 지키는 것은 둘이다. 같은 결과를 두 번 처리하지 않는다(판정 전에 `evaluatedTaskIds`에
 * 먼저 기록한다). 근거 없이 완료라고 말하지 않는다(체인을 COMPLETED로 적는 것은 조상
 * 처리까지 끝난 뒤다).
 */

interface ActiveChain {
  task: Task;
  root: Task;
  chain: ManagedFollowUpChain;
}

function activeChainOf(taskId: string): ActiveChain | null {
  const task = taskStore.get(taskId);
  const root = task?.managedFollowUp ? taskStore.get(task.managedFollowUp.rootTaskId) : undefined;
  const chain = root?.managedFollowUp?.chain;
  if (!task || !root || !chain || chain.status !== "ACTIVE") return null;
  return { task, root, chain };
}

/** 이 Task의 종료가 체인의 중간 결과인지. 중간 알림, 삭제, 수동 완료 처리를 막는 데 쓴다. */
export function isInActiveManagedChain(taskId: string): boolean {
  return Boolean(activeChainOf(taskId));
}

/**
 * 관리형 체인의 Task를 지금 시작하면 안 되는 이유. 시작해도 되면 null.
 *
 * 체인 Task의 쓰기 실행은 서버가 그 결과를 판정할 수 있을 때만 허용한다: 체인이 ACTIVE이고,
 * 그 Task가 체인의 마지막이며, 아직 한 번도 실행·판정되지 않았을 때다. 멈춘 체인의 대기·실패
 * Task를 다시 시작하면 결과를 판정할 체인이 없는 채로 파일만 고쳐지고, 조상 WARNING과
 * 체인의 중단 사유는 그대로 남아 서로 어긋난다.
 */
export function managedStartBlockReason(task: Task): string | null {
  const link = task.managedFollowUp;
  if (!link) return null;

  const chain = taskStore.get(link.rootTaskId)?.managedFollowUp?.chain;
  if (!chain || chain.status !== "ACTIVE") {
    return (
      "자동 후속 체인이 이미 끝났거나 멈춘 Task는 다시 시작할 수 없습니다. " +
      "이어서 진행하려면 후속 작업으로 새 Task를 만드세요."
    );
  }
  const awaitingFirstRun =
    task.status === "QUEUED" &&
    chain.taskIds.at(-1) === task.id &&
    !chain.evaluatedTaskIds.includes(task.id);
  if (!awaitingFirstRun) {
    return "자동 후속이 진행 중인 체인의 Task는 서버가 정한 순서로만 실행됩니다.";
  }
  return null;
}

/**
 * 체인 상태를 최초 Task에 적는다. 최초 Task 자신의 상태는 바뀌지 않아도 `status` 이벤트를
 * 한 번 내보낸다 — 최초 Task의 상세 화면은 실행이 끝난 뒤에도 스트림을 열어 두고 있고,
 * 이 신호가 없으면 그 뒤에 체인이 끝나거나 멈춘 사실을 화면이 알 길이 없다.
 */
function saveChain(rootId: string, chain: ManagedFollowUpChain): ManagedFollowUpChain {
  const saved = { ...chain, updatedAt: new Date().toISOString() };
  const root = taskStore.update(rootId, {
    managedFollowUp: { rootTaskId: rootId, iteration: 0, chain: saved },
  });
  if (root) {
    taskEventBus.publish(rootId, { type: "status", status: root.status, workflow: root.workflow });
  }
  return saved;
}

/**
 * 최종 결과와 판단 필요 시에만 보내는 OS 알림. 서버가 실행 중인 PC에만 표시되며
 * 요청한 AI 대화로는 전달되지 않는다. Job ID·횟수·사유 라벨만 싣고 지시사항이나
 * 리뷰 원문은 넣지 않는다.
 */
function notifyChainOutcome(rootJobId: string, chain: ManagedFollowUpChain): void {
  const iterations = `후속 수정 ${String(chain.taskIds.length - 1)}회`;
  if (chain.status === "COMPLETED") {
    managedChainNotifier.notify({
      title: "[ai-task-router] ✅ 자동 후속 완료",
      message: `${rootJobId} · ${iterations} · 최종 리뷰 PASS`,
    });
    return;
  }
  const reason = chain.stopReason ? MANAGED_FOLLOW_UP_STOP_REASON_LABEL[chain.stopReason] : "";
  managedChainNotifier.notify({
    title: "[ai-task-router] ⚠ 판단 필요",
    message: `${rootJobId} · ${iterations} · ${reason}`,
  });
}

function refreshHistory(task: Task): void {
  void generateHistoryForTask(task).catch((err: unknown) => {
    console.error(`[managed-follow-up] ${task.id} history 갱신 실패:`, err);
  });
}

/**
 * 멈춘 체인의 마지막 Task가 READY로 남아 있으면 WARNING으로 바꾼다.
 *
 * 리뷰가 생략됐거나(변경사항 없음) 서버가 그 PASS를 믿지 못해 멈춘 경우, 실행기는 이미
 * 그 Task를 READY로 끝냈다. 그대로 두면 체인은 "판단 필요"인데 Task는 목록에서 완료로
 * 보인다. 리뷰 원본과 Step 결과는 건드리지 않는다.
 */
function flagUnverifiedReady(chain: ManagedFollowUpChain, label: string): void {
  const last = taskStore.get(chain.taskIds.at(-1) ?? "");
  if (!last || last.status !== "READY") return;

  const updated = taskStore.update(last.id, { status: "WARNING" });
  if (!updated) return;
  taskEventBus.publish(updated.id, {
    type: "status",
    status: "WARNING",
    workflow: updated.workflow,
  });
  emitSystemLog(
    updated.id,
    `자동 후속이 이 결과를 완료로 확인하지 못해(${label}) 확인 필요 상태로 표시했습니다.`,
  );
  refreshHistory(updated);
}

function stopChain(
  root: Task,
  chain: ManagedFollowUpChain,
  reason: ManagedFollowUpStopReason,
  detail: string,
): void {
  const label = MANAGED_FOLLOW_UP_STOP_REASON_LABEL[reason];
  flagUnverifiedReady(chain, label);
  const stopped = saveChain(root.id, {
    ...chain,
    status: "STOPPED",
    stopReason: reason,
    stopDetail: detail,
    finalSummary: `후속 수정 ${String(chain.taskIds.length - 1)}회 후 중단 — ${label}. ${detail}`,
  });
  emitSystemLog(root.id, `자동 후속을 멈췄습니다 (${label}). 사람의 판단이 필요합니다.`);
  notifyChainOutcome(root.jobId, stopped);
}

/** 조상 WARNING을 READY로 바꾼다. 리뷰 원본과 Step 결과는 건드리지 않고 근거만 덧붙인다. */
function resolveAncestorWarnings(
  chain: ManagedFollowUpChain,
  finalTask: Task,
  evidence: string,
): Task[] {
  const resolved: Task[] = [];
  for (const id of chain.taskIds) {
    const ancestor = taskStore.get(id);
    if (!ancestor || ancestor.id === finalTask.id || ancestor.status !== "WARNING") continue;

    const updated = taskStore.update(ancestor.id, {
      status: "READY",
      managedResolution: {
        resolvedAt: new Date().toISOString(),
        resolvedByTaskId: finalTask.id,
        evidence,
      },
    });
    if (!updated) continue;

    taskEventBus.publish(updated.id, {
      type: "status",
      status: "READY",
      workflow: updated.workflow,
    });
    emitSystemLog(updated.id, `자동 후속 결과로 완료 처리했습니다. 근거: ${evidence}`);
    refreshHistory(updated);
    resolved.push(updated);
  }
  return resolved;
}

function completeChain(
  root: Task,
  chain: ManagedFollowUpChain,
  finalTask: Task,
  evidence: string | null,
): void {
  const resolved = evidence ? resolveAncestorWarnings(chain, finalTask, evidence) : [];
  const iterations = chain.taskIds.length - 1;
  const finalSummary =
    iterations === 0
      ? `${finalTask.jobId} 최초 리뷰가 PASS여서 후속 수정 없이 끝났습니다.`
      : `후속 수정 ${String(iterations)}회 만에 ${finalTask.jobId} 최종 재리뷰가 PASS했습니다.` +
        (resolved.length > 0
          ? ` ${resolved.map((t) => t.jobId).join(", ")}의 WARNING을 완료 처리했습니다.`
          : "");

  const completed = saveChain(root.id, {
    ...chain,
    status: "COMPLETED",
    resolvedTaskIds: resolved.map((t) => t.id),
    finalSummary,
  });
  emitSystemLog(root.id, `자동 후속이 끝났습니다. ${finalSummary}`);
  notifyChainOutcome(root.jobId, completed);
}

/**
 * 후속 수정 Task를 만들고 시작한다. 브랜치는 넘기지 않는다 — 최초 Task가 이미 준비한
 * 브랜치의 working tree를 그대로 이어 쓰며, 서버가 checkout을 다시 하지 않는다. 대신
 * 그 사이 브랜치가 바뀌었으면 엉뚱한 브랜치를 고치게 되므로 시작하지 않는다.
 */
async function startFollowUp(
  root: Task,
  chain: ManagedFollowUpChain,
  latest: Task,
  review: ReviewOutcome,
): Promise<void> {
  const expectedBranch = root.gitInfo?.resolvedBranch;
  if (expectedBranch && (await getCurrentBranch(root.projectPath)) !== expectedBranch) {
    stopChain(
      root,
      chain,
      "BRANCH_CHANGED",
      `작업 브랜치가 최초 실행 때(${expectedBranch})와 달라 후속 수정을 시작하지 않았습니다.`,
    );
    return;
  }

  const criteria = chainCriteriaOf(collectChainMembers(chain, (id) => taskStore.get(id)));
  const iteration = chain.taskIds.length;

  const followUp = taskService.createTask(
    {
      title: `[자동 후속 ${String(iteration)}] ${root.title}`,
      projectPath: root.projectPath,
      instruction: buildManagedFollowUpInstruction({
        root,
        latest,
        review,
        criteria,
        iteration,
        issueOccurrences: chain.issueOccurrences,
      }),
      purpose: "implement",
      roleOverrides: roleOverridesFromWorkflow(root.workflow.steps),
      parentTaskId: latest.id,
      linkKind: "fix_and_rereview",
      acceptanceCriteria: criteria.length > 0 ? criteria : null,
      reviewLoopCount: iteration,
    },
    { managedLink: { rootTaskId: root.id, iteration } },
  );
  saveChain(root.id, { ...chain, taskIds: [...chain.taskIds, followUp.id] });
  emitSystemLog(
    latest.id,
    `리뷰 WARNING에 대한 자동 후속 수정 ${followUp.jobId}을(를) 시작합니다.`,
  );
  await taskService.startTask(followUp.id);
}

async function evaluateSettledTask(taskId: string): Promise<void> {
  const active = activeChainOf(taskId);
  if (!active) return;
  const { task, root, chain } = active;
  if (!isTerminalStatus(task.status)) return;
  if (chain.taskIds.at(-1) !== task.id || chain.evaluatedTaskIds.includes(task.id)) return;

  const members = collectChainMembers(chain, (id) => taskStore.get(id));
  const decision = decideManagedNextStep(task, chain, chainCriteriaOf(members));

  // 판정을 실행에 옮기기 전에 먼저 적는다. 같은 종료 신호가 다시 들어와도 위의
  // `evaluatedTaskIds` 검사에서 걸러져 후속 Task가 두 번 만들어지지 않는다.
  const claimed = saveChain(root.id, {
    ...chain,
    evaluatedTaskIds: [...chain.evaluatedTaskIds, task.id],
    issueOccurrences: decision.issueOccurrences,
  });

  if (decision.kind === "STOP") {
    stopChain(root, claimed, decision.reason, decision.detail);
    return;
  }
  if (decision.kind === "COMPLETE") {
    completeChain(root, claimed, task, decision.evidence);
    return;
  }
  await startFollowUp(root, claimed, task, decision.review);
}

/** 판정·후속 시작 도중 오류가 나면 체인을 ACTIVE로 남겨 두지 않는다. 대기 중인 후속 Task도 정리한다. */
function abortChainAfterError(taskId: string, err: unknown): void {
  console.error(`[managed-follow-up] ${taskId} 자동 후속 처리 중 오류:`, err);
  const active = activeChainOf(taskId);
  if (!active) return;

  stopChain(
    active.root,
    active.chain,
    "START_FAILED",
    err instanceof TaskServiceError
      ? err.message
      : "후속 작업을 만들거나 시작하는 중 오류가 발생했습니다. 서버 로그를 확인하세요.",
  );
  const last = taskStore.get(active.chain.taskIds.at(-1) ?? "");
  if (last && last.id !== taskId && last.status === "QUEUED") taskService.cancelTask(last.id);
}

/**
 * Task가 종료 상태에 도달한 모든 경로(실행 종료, 대기 중 취소, 예기치 못한 실행 오류)에서
 * 호출한다. 관리형 체인에 속하지 않거나 이미 끝난 체인의 Task면 아무 일도 하지 않는다.
 */
export async function settleManagedTask(taskId: string): Promise<void> {
  try {
    await evaluateSettledTask(taskId);
  } catch (err: unknown) {
    abortChainAfterError(taskId, err);
  }
}

/**
 * 서버 기동 시 한 번 호출한다. 이전 프로세스가 진행하던 체인은 누가 다음 판정을 내릴지
 * 기억하는 프로세스가 사라졌으므로 이어 가지 않고 멈춘다 — 중단된 실행을 근거로 후속을
 * 만들거나 완료 처리하는 것보다 사람에게 넘기는 쪽이 안전하다. 아직 시작하지 않은
 * 최초 Task뿐인 체인은 그대로 둔다.
 */
export function stopInterruptedManagedChains(): string[] {
  const stopped: string[] = [];
  for (const root of taskStore.list()) {
    const chain = root.managedFollowUp?.chain;
    if (!chain || chain.status !== "ACTIVE") continue;
    if (chain.taskIds.length === 1 && root.status === "QUEUED") continue;

    stopChain(
      root,
      chain,
      "SERVER_RESTARTED",
      "서버가 재시작되어 자동 후속을 이어 가지 않습니다. 마지막 Task의 상태를 확인하세요.",
    );
    stopped.push(root.jobId);
  }
  return stopped;
}
