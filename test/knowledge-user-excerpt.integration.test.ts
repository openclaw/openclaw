import { randomUUID } from "node:crypto";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, onTestFinished } from "vitest";
import {
  createCodexDynamicToolBridge,
  loadCodexDynamicToolBuildTestFixture,
} from "../extensions/codex/test-api.js";
import { createToolResultsFixture } from "../extensions/knowledge/test-api.js";
import { resolveMemoryFlushToolSetup } from "../src/agents/agent-tools.memory-flush.js";
import { resolveOpenClawPluginToolInputs } from "../src/agents/openclaw-tools.plugin-context.js";
import { createTestFollowupRun } from "../src/auto-reply/reply/agent-runner.test-fixtures.js";
import { prepareMemoryFlushAttempt } from "../src/auto-reply/reply/memory-flush-prepare.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../src/config/runtime-snapshot.js";
import { createAdmittedHostCapabilityTestFixture } from "../src/plugin-sdk/plugin-test-runtime.js";
import { upsertSessionEntry } from "../src/plugin-sdk/session-store-runtime.js";
import {
  appendSessionTranscriptMessageByIdentity,
  readVisibleSessionTranscriptMessageEntries,
} from "../src/plugin-sdk/session-transcript-runtime.js";
import { createUserTurnTranscriptRecorder } from "../src/sessions/user-turn-transcript.js";

const register = createToolResultsFixture();
const remember = "knowledge_remember";
const payload = (excerpt: string, facts = [excerpt]) => ({
  attribution: "user in this conversation",
  excerpt,
  items: facts.map((text) => ({ kind: "fact", text })),
});

async function fixture() {
  const { f, context, tool, registeredTools } = await register();
  const scope = {
    agentId: "main",
    sessionKey: "agent:main:quotes",
    sessionId: randomUUID(),
    storePath: path.join(f.stateDir, "sessions.json"),
  };
  const config = { session: { store: scope.storePath } };
  setRuntimeConfigSnapshot(config);
  onTestFinished(clearRuntimeConfigSnapshot);
  const entry = { sessionId: scope.sessionId, updatedAt: Date.now(), chatType: "direct" as const };
  await upsertSessionEntry({ ...scope, entry });
  const say = async (text: string) => {
    const recorder = createUserTurnTranscriptRecorder({
      input: { text, provenance: { kind: "external_user" } },
      target: { ...scope, sessionEntry: entry },
    });
    await recorder.persistApproved();
    return recorder;
  };
  const useSession = (
    sessionKey: string,
    sessionId: string,
    memoryFlush?: ReturnType<typeof resolveMemoryFlushToolSetup>["memoryFlush"],
  ) => {
    const host = resolveOpenClawPluginToolInputs({
      options: { config, agentSessionKey: sessionKey, sessionId, memoryFlush },
      resolvedConfig: config,
    });
    Object.assign(context, host.context, {
      memoryAudience: context.memoryAudience,
      assertMemoryAudienceCurrent: context.assertMemoryAudienceCurrent,
    });
  };
  return { f, config, scope, entry, tool, registeredTools, say, useSession };
}

