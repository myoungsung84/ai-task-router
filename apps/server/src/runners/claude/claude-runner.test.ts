import assert from "node:assert/strict";
import childProcess, { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import type { StepPermission } from "@ai-task-router/shared";
import { config } from "../../config";
import { runClaudeStep } from "./claude-runner";

const cases: {
  name: string;
  permission: StepPermission;
  override: string;
  expectedModeArgs: string[];
}[] = [
  {
    name: "쓰기 작업은 재정의가 없으면 Claude 권한 설정을 유지한다",
    permission: "write",
    override: "",
    expectedModeArgs: [],
  },
  {
    name: "쓰기 작업은 명시한 권한 모드를 전달한다",
    permission: "write",
    override: "auto",
    expectedModeArgs: ["--permission-mode", "auto"],
  },
  {
    name: "읽기 전용 작업은 쓰기 권한 재정의가 있어도 plan을 유지한다",
    permission: "read-only",
    override: "acceptEdits",
    expectedModeArgs: ["--permission-mode", "plan"],
  },
];

for (const scenario of cases) {
  it(scenario.name, async (t) => {
    const originalBin = config.claudeBin;
    const originalMode = config.claudePermissionMode;
    t.after(() => {
      config.claudeBin = originalBin;
      config.claudePermissionMode = originalMode;
    });
    config.claudeBin = process.execPath;
    config.claudePermissionMode = scenario.override;

    const child = new ChildProcess();
    const spawn = t.mock.method(childProcess, "spawn", () => child);
    const prompt = "공백과 '따옴표', $(명령)을 포함한 지시";
    const run = runClaudeStep(
      "implement",
      scenario.permission,
      "test-model",
      prompt,
      "권한 설정 검증",
      process.cwd(),
      () => {},
    );
    child.emit("close", 0);

    assert.equal((await run.result).success, true);
    assert.equal(spawn.mock.callCount(), 1);
    const call = spawn.mock.calls[0];
    assert.ok(call);
    assert.equal(call.arguments[0], process.execPath);
    assert.deepEqual(call.arguments[1], [
      "-p",
      prompt,
      "--output-format",
      "stream-json",
      "--verbose",
      ...scenario.expectedModeArgs,
      "--model",
      "test-model",
    ]);
  });
}

function mockClaudeStdout(t: TestContext) {
  const child = new ChildProcess();
  const stdout = new PassThrough();
  Object.defineProperty(child, "stdout", { value: stdout });
  t.mock.method(childProcess, "spawn", () => child);
  return { child, stdout };
}

it("records reported model IDs and parses only the terminal review answer", async (t) => {
  const { child, stdout } = mockClaudeStdout(t);
  const logs: string[] = [];
  const run = runClaudeStep(
    "review",
    "read-only",
    "opus",
    "Review",
    "Task",
    process.cwd(),
    ({ text }) => logs.push(text),
  );
  stdout.write(
    JSON.stringify({ type: "system", subtype: "init", model: "unverified-init" }) + "\n",
  );
  stdout.write(
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "not the final review" }] },
    }) + "\n",
  );
  const review = JSON.stringify({ result: "PASS", issues: [] });
  const resultLine = JSON.stringify({
    type: "result",
    subtype: "success",
    result: review,
    modelUsage: {
      "provider-opus": { canonicalModel: "claude-opus-example" },
      "secondary-model": {},
    },
  });
  stdout.write(resultLine.slice(0, 20));
  stdout.write(resultLine.slice(20)); // intentionally no final newline
  child.emit("close", 0);
  const outcome = await run.result;
  assert.equal(outcome.success, true);
  assert.equal(outcome.review?.result, "PASS");
  assert.deepEqual(outcome.modelObservation, {
    requested: "opus",
    used: ["claude-opus-example", "secondary-model"],
  });
  assert.deepEqual(logs, [review]);
});

it("does not call the init model used when no usage was reported", async (t) => {
  const { child, stdout } = mockClaudeStdout(t);
  const run = runClaudeStep(
    "implement",
    "write",
    null,
    "Implement",
    "Task",
    process.cwd(),
    () => {},
  );
  stdout.write(
    JSON.stringify({ type: "system", subtype: "init", model: "unverified-init" }) + "\n",
  );
  stdout.write(
    JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["usage limit reached"],
    }),
  );
  child.emit("close", 0);
  const outcome = await run.result;
  assert.equal(outcome.success, false);
  assert.deepEqual(outcome.modelObservation, { requested: null, used: null });
});
