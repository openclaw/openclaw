import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  prepareSystemAgentRunAdmission,
  type PreparedAgentRunAdmission,
} from "../agents/admitted-run-context.js";
import {
  resolveFileMutationQueueKey,
  withFileMutationQueueKeyResolution,
} from "../agents/sessions/tools/file-mutation-queue.js";
import { callGatewayTool } from "../agents/tools/gateway.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { SessionEntry } from "../config/sessions.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { deleteSessionEntryRows } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { memorySessionActorOwners } from "../config/sessions/session-actor-memory-owner.js";
import { clearSessionStoreCacheForTest } from "../config/sessions/store-writer-state.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-fixtures.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runOpenClawAgentWriteTransaction } from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { revokeMcpLoopbackClientGrant } from "./mcp-grant-store.js";
import { captureGrant, request as requestMcp, toolCall } from "./mcp-http-request.test-support.js";
import { closeMcpLoopbackServer } from "./mcp-http.js";
import {
  beginMcpLoopbackToolCallCapture,
  clearMcpLoopbackToolCallCapture,
} from "./mcp-http.loopback-runtime.js";
import { startLoopbackServerForTest } from "./mcp-http.test-support.js";

vi.mock("../agents/tools/gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/gateway.js")>()),
  callGatewayTool: vi.fn(),
}));

const requesterKey = "agent:main:direct:completion-requester";
const requesterSessionId = "completion-requester-session";
const childKey = "agent:main:subagent:completion-child";
const incognitoChildKey = "agent:main:subagent:incognito-completion-child";
const anotherRequester = "agent:main:direct:another-requester";
const childEntry: SessionEntry = {
  sessionId: "completion-child-session",
  updatedAt: 1,
  spawnedBy: requesterKey,
  spawnDepth: 1,
  subagentRole: "orchestrator",
  subagentControlScope: "children",
  inheritedToolPolicyVersion: 1,
};

let state: OpenClawTestState;
let config: OpenClawConfig;
let runtime: Awaited<ReturnType<typeof startLoopbackServerForTest>>["runtime"];
const admissions: PreparedAgentRunAdmission[] = [];
const grants: string[] = [];
const captures: string[] = [];

beforeAll(async () => {
  state = await createOpenClawTestState({
    prefix: "openclaw-mcp-completion-lineage-",
    layout: "state-only",
    env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
  });
  config = {
    agents: {
      defaults: { workspace: state.workspaceDir, skipBootstrap: true },
      entries: { main: { workspace: state.workspaceDir } },
    },
    plugins: { enabled: false },
    tools: { allow: ["write"] },
  };
  await state.writeConfig(config);
  setRuntimeConfigSnapshot(config);
  openOpenClawStateDatabase();
  ({ runtime } = await startLoopbackServerForTest());
});

afterEach(() => {
  resetGlobalHookRunner();
  memorySessionActorOwners.reset();
  vi.mocked(callGatewayTool).mockReset();
  captures.splice(0).forEach(clearMcpLoopbackToolCallCapture);
});

afterAll(async () => {
  grants.forEach(revokeMcpLoopbackClientGrant);
  admissions.forEach((admission) => admission.close());
  await closeMcpLoopbackServer();
  await state?.cleanup();
});

async function seedLineage(child: Partial<SessionEntry> = {}, sourceKey = childKey) {
  await replaceSessionEntry(
    { agentId: "main", sessionKey: requesterKey },
    { sessionId: requesterSessionId, updatedAt: 1 },
  );
  await updateChild(
    { ...child, ...(isIncognitoSessionKey(sourceKey) ? { incognito: true } : {}) },
    sourceKey,
  );
}

async function removeChild() {
  runOpenClawAgentWriteTransaction((database) => deleteSessionEntryRows(database, childKey), {
    agentId: "main",
  });
  clearSessionStoreCacheForTest();
}

async function updateChild(overrides: Partial<SessionEntry>, sourceKey = childKey) {
  expect(
    await replaceSessionEntry(
      { agentId: "main", sessionKey: sourceKey },
      { ...childEntry, ...overrides },
    ),
  ).not.toBeNull();
  clearSessionStoreCacheForTest();
}

