import "../../tasks/test-data-dir";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, it, mock } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CRITERIA } from "../../tasks/managed-follow-up-fixtures";
import { taskService } from "../../tasks/task-service";
import { taskStore } from "../../tasks/task-store";
import { createMcpServer, MCP_TOOL_NAMES } from "../mcp-server";

/**
 * MCP 도구를 실제 프로토콜로 호출한다. 네트워크 대신 SDK의 메모리 전송을 쓰고, Task
 * 시작은 기록만 하므로 CLI도 git도 실행되지 않는다.
 */

taskStore.init();

interface ToolAnswer {
  isError: boolean;
  text: string;
}

async function connect(): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createMcpServer().connect(serverTransport);
  const client = new Client({ name: "synthetic-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolAnswer> {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as { type: string; text?: string }[];
  return { isError: result.isError === true, text: content[0]?.text ?? "" };
}

function projectDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ai-task-router-mcp-"));
}

function parseAnswer<T>(answer: ToolAnswer): T {
  assert.equal(answer.isError, false, answer.text);
  return JSON.parse(answer.text) as T;
}

interface RunTaskAnswer {
  taskId: string;
  managedFollowUp: boolean;
  resultDelivery?: string;
}

beforeEach(() => {
  mock.restoreAll();
  mock.method(taskService, "startTask", (id: string) => {
    const task = taskStore.get(id);
    assert.ok(task);
    return Promise.resolve(task);
  });
});

describe("MCP run_task / run_tasks — managedFollowUp", () => {
  it("도구 목록과 입력 스키마에 managedFollowUp과 get_task_chain이 있다", async () => {
    const client = await connect();

    const { tools } = await client.listTools();

    assert.deepEqual(tools.map((t) => t.name).sort(), [...MCP_TOOL_NAMES].sort());
    const runTask = tools.find((t) => t.name === "run_task");
    assert.ok(
      runTask?.inputSchema.properties && "managedFollowUp" in runTask.inputSchema.properties,
    );
  });

  it("옵션 없이 호출하면 일반 Task를 만들고 응답에 managedFollowUp: false를 싣는다", async () => {
    const client = await connect();

    const answer = parseAnswer<RunTaskAnswer>(
      await callTool(client, "run_task", {
        projectPath: projectDir(),
        instruction: "일반 작업",
        purpose: "implement",
        acceptanceCriteria: CRITERIA,
      }),
    );

    const stored = taskStore.get(answer.taskId);
    assert.equal(answer.managedFollowUp, false);
    assert.equal(answer.resultDelivery, undefined);
    assert.equal(stored?.managedFollowUp, undefined);
    assert.equal(stored?.acceptanceCriteria, null);
  });

  it("managedFollowUp: true면 체인을 시작하고 완료 조건과 실제 전달 범위를 반영한다", async () => {
    const client = await connect();

    const answer = parseAnswer<RunTaskAnswer>(
      await callTool(client, "run_task", {
        projectPath: projectDir(),
        instruction: "관리형 작업",
        purpose: "implement",
        managedFollowUp: true,
        acceptanceCriteria: CRITERIA,
      }),
    );

    const stored = taskStore.get(answer.taskId);
    assert.equal(answer.managedFollowUp, true);
    assert.match(answer.resultDelivery ?? "", /이 대화로는 자동 전달되지 않으므로/);
    assert.equal(stored?.managedFollowUp?.chain?.status, "ACTIVE");
    assert.deepEqual(stored?.acceptanceCriteria, CRITERIA);
  });

  it("분석 목적이나 외부 지정 연결과 함께 요청하면 Task를 만들지 않고 오류를 돌려준다", async () => {
    const client = await connect();
    const before = taskStore.list().length;
    const base = { projectPath: projectDir(), instruction: "작업", managedFollowUp: true };

    const answers = [
      await callTool(client, "run_task", { ...base, purpose: "analyze" }),
      await callTool(client, "run_task", { ...base }),
      await callTool(client, "run_task", { ...base, purpose: "implement", parentTaskId: "T-1" }),
    ];

    assert.deepEqual(
      answers.map((a) => a.isError),
      [true, true, true],
    );
    assert.equal(taskStore.list().length, before);
  });

  it("run_tasks는 Task마다 요청을 따로 판정한다", async () => {
    const client = await connect();
    const dir = projectDir();

    const answer = parseAnswer<{ tasks: (Partial<RunTaskAnswer> & { error?: string })[] }>(
      await callTool(client, "run_tasks", {
        tasks: [
          { projectPath: dir, instruction: "관리형", purpose: "implement", managedFollowUp: true },
          { projectPath: dir, instruction: "일반", purpose: "analyze" },
          { projectPath: dir, instruction: "거부", purpose: "review", managedFollowUp: true },
        ],
      }),
    );

    assert.deepEqual(
      answer.tasks.map((t) => [t.managedFollowUp, typeof t.error]),
      [
        [true, "undefined"],
        [false, "undefined"],
        [undefined, "string"],
      ],
    );
  });
});

describe("MCP get_task_chain", () => {
  it("체인 상태와 Task별 대시보드 주소를 돌려준다", async () => {
    const client = await connect();
    const run = parseAnswer<RunTaskAnswer>(
      await callTool(client, "run_task", {
        projectPath: projectDir(),
        instruction: "관리형 작업",
        purpose: "implement",
        managedFollowUp: true,
      }),
    );

    const chain = parseAnswer<{
      managed: boolean;
      status: string;
      needsDecision: boolean;
      iterationCount: number;
      maxIterations: number;
      repeatLimit: number;
      tasks: { taskId: string; role: string; dashboardUrl: string }[];
    }>(await callTool(client, "get_task_chain", { taskId: run.taskId }));

    assert.equal(chain.managed, true);
    assert.equal(chain.status, "ACTIVE");
    assert.equal(chain.needsDecision, false);
    assert.deepEqual([chain.iterationCount, chain.maxIterations, chain.repeatLimit], [0, 10, 4]);
    assert.deepEqual(
      chain.tasks.map((t) => [t.taskId, t.role]),
      [[run.taskId, "ROOT"]],
    );
    assert.match(chain.tasks[0]?.dashboardUrl ?? "", /\/tasks\/T-\d+$/);
  });

  it("없는 Task는 오류로 답한다", async () => {
    const client = await connect();

    const answer = await callTool(client, "get_task_chain", { taskId: "T-999999" });

    assert.equal(answer.isError, true);
  });
});
