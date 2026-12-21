import "./test-data-dir";
import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import express from "express";
import type { Task, TaskChainView } from "@ai-task-router/shared";
import { taskRouter } from "./task-routes";
import { taskStore } from "./task-store";

/** REST 경로 검증. 임시 포트의 loopback에만 띄우며 Task를 시작하지는 않는다. */

taskStore.init();

const app = express();
app.use(express.json());
app.use("/api/tasks", taskRouter);
const server = app.listen(0, "127.0.0.1");
let baseUrl = "";

before(async () => {
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/api/tasks`;
});

after(() => {
  server.close();
});

function projectDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ai-task-router-rest-"));
}

async function postTask(body: Record<string, unknown>): Promise<Response> {
  return fetch(baseUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/tasks — managedFollowUp", () => {
  it("옵션이 없으면 응답과 저장 형태가 이전과 같다", async () => {
    const response = await postTask({
      projectPath: projectDir(),
      instruction: "일반 작업",
      purpose: "implement",
    });
    const task = (await response.json()) as Task;

    assert.equal(response.status, 201);
    assert.equal("managedFollowUp" in task, false);
  });

  it("managedFollowUp: true면 응답 Task에 체인 상태가 실린다", async () => {
    const response = await postTask({
      projectPath: projectDir(),
      instruction: "관리형 작업",
      purpose: "implement",
      managedFollowUp: true,
    });
    const task = (await response.json()) as Task;

    assert.equal(response.status, 201);
    assert.equal(task.managedFollowUp?.rootTaskId, task.id);
    assert.equal(task.managedFollowUp?.chain?.status, "ACTIVE");
  });

  it("읽기 전용 목적에 요청하면 400으로 거부한다", async () => {
    for (const purpose of ["analyze", "review"]) {
      const response = await postTask({
        projectPath: projectDir(),
        instruction: "작업",
        purpose,
        managedFollowUp: true,
      });

      assert.equal(response.status, 400);
    }
  });

  it("본문에 체인 표식을 직접 넣어도 무시하고, 불리언이 아닌 값은 거부한다", async () => {
    const forged = await postTask({
      projectPath: projectDir(),
      instruction: "작업",
      purpose: "implement",
      managedResolution: { resolvedAt: "x", resolvedByTaskId: "x", evidence: "x" },
      reviewLoopCount: 3,
    });
    const task = (await forged.json()) as Task;
    const wrongType = await postTask({
      projectPath: projectDir(),
      instruction: "작업",
      purpose: "implement",
      managedFollowUp: { rootTaskId: "T-1", iteration: 1, chain: null },
    });

    assert.equal(task.managedResolution, undefined);
    assert.equal(task.reviewLoopCount, 0);
    assert.equal(wrongType.status, 400);
  });
});

describe("GET /api/tasks/:id/chain", () => {
  it("Job ID로 조회한 체인을 돌려주고 없는 Task는 404로 답한다", async () => {
    const created = (await (
      await postTask({
        projectPath: projectDir(),
        instruction: "관리형 작업",
        purpose: "implement",
        managedFollowUp: true,
      })
    ).json()) as Task;

    const found = await fetch(`${baseUrl}/${created.jobId}/chain`);
    const missing = await fetch(`${baseUrl}/T-999999/chain`);
    const view = (await found.json()) as TaskChainView;

    assert.equal(view.managed, true);
    assert.equal(view.rootTaskId, created.id);
    assert.equal(missing.status, 404);
  });
});
