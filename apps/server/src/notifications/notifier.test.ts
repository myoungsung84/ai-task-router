import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildMacNotificationCommand, notifierBackendFor } from "./notifier";

describe("buildMacNotificationCommand", () => {
  it("스크립트는 고정이고 제목과 본문은 인자로만 넘긴다", () => {
    const hostile = {
      title: 'x" & (do shell script "id") & "',
      message: '$(id); `id` \\" end run',
    };

    const { command, args } = buildMacNotificationCommand(hostile);
    const script = args.filter((_, index) => index % 2 === 1 && index < 6);

    assert.equal(command, "/usr/bin/osascript");
    assert.deepEqual(script, [
      "on run argv",
      "display notification (item 2 of argv) with title (item 1 of argv)",
      "end run",
    ]);
    assert.deepEqual(args.slice(6), [hostile.title, hostile.message]);
    assert.equal(
      script.some((line) => line.includes("id")),
      false,
    );
  });

  it("옵션으로 읽힐 수 있는 선두 하이픈과 제어 문자를 무력화하고 길이를 줄인다", () => {
    const { args } = buildMacNotificationCommand({
      title: "-e\ndo shell script",
      message: "가".repeat(500),
    });

    assert.equal(args[6], " -e do shell script");
    assert.equal(args[7]?.length, 200);
  });
});

describe("notifierBackendFor", () => {
  it("일반 Task 알림(제목·경로 포함)은 이전처럼 Windows에서만 띄우고 macOS에는 내보내지 않는다", () => {
    assert.equal(notifierBackendFor("task", "win32"), "windows");
    assert.equal(notifierBackendFor("task", "darwin"), "noop");
    assert.equal(notifierBackendFor("task", "linux"), "noop");
  });

  it("관리형 체인 알림(Job ID·사유 라벨만)은 Windows와 macOS에서 띄운다", () => {
    assert.equal(notifierBackendFor("managed-chain", "win32"), "windows");
    assert.equal(notifierBackendFor("managed-chain", "darwin"), "mac");
    assert.equal(notifierBackendFor("managed-chain", "linux"), "noop");
  });
});