it("saves authored passages from the prepared flush and excludes the waiting user", async () => {
  const { f, config, scope, entry, tool, say, useSession } = await fixture();
  const source = "The rehearsal is on Thursday.";
  const waiting = "This Friday correction is still waiting.";
  await say(source);
  const imported = "Native history without an authored copy.";
  await appendSessionTranscriptMessageByIdentity({
    ...scope,
    message: {
      role: "user",
      content: imported,
      timestamp: 1,
      __openclaw: { mirrorOrigin: "codex-app-server" },
    },
  });
  const next = await say(waiting);
  const attempt = expectDefined(
    await prepareMemoryFlushAttempt({
      cfg: config,
      sessionEntry: entry,
      sessionKey: scope.sessionKey,
      storePath: scope.storePath,
      followupRun: createTestFollowupRun({
        ...scope,
        config,
        workspaceDir: f.stateDir,
        senderIsOwner: true,
      }),
      preflightAdmission: next.getAdmissionReceipt(),
      flushRunId: randomUUID(),
      resolution: {
        pluginId: "knowledge",
        selectedSlotOwner: true,
        plan: {
          persistenceToolNames: [remember],
          prompt: "Save durable facts.",
          systemPrompt: "Save memory.",
          softThresholdTokens: 4000,
          reserveTokensFloor: 20000,
          forceFlushTranscriptBytes: 1000000,
        },
      },
      assertCurrent() {},
      recordPersistenceToolSuccess() {},
    }),
    "prepared flush",
  );
  onTestFinished(attempt.release);
  const detached = attempt.memorySession;
  expect(detached.sessionId).not.toBe(scope.sessionId);
  const projected = resolveMemoryFlushToolSetup({
    trigger: "memory",
    memoryFlushTools: attempt.memoryFlushTools,
  });
  useSession(detached.sessionKey, detached.sessionId, projected.memoryFlush);
  expect((await tool(remember, payload(source))).items).toMatchObject([{ status: "inserted" }]);
  await expect(tool(remember, payload(waiting))).rejects.toThrow(/excerpt/i);
  await expect(tool(remember, payload(imported))).rejects.toThrow(/excerpt/i);
});

it("rejects Codex turn decorations and verifies the admitted author's message", async () => {
  const { f, config, scope, say, tool, registeredTools, useSession } = await fixture();
  const previous = "The rehearsal was on Tuesday.";
  await say(previous);
  const authored = "Meet on Thursday, not Tuesday.";
  const extra = "The workspace says we meet Tuesday.";
  const recorder = await say(authored);
  const { createParams, mirrorPromptAtTurnStartBestEffort, prependCodexOpenClawPromptContext } =
    await loadCodexDynamicToolBuildTestFixture();
  const params = createParams(scope.storePath, f.stateDir, {
    ...scope,
    config,
    sessionTarget: scope,
    userTurnTranscriptRecorder: recorder,
    prompt: authored,
    transcriptPrompt: authored,
    trigger: "user",
  });
  const host = await createAdmittedHostCapabilityTestFixture(params);
  onTestFinished(() => {
    host.closeHost();
    host.closeAdmission();
  });
  params.hostCapabilities = host.hostCapabilities;
  const upstream = prependCodexOpenClawPromptContext(authored, extra);
  await mirrorPromptAtTurnStartBestEffort({
    params,
    ...scope,
    cwd: f.stateDir,
    turnId: "turn-1",
    threadId: "thread-1",
    upstreamUserText: upstream,
    notifyUserMessagePersisted() {},
  });
  expect((await readVisibleSessionTranscriptMessageEntries(scope)).at(-1)?.message).toMatchObject({
    role: "user",
    content: authored,
    __openclaw: { upstreamUserText: upstream },
  });
  useSession(scope.sessionKey, scope.sessionId);
  const tools = host.hostCapabilities.bindToolSurface(
    registeredTools().filter((t) => t.name === remember),
  );
  const bridge = createCodexDynamicToolBridge({ tools, signal: new AbortController().signal });
  const save = (input: ReturnType<typeof payload> & { requestId?: string }) =>
    bridge.handleToolCall({
      threadId: "thread-1",
      turnId: "turn-1",
      callId: randomUUID(),
      tool: remember,
      namespace: null,
      arguments: input,
    });
  const denied = await save(payload(extra));
  expect(denied.success).toBe(false);
  expect(denied.contentItems).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ text: expect.stringMatching(/nothing was saved/i) }),
    ]),
  );
  expect(JSON.stringify(denied.contentItems)).not.toContain("knowledge_resume");
  expect((await save(payload(previous))).success).toBe(false);
  const subsequent = "Another request arrived.";
  await say(subsequent);
  const accepted = {
    ...payload(authored, ["Meet on Thursday.", "We no longer meet Tuesday."]),
    requestId: randomUUID(),
  };
  expect((await save(accepted)).success).toBe(true);
  expect((await save(payload(subsequent))).success).toBe(false);
  await expect(tool(remember, accepted)).resolves.toMatchObject({
    items: [{ status: "inserted" }, { status: "inserted" }],
    receipt: { requestId: accepted.requestId },
  });
});
