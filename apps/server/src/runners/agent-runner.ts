import type { AcceptanceCriterion, WorkflowStep } from "@ai-task-router/shared";
import { runClaudeStep } from "./claude/claude-runner";
import { runCodexStep } from "./codex/codex-runner";
import type { AgentRunHandle, AgentRunOutcome, RunnerLogLine } from "./agent-types";
import type { ManagedReviewContext } from "./review-prompt";

/**
 * Single entry point the Workflow Executor uses to run one Step — dispatches
 * to the right agent's runner. Neither the executor nor MCP ever spawns
 * Claude/Codex commands directly; this (and the runner modules it delegates
 * to) is the only place that does.
 */
function runWorkflowStep(
  step: Pick<WorkflowStep, "agent" | "action" | "permission" | "model">,
  instruction: string,
  taskTitle: string,
  cwd: string,
  taskDir: string,
  onLog: (line: RunnerLogLine) => void,
  acceptanceCriteria?: AcceptanceCriterion[] | null,
  implementationReport?: string | null,
  managedReviewContext?: ManagedReviewContext | null,
): { handle: AgentRunHandle; result: Promise<AgentRunOutcome> } {
  if (step.agent === "claude") {
    return runClaudeStep(
      step.action,
      step.permission,
      step.model ?? null,
      instruction,
      taskTitle,
      cwd,
      onLog,
      acceptanceCriteria,
      implementationReport,
      managedReviewContext,
    );
  }
  return runCodexStep(
    step.action,
    step.permission,
    step.model ?? null,
    instruction,
    taskTitle,
    cwd,
    taskDir,
    onLog,
    acceptanceCriteria,
    implementationReport,
    managedReviewContext,
  );
}

/**
 * 실행기가 Step을 돌릴 때 거치는 단일 지점. 객체로 감싼 이유는 테스트가 Claude/Codex
 * CLI 없이 실행기 전체 흐름을 돌릴 수 있게 `run`을 바꿔 끼우기 위해서다.
 */
export const workflowStepRunner = { run: runWorkflowStep };
