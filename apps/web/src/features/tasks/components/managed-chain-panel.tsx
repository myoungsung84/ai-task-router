import Link from "next/link";
import { Alert } from "@/components/alert";
import { Badge, type Tone } from "@/components/badge";
import { TaskStatusBadge } from "./task-status-badge";
import { MANAGED_FOLLOW_UP_MAX_ITERATIONS, MANAGED_FOLLOW_UP_STOP_REASON_LABEL } from "../types";
import type { ManagedFollowUpChain, ManagedFollowUpStatus, Task, TaskListItem } from "../types";

const CHAIN_TONE: Record<ManagedFollowUpStatus, Tone> = {
  ACTIVE: "info",
  COMPLETED: "success",
  STOPPED: "danger",
};

function chainTitle(chain: ManagedFollowUpChain): string {
  const iterations = `후속 수정 ${chain.taskIds.length - 1}회`;
  if (chain.status === "ACTIVE") {
    return `자동 후속 진행 중 — ${iterations} (상한 ${MANAGED_FOLLOW_UP_MAX_ITERATIONS}회)`;
  }
  if (chain.status === "COMPLETED") return `자동 후속 완료 — ${iterations}`;
  const reason = chain.stopReason ? MANAGED_FOLLOW_UP_STOP_REASON_LABEL[chain.stopReason] : "중단";
  return `판단 필요 — ${reason} (${iterations})`;
}

/**
 * 관리형 후속 작업 체인의 현재 상태와 결과. 체인에 속한 어느 Task의 상세 화면에서도
 * 같은 내용을 보여 준다.
 *
 * 서버가 스스로 진행하는 흐름이라 여기에는 조작 버튼이 없다 — 멈춘 체인을 어떻게
 * 이어 갈지는 아래 검토 결과 배너의 기존 후속 작업 버튼으로 사람이 정한다.
 */
export function ManagedChainPanel({
  task,
  chain,
  tasks,
}: {
  task: Task;
  chain: ManagedFollowUpChain;
  tasks: TaskListItem[];
}) {
  const members = chain.taskIds
    .map((id) => tasks.find((t) => t.id === id))
    .filter((t): t is TaskListItem => Boolean(t));
  const resolvedBy = task.managedResolution
    ? tasks.find((t) => t.id === task.managedResolution?.resolvedByTaskId)
    : undefined;

  return (
    <Alert tone={CHAIN_TONE[chain.status]} title={chainTitle(chain)}>
      <div className="space-y-2">
        {chain.status === "ACTIVE" ? (
          <p>
            리뷰가 WARNING을 반환하면 서버가 후속 수정과 재검토를 이어서 실행합니다. 최종 결과나
            판단이 필요한 경우에만 알립니다.
          </p>
        ) : null}
        {chain.finalSummary ? (
          <p className="whitespace-pre-wrap break-words">{chain.finalSummary}</p>
        ) : null}
        {task.managedResolution ? (
          <p className="break-words">
            이 작업의 WARNING은 {resolvedBy?.jobId ?? "최종 재리뷰"} 결과로 자동 완료 처리됐습니다.
            근거: {task.managedResolution.evidence}
          </p>
        ) : null}
        <ul className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          {members.map((member) => (
            <li key={member.id} className="flex items-center gap-1.5">
              <Link
                href={`/tasks/${member.jobId}`}
                className={
                  member.id === task.id
                    ? "mono text-xs font-semibold text-fg"
                    : "mono text-xs text-fg-secondary hover:text-fg hover:underline"
                }
              >
                {member.jobId}
              </Link>
              <TaskStatusBadge status={member.status} />
              {chain.resolvedTaskIds.includes(member.id) ? (
                <Badge tone="success">자동 완료</Badge>
              ) : null}
            </li>
          ))}
        </ul>
      </div>
    </Alert>
  );
}
