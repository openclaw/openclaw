import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { readRunExecutionGrant } from "../../agents/admitted-run-context.js";
import { createOpenClawCodingTools } from "../../agents/agent-tools.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { AUTOMATIONS_TOOL_NAME } from "../../agents/tools/automations-tool-name.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import {
  SESSION,
  SESSION_ID,
  createCreatorTransportTools,
  createCronFixture,
  inRun,
  installRequesterCronAuthorityTestHooks,
  stateDir,
  CREATOR,
} from "../../gateway/server-methods/requester-cron-authority.test-support.js";
import {
  bindGatewayContextResolver,
  clearGatewayContextResolver,
} from "../../plugins/runtime/gateway-request-scope.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { writeCronStoreSnapshot } from "../service.test-harness.js";
import type { CronJobCreate } from "../types.js";
import {
  createAuthorityCronService,
  prepareAuthorityConfig,
  resetAuthorityRunHarness,
} from "./run.authority.test-support.js";
import { realCronSession } from "./run.session.test-support.js";
import { loadRunCronIsolatedAgentTurn, runEmbeddedAgentMock } from "./run.test-harness.js";

const sessionRunner = vi.hoisted(() => ({
  runEmbedded: vi.fn<typeof import("../../agents/embedded-agent-runner/run.js").runEmbeddedAgent>(),
}));
// mock-isolation: Only model execution is synthetic; session admission and cron scheduling stay real.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({
  runEmbeddedAgent: sessionRunner.runEmbedded,
}));

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();
const realSession = await realCronSession();
function owner() {
  return { ...CREATOR, id: ensureProfileForEmail("read-only-owner@example.test").id };
}
installRequesterCronAuthorityTestHooks(owner);
useAutoCleanupTempDirTracker(afterEach);

beforeEach(() => {
  resetAuthorityRunHarness();
  realSession.install();
  sessionRunner.runEmbedded
    .mockReset()
    .mockImplementation((params) => runEmbeddedAgentMock(params));
});

