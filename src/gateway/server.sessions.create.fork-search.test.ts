import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import type { SessionsSearchResult } from "../../packages/gateway-protocol/src/schema/sessions-search.js";
import { closeGatewayTestWebSocket } from "../../test/helpers/gateway-websocket.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { getSubagentRunByRunId } from "../agents/subagents/registry/subagent-registry.js";
import { resetSubagentRegistryForTests } from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { loadSessionEntry, loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../config/sessions/types.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import { captureSessionControllerSettlement } from "../sessions/session-controller.lifecycle.js";
import { consumeRunSkillUsage, recordRunSkillUsage } from "../skills/runtime/run-usage.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import { registerForkableCliBackend } from "./server.sessions.create.forks.test-support.js";
import {
  setupSessionCreateTestHarness,
  requireNonEmptyString,
} from "./server.sessions.create.test-support.js";
import * as background from "./session-background-turn.js";
import {
  agentDiscoveryMock,
  dispatchInboundMessageMock,
  embeddedRunMock,
  rpcReq,
  testState,
  writeSessionStore,
} from "./test-helpers.js";
import {
  createCompactedSessionFixture,
  seedSessionTranscript,
  sessionStoreEntry,
} from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir, openClient } = setupSessionCreateTestHarness();

async function moveWorkflow(
  sessionKey: string,
  fields: Partial<SessionEntry>,
  key?: string,
  existing?: SessionEntry,
  clickedRunId = "warehouse-check",
) {
  const { storePath } = await createSessionStoreDir();
  const runId = "warehouse-check";
  await writeSessionStore({
    entries: {
      [sessionKey]: sessionStoreEntry("warehouse", fields),
      ...(key && existing ? { [key]: existing } : {}),
    },
  });
  await seedSessionTranscript({
    sessionKey,
    sessionId: "warehouse",
    storePath,
    messages: [{ role: "user", content: "Check stock" }],
  });
  const { ws } = await openClient();
  onTestFinished(() => closeGatewayTestWebSocket(ws));
  registerAgentRunContext(runId, { sessionKey, projectSessionActive: true });
  recordRunSkillUsage({
    runId,
    name: "stock",
    source: "workspace",
    activation: "read",
    workflow: true,
  });
  try {
    const copy = await rpcReq<{ key: string }>(ws, "sessions.create", {
      key,
      parentSessionKey: sessionKey,
      fork: true,
      forkFrom: "last-completed",
      backgroundRunId: clickedRunId,
    });
    return {
      copy,
      runId,
      storePath,
      registration: getSubagentRunByRunId(runId),
      source: loadSessionEntry({ sessionKey, storePath }),
    };
  } finally {
    await resetSubagentRegistryForTests({ persist: false });
    emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end" } });
    clearAgentRunContext(runId);
    consumeRunSkillUsage(runId);
  }
}

test("a stale move cannot take the next workflow in the same chat", async () => {
  const target = "agent:main:dashboard:stale";
  const { copy, storePath, registration, source } = await moveWorkflow(
    "agent:main:dashboard:warehouse",
    {},
    target,
    undefined,
    "finished-run",
  );
  expect(copy).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
  expect(loadSessionEntry({ sessionKey: target, storePath })).toBeUndefined();
  expect(registration).toBeUndefined();
  expect(source?.spawnedBy).toBeUndefined();
});

test("explains a saved fork when a workflow cannot attach after creation", async () => {
  const register = background.registerBackgroundTurn;
  const late = vi.spyOn(background, "registerBackgroundTurn").mockImplementationOnce((params) => {
    clearAgentRunContext(params.turn.runId);
    return register(params);
  });
  onTestFinished(() => late.mockRestore());
  const { copy, registration, storePath } = await moveWorkflow("agent:main:dashboard:stock", {});
  expect(copy.payload).toMatchObject({
    runError: { message: expect.stringContaining("separate copy") },
  });
  const sessionKey = requireNonEmptyString(copy.payload?.key, "copy key");
  expect(loadSessionEntry({ sessionKey, storePath })?.forkSource?.sessionId).toBe("warehouse");
  expect(registration).toBeUndefined();
});

test("sessions.create attaches the running workflow before replying to the fork", async () => {
  const forkSource = { sessionKey: "agent:main:dashboard:older", sessionId: "older" };
  const { copy, runId, storePath, registration, source } = await moveWorkflow(
    "agent:main:dashboard:warehouse",
    {
      forkSource,
      parentSessionKey: forkSource.sessionKey,
    },
  );
  expect(copy.ok, JSON.stringify(copy.error)).toBe(true);
  expect(copy.payload).not.toHaveProperty("runError");
  expect(copy.payload).toMatchObject({ entry: { movedRunId: runId } });
  const key = requireNonEmptyString(copy.payload?.key, "copy key");
  expect(loadSessionEntry({ sessionKey: key, storePath })?.$movedRunId).toBe(runId);
  expect(registration?.requesterSessionKey).toBe(key);
  expect(source).toMatchObject({
    sessionId: "warehouse",
    spawnedBy: key,
    forkSource,
    $backgroundTurn: { runId },
  });
  expect(source?.$movedRunId).toBeUndefined();
});

