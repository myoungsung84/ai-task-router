import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 테스트가 실제 `apps/server/data`를 건드리지 않게 한다. `config.ts`는 import되는 순간
 * `DATA_DIR`을 읽으므로, 테스트 파일은 다른 서버 모듈보다 **먼저** 이 파일을 import해야
 * 한다. node:test는 파일마다 프로세스를 따로 띄우므로 디렉터리도 파일마다 따로 생긴다.
 */
export const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-task-router-test-"));
process.env.DATA_DIR = testDataDir;
