import assert from "node:assert/strict";
import childProcess, { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { config } from "../../config";
import { runCodexStep } from "./codex-runner";

it("stores the Codex review request without claiming a served model from usage-only events", async (t) => {
  const previous = config.codexModel;
  config.codexModel = "configured-review-model";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-codex-review-"));
  t.after(() => {
    config.codexModel = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const child = new ChildProcess();
  const stdout = new PassThrough();
  Object.defineProperty(child, "stdout", { value: stdout });
  child.stdin = new PassThrough();
  const spawn = t.mock.method(childProcess, "spawn", () => child);
  const run = runCodexStep("review", "read-only", null, "Review", "Task", dir, dir, () => {});
  fs.writeFileSync(
    path.join(dir, "codex-last-message.json"),
    JSON.stringify({ result: "PASS", issues: [] }),
  );
  stdout.write(
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } }) +
      "\n",
  );
  child.emit("close", 0);
  const outcome = await run.result;
  assert.equal(outcome.review?.result, "PASS");
  assert.deepEqual(outcome.modelObservation, { requested: "configured-review-model", used: null });
  const args = spawn.mock.calls[0]?.arguments[1] as string[];
  assert.equal(args[args.indexOf("-m") + 1], "configured-review-model");
});
