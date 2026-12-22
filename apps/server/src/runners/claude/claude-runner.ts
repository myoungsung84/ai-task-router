import type { AcceptanceCriterion, StepAction, StepPermission } from "@ai-task-router/shared";
import { config } from "../../config";
import { safeSpawn, killProcessTree } from "../common/process-utils";
import { classifyFailure, runFailure, type RunFailureKind } from "../common/run-failure";
import { buildReviewPrompt, parseReviewJson, type ManagedReviewContext } from "../review-prompt";
import type { AgentRunHandle, AgentRunOutcome, RunnerLogLine } from "../agent-types";

function splitLines(buffer: { partial: string }, chunk: string): string[] {
  const combined = buffer.partial + chunk;
  const parts = combined.split(/\r?\n/);
  buffer.partial = parts.pop() ?? "";
  return parts;
}

/**
 * How much of a review answer is kept for parsing.
 *
 * This exists because the tail kept for the human-readable `summary` used to
 * be the *same* buffer the review JSON was parsed from — 4000 characters. A
 * review with eight Acceptance Criteria runs past that, so the JSON arrived
 * with its opening brace cut off and every such review failed to parse while
 * the CLI reported success. The two buffers are now separate: the summary is
 * still a short tail, and this is a bound that no real review reaches.
 *
 * It is a memory bound, not a format limit. When it is hit the run reports
 * RESPONSE_TRUNCATED rather than a parse failure, because the answer was
 * fine and this app is what dropped part of it.
 */
const REVIEW_OUTPUT_LIMIT = 2_000_000;

/** The last N characters, for a glance at what the agent said without opening full logs. */
const SUMMARY_TAIL_LIMIT = 4000;

/**
 * Claude, as either an implement/analyze agent or a reviewer — Claude is not
 * pinned to one role. `permission` picks the CLI's permission mode:
 * 쓰기 작업은 기본적으로 Claude 설정을 따르고, CLAUDE_PERMISSION_MODE로 재정의한다.
 * 읽기 전용 작업은 해당 설정과 무관하게 plan 모드로 편집을 차단한다.
 *
 * The instruction is always passed as a single argv element (never
 * interpolated into a shell string), so nothing in it can break out into a
 * shell command.
 */