it.each([
  { target: "isolated", mode: "read-only", expected: "read-only" },
  { target: "isolated", mode: "read-only", expected: "read-only", retarget: true },
  {
    target: "isolated",
    mode: "read-only",
    expected: "read-only",
    retarget: true,
    creatorDepth: 2,
  },
  {
    target: "isolated",
    mode: "read-only",
    expected: "read-only",
    retarget: true,
    creatorLineageParentDepth: 2,
  },
  { target: "session:daily", mode: "read-only", expected: "read-only" },
  { target: "session:daily", mode: "read-only", expected: "read-only", global: true },
  { target: "session:daily", mode: "workspace", expected: "workspace" },
  {
    target: "session:daily",
    mode: "read-only",
    expected: "read-only",
    global: true,
    otherMode: "workspace",
  },
  {
    target: "session:daily",
    mode: "workspace",
    expected: "workspace",
    global: true,
    otherMode: "read-only",
  },
  {
    target: "session:daily",
    mode: "read-only",
    expected: "read-only",
    retarget: true,
    workerMain: "workspace",
  },
  {
    target: "session:daily",
    mode: "workspace",
    expected: "workspace",
    retarget: true,
    workerMain: "read-only",
  },
  {
    target: "session:daily",
    mode: "read-only",
    expected: "read-only",
    global: true,
    qualifiedMode: "workspace",
  },
  {
    target: "session:daily",
    mode: "workspace",
    expected: "workspace",
    global: true,
    qualifiedMode: "read-only",
  },
  { target: "current", mode: "read-only", expected: "read-only" },
  { target: "isolated", mode: "workspace", expected: undefined },
  { target: "isolated", mode: undefined, expected: undefined },
] as const)(
  "a $target automation scheduled from a $mode conversation runs with $expected",
  async (scenario) => {
    const { target, mode, expected } = scenario;
    const creatorAgentId = "otherMode" in scenario ? "worker" : "main";
    const agentId = "retarget" in scenario ? "worker" : "main";
    const creatorDepth = "creatorDepth" in scenario ? scenario.creatorDepth : undefined;
    const creatorLineageParentDepth =
      "creatorLineageParentDepth" in scenario ? scenario.creatorLineageParentDepth : undefined;
    const lineageParentKey = "agent:main:subagent:parent";
    const session = {
      agentId: creatorAgentId,
      sessionKey:
        "global" in scenario ? "global" : "workerMain" in scenario ? "agent:main:main" : SESSION,
      sessionId: SESSION_ID,
    };
    const config = await prepareAuthorityConfig({
      ...("global" in scenario ? { session: { scope: "global" as const } } : {}),
      gateway: {
        roles: {
          default: "scheduler",
          definitions: {
            scheduler: {
              scopes: ["operator.read", "operator.cron"],
              agents: "*",
              sessions: { others: "write" },
            },
          },
        },
      },
      tools: { allow: [AUTOMATIONS_TOOL_NAME, "read", "write"] },
    });
    if (agentId === "worker" || creatorAgentId === "worker") {
      config.agents = { ...config.agents, entries: { ...config.agents?.entries, worker: {} } };
    }
    if (creatorLineageParentDepth !== undefined) {
      replaceSessionEntrySync(
        { sessionKey: lineageParentKey },
        {
          sessionId: "lineage-parent",
          updatedAt: Date.now(),
          lifecycleRevision: "lineage-parent",
          spawnDepth: creatorLineageParentDepth,
        },
      );
    }
    if ("workerMain" in scenario) {
      replaceSessionEntrySync(
        { agentId: "worker", sessionKey: "agent:worker:main" },
        { sessionId: "worker-main", updatedAt: Date.now(), permissionMode: scenario.workerMain },
      );
    }
    if ("otherMode" in scenario) {
      config.agents = {
        ...config.agents,
        ownership: "explicit",
        defaults: { ...config.agents?.defaults, systemAgent: { agentId: "main" } },
      };
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: "global" },
        { sessionId: "other-global", updatedAt: Date.now(), permissionMode: scenario.otherMode },
      );
    }
    replaceSessionEntrySync(
      { agentId: creatorAgentId, sessionKey: session.sessionKey },
      {
        sessionId: SESSION_ID,
        updatedAt: Date.now(),
        sessionStartedAt: Date.now(),
        lastInteractionAt: Date.now(),
        lifecycleRevision: "original",
        createdActor: owner(),
        ...(mode ? { permissionMode: mode } : {}),
        ...(creatorDepth !== undefined ? { spawnDepth: creatorDepth } : {}),
        ...(creatorLineageParentDepth !== undefined ? { spawnedBy: lineageParentKey } : {}),
      },
    );
    const namedKey = `agent:${agentId}:daily`;
    if (target === "session:daily") {
      replaceSessionEntrySync(
        { sessionKey: namedKey },
        {
          sessionId: "daily",
          updatedAt: Date.now(),
          lifecycleRevision: "daily",
          createdActor: owner(),
          permissionMode: "workspace",
        },
      );
    }
    const fixture = createCronFixture(undefined, config);
    const definition = {
      name: `read-only owner ${target}`,
      enabled: false,
      wakeMode: "now",
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: target,
      payload: {
        kind: "agentTurn",
        message: "Summarize the daily report",
      },
      delivery: { mode: "none" },
    } satisfies CronJobCreate;
    await inRun(
      "read-only-creator",
      undefined,
      async (_identity, admitted) => {
        bindGatewayContextResolver(admitted, () => fixture.context);
        try {
          const tools = await createCreatorTransportTools({
            session,
            transport: "embedded",
            config,
            admitted,
            senderIsOwner: true,
          });
          await tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "add", job: definition });
        } finally {
          clearGatewayContextResolver(admitted);
        }
      },
      undefined,
      undefined,
      session,
    );
    const job = expectDefined((await fixture.read())[0], "persisted job");
    expect(job.scheduledToolPolicy).toMatchObject({
      mode: "account",
      ownerSessionKey: session.sessionKey,
    });
    if ("otherMode" in scenario || "workerMain" in scenario) {
      expect(job.owner).toMatchObject({ agentId: creatorAgentId, sessionKey: session.sessionKey });
    }
    expect(job.operatorSource).toBeUndefined();
    if ("retarget" in scenario || "otherMode" in scenario) {
      await writeCronStoreSnapshot({
        storePath: fixture.context.cronStorePath,
        jobs: [
          {
            ...job,
            agentId,
            ...("workerMain" in scenario ? { sessionTarget: `session:${namedKey}` as const } : {}),
          },
        ],
      });
    }
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    let seen: RunEmbeddedAgentParams | undefined;
    runEmbeddedAgentMock.mockImplementation(async (params: RunEmbeddedAgentParams) => {
      if (target === "session:daily") {
        await expectDefined(params.preparedRunAdmission, "run admission").admit(
          "gateway",
          params.runId,
        );
      }
      seen = params;
      params.onExecutionPhase?.({ phase: "model_call_started" });
      await params.onExecutionStarted?.();
      await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
      return { payloads: [{ text: "done" }], meta: { agentMeta: {} } };
    });
    if ("qualifiedMode" in scenario) {
      config.session = { ...config.session, scope: "per-sender" };
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: "agent:main:global" },
        {
          sessionId: "qualified-global",
          updatedAt: Date.now(),
          permissionMode: scenario.qualifiedMode,
        },
      );
    }
    const execution = createAuthorityCronService(config, runCronIsolatedAgentTurn);
    await execution.start();
    try {
      await execution.run(job.id, "force");
      const state = execution.getJob(job.id)?.state;
      expect(state?.lastRunStatus, state?.lastError).toBe("ok");
    } finally {
      execution.stop();
    }
    const grant = readRunExecutionGrant(seen ?? {});
    if (target === "session:daily") {
      expect(seen?.sessionKey).toBe(namedKey);
      expect(grant?.permissionMode).toBe(expected);
      expect(grant?.permissionCeiling).toBeUndefined();
      expect(grant?.scheduledOwnerReadOnly).toBe(mode === "read-only" ? true : undefined);
      const saved = await readSessionEntryReadOnlyInWorker({ agentId, sessionKey: namedKey });
      expect(saved?.permissionMode).toBe("workspace");
    } else {
      expect(seen?.sessionKey).toContain(`agent:${agentId}:cron:`);
      expect(grant?.permissionMode).toBe(expected);
    }
    const expectedRunDepth =
      creatorDepth ??
      (creatorLineageParentDepth !== undefined ? creatorLineageParentDepth + 1 : undefined);
    if (expectedRunDepth !== undefined) {
      const runKey = expectDefined(seen?.sessionKey, "run session key");
      const runEntry = await readSessionEntryReadOnlyInWorker({
        agentId,
        sessionKey: runKey,
        projection: "list",
      });
      expect(runEntry?.spawnDepth).toBe(expectedRunDepth);
    }
    if (expected === "read-only") {
      const tools = createOpenClawCodingTools({
        config,
        agentId,
        sessionKey: seen?.sessionKey,
        workspaceDir: stateDir,
        sessionPermissionPolicy: { mode: "read-only", root: stateDir },
      });
      const names = tools.map((tool) => tool.name);
      expect(names).toContain("read");
      expect(names).not.toContain("write");
      expect(names).not.toContain("edit");
      expect(names).not.toContain("apply_patch");
    }
  },
);