test.each<[string, Partial<SessionEntry>]>([
  ["main", {}],
  ["discord:channel:room", {}],
  ["dashboard:channel", { createdVia: "channel" }],
  [
    "dashboard:routed",
    {
      delivery: normalizeSessionDeliveryState({
        context: { channel: "discord", to: "channel:room" },
      }),
    },
  ],
  ["dashboard:child", { spawnedBy: "agent:main:dashboard:owner" }],
  ["dashboard:moved", { $backgroundTurn: { runId: "previous", endedAt: 1 } }],
  ["dashboard:delegated", { completionOwnerSessionKey: "agent:main:dashboard:owner" }],
])(
  "sessions.create refuses a background move from %s before saving the copy",
  async (key, fields) => {
    const target = "agent:main:dashboard:copy";
    const { copy, registration, storePath, source } = await moveWorkflow(
      "agent:main:" + key,
      fields,
      target,
    );
    expect(copy).toMatchObject({
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: "This chat can’t move a workflow to the background.",
      },
    });
    expect(loadSessionEntry({ sessionKey: target, storePath })).toBeUndefined();
    expect(source?.sessionId).toBe("warehouse");
    expect(source?.spawnedBy).toBe(fields.spawnedBy);
    expect(source?.completionOwnerSessionKey).toBe(fields.completionOwnerSessionKey);
    expect(registration).toBeUndefined();
  },
);

test.each(["existing", "cross-agent"])(
  "sessions.create refuses a background move when the destination is %s",
  async (kind) => {
    const existing =
      kind === "existing"
        ? sessionStoreEntry("prior", {
            forkSource: { sessionKey: "agent:main:dashboard:other", sessionId: "other" },
          })
        : undefined;
    const target = existing ? "agent:main:dashboard:prior" : "agent:work:dashboard:copy";
    const previous = testState.agentsConfig;
    testState.agentsConfig = { entries: { main: { default: true }, work: {} } };
    try {
      const { copy, registration, storePath, source } = await moveWorkflow(
        "agent:main:dashboard:warehouse",
        {},
        target,
        existing,
      );
      expect(copy).toMatchObject({
        ok: false,
        error: {
          code: "INVALID_REQUEST",
          message: "A background workflow needs a new chat with the same agent.",
        },
      });
      expect(registration).toBeUndefined();
      expect(source?.sessionId).toBe("warehouse");
      expect(source?.spawnedBy).toBeUndefined();
      const destination = loadSessionEntry({ sessionKey: target, storePath });
      if (existing) {
        expect(destination).toMatchObject({
          sessionId: existing.sessionId,
          forkSource: existing.forkSource,
        });
        expect(destination?.$movedRunId).toBeUndefined();
      } else {
        expect(destination).toBeUndefined();
      }
    } finally {
      testState.agentsConfig = previous;
    }
  },
);

