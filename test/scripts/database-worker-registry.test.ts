import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  databaseWorkerCoreTestFiles,
  isDatabaseWorkerCoreTestFile,
} from "../vitest/vitest.database-worker-core-paths.mjs";

describe("database-worker test routing registry", () => {
  it("routes only existing test files", () => {
    expect(databaseWorkerCoreTestFiles.filter((file) => !existsSync(file))).toEqual([]);
  });

  it("contains no duplicate file routes", () => {
    expect(new Set(databaseWorkerCoreTestFiles).size).toBe(databaseWorkerCoreTestFiles.length);
  });

  it.each([
    "src/channels/message/ingress-monitor.retry-age.test.ts",
    "src/state/agent-database-admission.test.ts",
    "src/agents/prepared-model-runtime.hot-reload-dispatch.test.ts",
    "src/wizard/setup.inference-recovery.integration.test.ts",
    "src/auto-reply/reply/commands-acp.owner.test.ts",
    "src/auto-reply/reply/commands-config.owner.test.ts",
    "src/auto-reply/reply/commands-session-restart.test.ts",
    "src/auto-reply/reply/dispatch-from-config.reply-dispatch-scope.test.ts",
    "src/auto-reply/reply/directive-handling.mixed-inline.test.ts",
    "src/auto-reply/reply/directive-handling.model.test.ts",
    "src/auto-reply/reply/get-reply-native-slash-fast-path.test.ts",
  ])("keeps %s on the forked database-worker route exactly once", (file) => {
    expect(databaseWorkerCoreTestFiles.filter((entry) => entry === file)).toEqual([file]);
    expect(isDatabaseWorkerCoreTestFile(file)).toBe(true);
  });
});