export function runClaudeStep(
  action: StepAction,
  permission: StepPermission,
  model: string | null,
  instruction: string,
  taskTitle: string,
  cwd: string,
  onLog: (line: RunnerLogLine) => void,
  acceptanceCriteria?: AcceptanceCriterion[] | null,
  implementationReport?: string | null,
  managedReviewContext?: ManagedReviewContext | null,
): { handle: AgentRunHandle; result: Promise<AgentRunOutcome> } {
  const prompt =
    action === "review"
      ? buildReviewPrompt(
          taskTitle,
          instruction,
          acceptanceCriteria,
          implementationReport,
          managedReviewContext,
        )
      : instruction;
  const permissionMode = permission === "write" ? config.claudePermissionMode : "plan";

  const args = ["-p", prompt, "--output-format", "stream-json", "--verbose"];
  if (permissionMode) args.push("--permission-mode", permissionMode);
  if (model) args.push("--model", model);
  const child = safeSpawn(config.claudeBin, args, { cwd });

  let cancelled = false;
  const stdoutBuf = { partial: "" };
  const stderrBuf = { partial: "" };
  let tailSummary = "";
  // Kept whole (up to REVIEW_OUTPUT_LIMIT) so the review JSON is parsed from
  // the full answer rather than from the summary tail.
  let reviewOutput = "";
  let reviewOutputTruncated = false;
  // Both streams feed failure classification: the CLI prints "usage limit
  // reached" and login prompts on either one depending on version.
  const failureLines: string[] = [];

  const appendOutput = (line: string) => {
    tailSummary = (tailSummary + "\n" + line).slice(-SUMMARY_TAIL_LIMIT);
    if (reviewOutput.length >= REVIEW_OUTPUT_LIMIT) {
      reviewOutputTruncated = true;
      return;
    }
    reviewOutput += (reviewOutput ? "\n" : "") + line;
    if (reviewOutput.length > REVIEW_OUTPUT_LIMIT) {
      reviewOutput = reviewOutput.slice(0, REVIEW_OUTPUT_LIMIT);
      reviewOutputTruncated = true;
    }
  };

  let sawStructuredEvent = false;
  let sawResult = false;
  let reportedError = false;
  const usedModels = new Set<string>();
  const emitText = (text: string) => {
    for (const line of text.split(/\r?\n/)) {
      if (!line.length) continue;
      onLog({ stream: "stdout", text: line });
      appendOutput(line);
      failureLines.push(line);
    }
  };

  const consumeStdout = (line: string) => {
    if (!line.length) return;
    let event: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value !== "object" || value === null || !("type" in value)) {
        if (!sawStructuredEvent) emitText(line);
        return;
      }
      event = value as Record<string, unknown>;
    } catch {
      // Preserve diagnostics or output from old/test CLI wrappers, without
      // passing malformed stream envelopes into the review JSON parser.
      if (!sawStructuredEvent) emitText(line);
      return;
    }

    sawStructuredEvent = true;
    if (event.type !== "result") return;
    sawResult = true;
    reportedError =
      event.is_error === true ||
      (typeof event.subtype === "string" && event.subtype.startsWith("error_"));
    // The request alias and session init model are not evidence of usage.
    if (
      typeof event.modelUsage === "object" &&
      event.modelUsage !== null &&
      !Array.isArray(event.modelUsage)
    ) {
      for (const [id, usage] of Object.entries(event.modelUsage)) {
        if (typeof usage !== "object" || usage === null || Array.isArray(usage)) continue;
        const { canonicalModel } = usage as { canonicalModel?: unknown };
        const modelId =
          typeof canonicalModel === "string" && canonicalModel.trim()
            ? canonicalModel.trim()
            : id.trim();
        if (modelId) usedModels.add(modelId);
      }
    }
    // Only the final answer is the review payload (never tool/assistant events).
    if (typeof event.result === "string") emitText(event.result);
    if (Array.isArray(event.errors)) {
      for (const error of event.errors) if (typeof error === "string") emitText(error);
    }
  };

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");

  child.stdout?.on("data", (chunk: string) => {
    for (const line of splitLines(stdoutBuf, chunk)) consumeStdout(line);
  });

  child.stderr?.on("data", (chunk: string) => {
    for (const line of splitLines(stderrBuf, chunk)) {
      if (line.length === 0) continue;
      onLog({ stream: "stderr", text: line });
      failureLines.push(line);
    }
  });

  const result = new Promise<AgentRunOutcome>((resolve) => {
    const failureKind = (): RunFailureKind =>
      cancelled ? "CANCELLED" : (classifyFailure(failureLines) ?? "EXECUTION_FAILED");

    const finish = (exitCode: number | null) => {
      // A trailing chunk with no newline stays in `partial`. It used to be
      // logged but never appended, so when the CLI ended its output without a
      // final newline the last line — the end of the JSON — was dropped from
      // what got parsed.
      if (stdoutBuf.partial) {
        consumeStdout(stdoutBuf.partial);
        stdoutBuf.partial = "";
      }
      if (stderrBuf.partial) {
        onLog({ stream: "stderr", text: stderrBuf.partial });
        failureLines.push(stderrBuf.partial);
        stderrBuf.partial = "";
      }

      const exited =
        !cancelled && exitCode === 0 && !reportedError && (!sawStructuredEvent || sawResult);
      const modelObservation = {
        requested: model || null,
        used: usedModels.size ? [...usedModels] : null,
      };
      const summary = tailSummary.trim() || null;

      if (action !== "review") {
        resolve({
          modelObservation,
          exitCode,
          success: exited,
          cancelled,
          summary,
          review: null,
          failure: exited ? null : runFailure(failureKind()),
        });
        return;
      }

      if (!exited) {
        const failure = runFailure(failureKind());
        if (!cancelled) {
          onLog({
            stream: "stderr",
            text: `CLAUDE_REVIEW_FAILED(${failure.kind}): ${failure.message} (exitCode=${String(exitCode)})`,
          });
        }
        resolve({
          modelObservation,
          exitCode,
          success: false,
          cancelled,
          summary,
          review: null,
          failure,
        });
        return;
      }

      const parsed = parseReviewJson(reviewOutput);
      if (parsed.ok) {
        resolve({
          modelObservation,
          exitCode,
          success: true,
          cancelled,
          summary,
          review: parsed.review,
          failure: null,
        });
        return;
      }

      // Exited cleanly, but the answer is not a usable review result.
      // Truncation is named as truncation rather than folded into a parse
      // failure: the review may have been perfect and this app is what lost
      // part of it, so the two point at different fixes.
      const failure = runFailure(
        reviewOutputTruncated
          ? "RESPONSE_TRUNCATED"
          : (classifyFailure(failureLines) ?? parsed.kind),
      );
      onLog({
        stream: "stderr",
        text: `CLAUDE_REVIEW_UNUSABLE(${failure.kind}): ${failure.message}`,
      });
      resolve({
        modelObservation,
        exitCode,
        success: false,
        cancelled,
        summary,
        // Never null and never PASS: an answer nobody could read must surface
        // as something a person has to look at.
        review: {
          result: "WARNING",
          issues: [
            {
              severity: "high",
              // Explicitly OTHER, never left undefined — this is a failure to
              // read the answer, not a finding about the code, and must never
              // be mistaken for a real Security issue.
              category: "OTHER",
              file: "",
              message: failure.message,
            },
          ],
          raw: summary,
        },
        failure,
      });
    };

    child.on("error", (err) => {
      onLog({ stream: "stderr", text: `Claude CLI 실행 오류: ${err.message}` });
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });

  const handle: AgentRunHandle = {
    pid: child.pid,
    cancel: () => {
      cancelled = true;
      killProcessTree(child.pid);
    },
  };

  return { handle, result };
}