test("an explicit API chat fork preserves searchable history larger than its model window", async () => {
  registerForkableCliBackend();
  const model = "fork-test";
  const contextWindow = 4096;
  testState.agentConfig = { model: { primary: `openai/${model}` } };
  agentDiscoveryMock.enabled = true;
  agentDiscoveryMock.models = [{ id: model, name: model, provider: "openai", contextWindow }];
  onTestFinished(() => {
    agentDiscoveryMock.enabled = false;
    agentDiscoveryMock.models = [];
    testState.agentConfig = undefined;
    testState.sessionConfig = undefined;
  });
  const { dir, storePath } = await createSessionStoreDir();
  testState.sessionConfig = { scope: "per-sender" };
  const parent = await createCompactedSessionFixture(dir);
  const projectRoot = path.join(dir, "qa-writer");
  await fs.mkdir(projectRoot);
  await writeSessionStore({
    entries: {
      main: sessionStoreEntry(parent.sessionId, {
        visibility: "draft",
        sessionFile: parent.sessionFile,
        projectId: "qa-writer",
        spawnedCwd: projectRoot,
        sessionRoot: projectRoot,
        totalTokens: 123,
        totalTokensFresh: false,
        totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
        cliSessionBindings: {
          "claude-cli": { sessionId: "native-parent", resumeCheckpointId: "parent-checkpoint" },
        },
      }),
    },
  });
  const parentScope = { sessionId: parent.sessionId, sessionKey: "agent:main:main", storePath };
  const receipt = "VaultSlipRaven91";
  const decision = "The QA canary code is CobaltTrellis49.";
  const continuation = "What was the QA canary code we chose?";
  const ledger = Array.from({ length: 400 }, (_, i) =>
    createHash("sha256").update(String(i)).digest("hex"),
  ).join(" ");
  await seedSessionTranscript({
    ...parentScope,
    messages: [
      { role: "user", content: `Retired receipt: ${receipt}.` },
      { role: "assistant", content: [{ type: "text", text: "Receipt filed." }] },
      { role: "user", content: `Archived ledger: ${ledger}` },
      { role: "assistant", content: [{ type: "text", text: "Ledger filed." }] },
      { role: "user", content: decision },
      {
        role: "assistant",
        content: [{ type: "text", text: "Decision noted." }],
        stopReason: "stop",
      },
    ],
  });
  const parentEvents = await loadTranscriptEvents(parentScope);
  const { ws } = await openClient();
  onTestFinished(() => closeGatewayTestWebSocket(ws));
  const createParams = { agentId: "main", parentSessionKey: "main", fork: true };
  const bounded = await rpcReq(ws, "sessions.create", { ...createParams, spawnDepth: 1 });
  expect(bounded).toMatchObject({
    ok: false,
    error: {
      code: "INVALID_REQUEST",
      message: expect.stringContaining(`/${contextWindow} tokens)`),
    },
  });
  const created = await rpcReq<{
    key?: string;
    sessionId?: string;
    entry?: {
      sessionFile?: string;
      parentSessionKey?: string;
      forkSource?: { sessionKey: string; sessionId: string };
      forkedFromParent?: boolean;
      totalTokens?: number;
      totalTokensFresh?: boolean;
    };
  }>(ws, "sessions.create", { ...createParams, key: "agent:main:dashboard:fork-publication" });

  expect(created.ok, JSON.stringify(created.error)).toBe(true);
  expect(created.payload?.entry?.parentSessionKey).toBe("agent:main:main");
  expect(created.payload?.entry?.forkSource).toEqual({
    sessionKey: "agent:main:main",
    sessionId: parent.sessionId,
  });
  expect(created.payload?.entry?.forkedFromParent).toBe(true);
  expect(created.payload?.entry).not.toHaveProperty("movedRunId");
  expect(created.payload?.entry?.totalTokens).toBeUndefined();
  expect(created.payload?.entry?.totalTokensFresh).toBe(false);
  expect(created.payload?.sessionId).not.toBe(parent.sessionId);
  expect(created.payload?.entry).not.toHaveProperty("sessionFile");
  const forkedSessionId = requireNonEmptyString(created.payload?.sessionId, "forked session id");
  const key = requireNonEmptyString(created.payload?.key, "forked session key");
  const childScope = { sessionId: forkedSessionId, sessionKey: key, storePath };
  expect((await loadTranscriptEvents(childScope)).slice(1)).toEqual(parentEvents.slice(1));
  const match = await rpcReq<SessionsSearchResult>(ws, "sessions.search", {
    agentId: "main",
    sessionKeys: [key],
    query: receipt,
  });
  expect(match).toMatchObject({
    ok: true,
    payload: {
      results: [
        { sessionKey: key, sessionId: forkedSessionId, snippet: expect.stringContaining(receipt) },
      ],
    },
  });
  expect(loadSessionEntry({ sessionKey: key, storePath })).toMatchObject({
    visibility: "draft",
    projectId: "qa-writer",
    spawnedCwd: projectRoot,
    sessionRoot: projectRoot,
    sessionId: created.payload?.sessionId,
    cliSessionBindings: {
      "claude-cli": {
        sessionId: "native-parent",
        resumeCheckpointId: "parent-checkpoint",
        forkNextResume: true,
      },
    },
    forkSource: {
      sessionKey: "agent:main:main",
      sessionId: parent.sessionId,
    },
  });
  const listed = await rpcReq<{
    sessions?: Array<{
      key: string;
      forkedFromParent?: boolean;
    }>;
  }>(ws, "sessions.list", {});
  expect(listed.payload?.sessions?.find((row) => row.key === key)?.forkedFromParent).toBe(true);
  dispatchInboundMessageMock.mockImplementationOnce(async ({ replyOptions }) => {
    await replyOptions?.userTurnTranscriptRecorder?.persistApproved();
    return { queuedFinal: false, counts: { block: 0, final: 0, tool: 0 } };
  });
  const sent = await rpcReq(ws, "chat.send", {
    sessionKey: key,
    message: continuation,
    idempotencyKey: "fork-continuation",
  });
  expect(sent.ok, JSON.stringify(sent.error)).toBe(true);
  await captureSessionControllerSettlement({
    scope: storePath,
    identities: [key, forkedSessionId],
  });
  expect(JSON.stringify((await loadTranscriptEvents(childScope)).at(-1))).toContain(continuation);
  expect(JSON.stringify(await loadTranscriptEvents(parentScope))).toBe(
    JSON.stringify(parentEvents),
  );
});

