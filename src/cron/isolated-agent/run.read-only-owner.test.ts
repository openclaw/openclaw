import path from "node:path";
import { beforeEach, expect, it } from "vitest";
import { createOpenClawCodingTools } from "../../agents/agent-tools.js";
import { resolveSessionPermissionExecMode } from "../../agents/session-permission-exec-mode.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import {
  SESSION,
  SESSION_ID,
  installRequesterCronAuthorityTestHooks,
  stateDir,
} from "../../gateway/server-methods/requester-cron-authority.test-support.js";
import { saveCronStore } from "../store.js";
import type { CronStoredJob } from "../types.js";
import {
  createAuthorityCronService,
  prepareAuthorityConfig,
  resetAuthorityRunHarness,
} from "./run.authority.test-support.js";
import { realCronSession } from "./run.session.test-support.js";
import { loadRunCronIsolatedAgentTurn, runEmbeddedAgentMock } from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();
const realSession = await realCronSession();
installRequesterCronAuthorityTestHooks();

beforeEach(() => {
  resetAuthorityRunHarness();
  realSession.install();
});

it.each([
  { target: "isolated", mode: "read-only", expected: "read-only" },
  { target: "current", mode: "read-only", expected: "read-only" },
  { target: "isolated", mode: "workspace", expected: undefined },
] as const)(
  "a $target job takes its $mode conversation's mode at admission",
  async ({ target, mode, expected }) => {
    const config = await prepareAuthorityConfig();
    const parent = {
      sessionId: SESSION_ID,
      updatedAt: Date.now(),
      lifecycleRevision: "original",
      permissionMode: mode,
    };
    const scope = { sessionKey: SESSION };
    replaceSessionEntrySync(scope, parent);
    const job: CronStoredJob = {
      id: "scheduled-summary",
      agentId: "main",
      name: "Scheduled summary",
      enabled: false,
      createdAtMs: 0,
      updatedAtMs: 0,
      wakeMode: "now",
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: target,
      sessionKey: SESSION,
      payload: { kind: "agentTurn", message: "Summarize the report", toolsAllow: ["*"] },
      delivery: { mode: "none" },
      state: {},
      owner: { agentId: "main", sessionKey: SESSION, accountId: "default" },
      scheduledToolPolicy: {
        version: 1,
        mode: "account",
        ownerSessionKey: SESSION,
        ownerAccountId: "default",
      },
    };
    await saveCronStore(path.join(stateDir, "cron", "jobs.json"), { version: 1, jobs: [job] });
    runEmbeddedAgentMock.mockImplementation(async (params) => {
      await params.onExecutionStarted?.();
      return { payloads: [{ text: "done" }], meta: { agentMeta: {} } };
    });
    const execution = createAuthorityCronService(config, async (request) => {
      if (mode === "read-only") {
        // Updating the conversation after admission only affects later occurrences.
        replaceSessionEntrySync(scope, { ...parent, permissionMode: "workspace" });
      }
      return runCronIsolatedAgentTurn(request);
    });
    await execution.start();
    try {
      await execution.run(job.id, "force");
      expect(execution.getJob(job.id)?.state.lastRunStatus).toBe("ok");
    } finally {
      execution.stop();
    }
    expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
    const [{ permissionMode, sessionKey }] = runEmbeddedAgentMock.mock.calls[0]!;
    expect(permissionMode).toBe(expected);
    const sessionPermissionPolicy = permissionMode
      ? { mode: permissionMode, root: stateDir }
      : undefined;
    const names = createOpenClawCodingTools({
      config,
      sessionKey,
      workspaceDir: stateDir,
      sessionPermissionPolicy,
    }).map((tool) => tool.name);
    expect(names).toContain("read");
    if (sessionPermissionPolicy) {
      expect(resolveSessionPermissionExecMode(sessionPermissionPolicy)).toBe("deny");
      expect(names).not.toContain("write");
      expect(names).not.toContain("edit");
      expect(names).not.toContain("apply_patch");
    } else {
      expect(names).toContain("write");
    }
  },
);