async function mintCompletionGrant(
  runId: string,
  sourceKey = childKey,
  sourceSessionId = childEntry.sessionId,
) {
  const admission = prepareSystemAgentRunAdmission(
    config,
    runId,
    "main",
    "mcp-completion-lineage-test",
  );
  admissions.push(admission);
  const admittedRunContext = await admission.admit("gateway");
  const captureKey = "capture-" + runId;
  captures.push(captureKey);
  // The dispatch boundary reports "prepared" synchronously before it authorizes the call.
  const prepared = createDeferredCore();
  beginMcpLoopbackToolCallCapture({
    captureKey,
    onToolCallUpdate: () => prepared.resolve(),
    onToolCallResult: () => {},
  });
  const grant = captureGrant(
    {
      runtimeOwnerToken: runtime.ownerToken,
      admittedRunContext,
      context: {
        sessionKey: requesterKey,
        sessionId: requesterSessionId,
        agentId: "main",
        runId,
        workspaceDir: state.workspaceDir,
        cwd: state.workspaceDir,
        senderIsOwner: false,
        modelProvider: "claude-cli",
        modelId: "opus",
        toolsAllow: ["write"],
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: sourceKey,
          sourceChannel: "internal",
          sourceTool: "subagent_announce",
        },
        trustedInternalHandoff: {
          kind: "subagent-completion",
          sourceSessionKey: sourceKey,
          sourceSessionId,
          targetSessionKey: requesterKey,
          targetSessionId: requesterSessionId,
          provider: "claude-cli",
          model: "opus",
        },
      },
    },
    captureKey,
    (token) => grants.push(token),
  );
  const target = path.join(state.workspaceDir, runId + ".txt");
  const request = (method: "tools/list" | "tools/call") =>
    requestMcp(
      runtime,
      method === "tools/call"
        ? toolCall("write", { path: target, content: runId })
        : { jsonrpc: "2.0", id: 1, method },
      { token: grant.token, captureKey },
    );
  return {
    request,
    written: () => fs.readFile(target, "utf8").catch(() => undefined),
    target,
    prepared: prepared.promise,
    call: async () => (await request("tools/call")).json(),
    list: async () => {
      await (await request("tools/list")).body?.cancel();
    },
  };
}

async function prepareCompletion(
  runId: string,
  child: Partial<SessionEntry> = {},
  sourceKey = childKey,
) {
  await seedLineage(child, sourceKey);
  const grant = await mintCompletionGrant(runId, sourceKey);
  await grant.list();
  return grant;
}

async function expectExpiredWrite(grant: Awaited<ReturnType<typeof mintCompletionGrant>>) {
  expect(await grant.call()).toMatchObject({
    result: { isError: true, content: [{ text: "Tool call authorization expired" }] },
  });
  expect(await grant.written()).toBeUndefined();
}

function registerBeforeToolCallHook(handler: () => Promise<object | void>) {
  initializeGlobalHookRunner(createMockPluginRegistry([{ hookName: "before_tool_call", handler }]));
}

describe("MCP loopback completion lineage at the final tool-effect fence", () => {
  it.each<[string, () => Promise<void>, Partial<SessionEntry>?, string?]>([
    ["removed", removeChild],
    ["re-parented", () => updateChild({ spawnedBy: anotherRequester })],
    [
      "handed to another completion owner",
      () => updateChild({ completionOwnerSessionKey: anotherRequester }),
      { completionOwnerSessionKey: requesterKey },
    ],
    [
      "reassigned in memory",
      () => updateChild({ completionOwnerSessionKey: anotherRequester }, incognitoChildKey),
      {},
      incognitoChildKey,
    ],
  ])(
    "rejects the write when the child lineage is %s during an awaited before-tool hook",
    async (name, revoke, seed = {}, sourceKey = childKey) => {
      const grant = await prepareCompletion(`lineage-${name}-in-hook`, seed, sourceKey);
      registerBeforeToolCallHook(revoke);

      await expectExpiredWrite(grant);
    },
  );

  it("rejects the write when the child lineage is removed during a hook approval wait", async () => {
    const grant = await prepareCompletion("lineage-removed-in-approval");
    registerBeforeToolCallHook(async () => ({
      requireApproval: { title: "Review write", description: "Approve the completion write" },
    }));
    const waited = vi.fn();
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      if (method === "plugin.approval.request") {
        return { id: "approval-1", status: "accepted" };
      }
      // The operator approves only after the child has been removed.
      waited(method);
      await removeChild();
      return { id: "approval-1", decision: "allow-once" };
    });

    await expectExpiredWrite(grant);
    expect(waited).toHaveBeenCalledWith("plugin.approval.waitDecision");
  });

  it("finishes an admitted write when the lineage is removed after dispatch", async () => {
    const grant = await prepareCompletion("lineage-removed-in-tool");
    // Another mutation of the same file holds its queue, so the authorized write waits
    // inside the tool, after dispatch authorization and before its own I/O.
    const releaseQueue = createDeferredCore();
    const holder = withFileMutationQueueKeyResolution(
      resolveFileMutationQueueKey(grant.target),
      () => releaseQueue.promise,
    );

    const pending = grant.request("tools/call");
    await grant.prepared;
    await removeChild();
    releaseQueue.resolve();
    await holder;
    const response = await pending;

    expect(await response.json()).toMatchObject({ result: { isError: false } });
    expect(await grant.written()).toBe("lineage-removed-in-tool");
  });

  it("rejects a grant whose child lineage belongs to another requester", async () => {
    await seedLineage({ spawnedBy: anotherRequester });
    const grant = await mintCompletionGrant("lineage-mismatched");

    for (const method of ["tools/list", "tools/call"] as const) {
      const response = await grant.request(method);
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ error: { message: "Internal error" } });
    }
    expect(await grant.written()).toBeUndefined();
  });
});