test.each([false, true])("does not revive reset context in forks (active=%s)", async (active) => {
  const { storePath } = await createSessionStoreDir();
  testState.sessionConfig = { scope: "per-sender" };
  const parentSessionId = "sess-reset-fork-parent";
  const parentKey = "agent:main:dashboard:reset-fork-parent";
  const childKey = "agent:main:dashboard:reset-fork-child";
  const parentScope = {
    agentId: "main",
    sessionId: parentSessionId,
    sessionKey: parentKey,
    storePath,
  };
  const contextMessages = async (sessionId = parentSessionId, sessionKey = parentKey) =>
    (
      await SessionManager.openModelContextAsync({ ...parentScope, sessionId, sessionKey })
    ).buildSessionContext().messages;
  onTestFinished(() => {
    embeddedRunMock.activeIds.delete(parentSessionId);
    testState.sessionConfig = undefined;
  });
  await writeSessionStore({ entries: { [parentKey]: sessionStoreEntry(parentSessionId) } });
  await seedSessionTranscript({
    ...parentScope,
    messages: [
      { role: "user", content: "discarded question" },
      {
        role: "assistant",
        content: [{ type: "text", text: "discarded answer" }],
        stopReason: "stop",
      },
    ],
  });

  const { ws } = await openClient();
  onTestFinished(() => closeGatewayTestWebSocket(ws));
  const reset = await rpcReq<{ entry: { sessionId: string } }>(ws, "sessions.reset", {
    key: parentKey,
    reason: "new",
  });
  expect(reset.ok, JSON.stringify(reset.error)).toBe(true);
  expect(reset.payload?.entry.sessionId).toBe(parentSessionId);
  const activeMessages = active
    ? [
        { role: "user", content: "new question" },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "new-call", name: "lookup", arguments: {} }],
          stopReason: "toolUse",
        },
      ]
    : [];
  if (active) {
    await seedSessionTranscript({ ...parentScope, messages: activeMessages });
  }
  const originalEvents = await loadTranscriptEvents(parentScope);
  expect(originalEvents).toContainEqual(expect.objectContaining({ type: "reset", reason: "new" }));
  const parentMessages = await contextMessages();
  expect(parentMessages).toMatchObject(activeMessages);

  if (active) {
    embeddedRunMock.activeIds.add(parentSessionId);
  }
  const created = await rpcReq<{ key: string; sessionId: string }>(ws, "sessions.create", {
    key: childKey,
    parentSessionKey: parentKey,
    fork: true,
    forkFrom: "last-completed",
  });
  expect(created.ok, JSON.stringify(created.error)).toBe(true);
  expect(created.payload?.key).toBe(childKey);
  const childSessionId = requireNonEmptyString(created.payload?.sessionId, "forked session id");
  expect(childSessionId).not.toBe(parentSessionId);
  expect(await contextMessages(childSessionId, childKey)).toEqual([]);
  const history = await rpcReq<{ messages: unknown[] }>(ws, "chat.history", {
    sessionKey: childKey,
  });
  expect(history.ok, JSON.stringify(history.error)).toBe(true);
  expect(history.payload?.messages).toEqual([
    expect.objectContaining({
      role: "system",
      __openclaw: expect.objectContaining({ kind: "reset" }),
    }),
  ]);

  embeddedRunMock.activeIds.delete(parentSessionId);
  const full = await rpcReq<{ key: string; sessionId: string }>(ws, "sessions.create", {
    key: "agent:main:dashboard:reset-fork-full-child",
    parentSessionKey: parentKey,
    fork: true,
  });
  expect(full.ok, JSON.stringify(full.error)).toBe(true);
  expect(
    await contextMessages(
      requireNonEmptyString(full.payload?.sessionId, "full fork session id"),
      requireNonEmptyString(full.payload?.key, "full fork session key"),
    ),
  ).toEqual([
    ...parentMessages,
    ...(active
      ? [
          {
            role: "toolResult",
            toolCallId: "new-call",
            toolName: "lookup",
            content: [
              {
                type: "text",
                text: "The parent session's result for this tool call was not available when this conversation was forked.",
              },
            ],
            isError: false,
            timestamp: expect.any(Number),
          },
        ]
      : []),
  ]);
  expect(await loadTranscriptEvents(parentScope)).toEqual(originalEvents);
});
