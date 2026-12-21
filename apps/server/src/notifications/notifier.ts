import { execFile } from "node:child_process";

export interface NotifyPayload {
  title: string;
  message: string;
}

export interface Notifier {
  notify(payload: NotifyPayload): void;
}

/** Just the slice of node-notifier's API this file actually calls. */
interface NodeNotifierModule {
  notify(opts: Record<string, unknown>): void;
}

/**
 * Windows toast notifications via node-notifier (SnoreToast under the hood).
 * Wrapped so that a broken/missing notification backend can never take the
 * task pipeline down with it — worst case we just log and move on.
 */
class WindowsNotifier implements Notifier {
  private backend: NodeNotifierModule | null = null;
  private failed = false;

  private load() {
    if (this.backend || this.failed) return;
    try {
      // Lazy require (rather than a static import): keeps a broken/absent
      // native dependency from crashing the server at import time. `require`
      // has no type info of its own, so the module shape is asserted here —
      // the one boundary where we trust node-notifier's own published API.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      this.backend = require("node-notifier") as NodeNotifierModule;
    } catch (err) {
      this.failed = true;
      console.warn("[notifier] node-notifier를 불러오지 못했습니다. 알림을 건너뜁니다.", err);
    }
  }

  notify(payload: NotifyPayload): void {
    this.load();
    if (!this.backend) return;
    try {
      this.backend.notify({
        title: payload.title,
        message: payload.message,
        appID: "ai-task-router",
        sound: false,
        wait: false,
      });
    } catch (err) {
      console.warn("[notifier] 알림 표시 중 오류가 발생했습니다.", err);
    }
  }
}

const MAX_NOTIFICATION_TEXT_LENGTH = 200;

/** 제어 문자를 지우고 길이를 줄인다. `-`로 시작하면 osascript가 옵션으로 읽을 수 있어 막는다. */
function toNotificationText(text: string): string {
  let cleaned = "";
  for (const ch of text) {
    cleaned += (ch.codePointAt(0) ?? 0) < 0x20 ? " " : ch;
  }
  const trimmed = cleaned.trim().slice(0, MAX_NOTIFICATION_TEXT_LENGTH);
  return trimmed.startsWith("-") ? ` ${trimmed}` : trimmed;
}

/**
 * macOS 알림 센터 호출 인자.
 *
 * 제목과 본문은 스크립트 문자열에 끼워 넣지 않고 `on run argv`의 인자로만 넘긴다.
 * 스크립트 본문은 고정된 상수이므로, Task 제목 같은 신뢰할 수 없는 텍스트에 따옴표나
 * AppleScript 구문이 들어 있어도 코드로 해석될 경로가 없다. 셸도 거치지 않는다.
 */
export function buildMacNotificationCommand(payload: NotifyPayload): {
  command: string;
  args: string[];
} {
  return {
    command: "/usr/bin/osascript",
    args: [
      "-e",
      "on run argv",
      "-e",
      "display notification (item 2 of argv) with title (item 1 of argv)",
      "-e",
      "end run",
      toNotificationText(payload.title),
      toNotificationText(payload.message),
    ],
  };
}

/** macOS 알림 센터. 표시에 실패해도 Task 흐름에는 영향을 주지 않는다. */
class MacNotifier implements Notifier {
  notify(payload: NotifyPayload): void {
    const { command, args } = buildMacNotificationCommand(payload);
    execFile(command, args, { timeout: 5000 }, (err) => {
      if (err) console.warn("[notifier] macOS 알림 표시에 실패했습니다.", err.message);
    });
  }
}

class NoopNotifier implements Notifier {
  notify(): void {
    // intentionally does nothing — fallback for other platforms/CI environments
  }
}

export type NotifierBackend = "windows" | "mac" | "noop";
export type NotificationChannel = "task" | "managed-chain";

/**
 * 어느 OS에서 어떤 알림을 실제로 띄울지.
 *
 * 일반 Task 알림(`task`)은 제목과 프로젝트 경로를 싣는다. 지금까지 Windows에서만 표시됐고,
 * macOS 알림 센터가 추가됐다고 해서 그 내용이 새로 노출되면 안 되므로 Windows에만 둔다.
 * 관리형 체인 알림(`managed-chain`)은 Job ID·횟수·사유 라벨만 실으므로 macOS에서도 띄운다.
 */
export function notifierBackendFor(
  channel: NotificationChannel,
  platform: NodeJS.Platform,
): NotifierBackend {
  if (platform === "win32") return "windows";
  if (platform === "darwin" && channel === "managed-chain") return "mac";
  return "noop";
}

function createNotifier(channel: NotificationChannel): Notifier {
  const backend = notifierBackendFor(channel, process.platform);
  if (backend === "windows") return new WindowsNotifier();
  if (backend === "mac") return new MacNotifier();
  return new NoopNotifier();
}

/** 일반 Task의 종료 알림. 제목과 경로가 실리며 Windows에서만 표시된다. */
export const notifier: Notifier = createNotifier("task");

/** 관리형 체인의 최종 결과·판단 필요 알림. Job ID와 사유 라벨만 싣는다. */
export const managedChainNotifier: Notifier = createNotifier("managed-chain");
