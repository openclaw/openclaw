import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSessionMessageIdentity } from "../../packages/gateway-client/src/session-projection-message-identity.js";
import type { RunEmbeddedAgentParams } from "../agents/embedded-agent-runner/run/params.js";
import { resolveAgentRunSessionTarget } from "../agents/run-session-target.js";
import { guardSessionManager } from "../agents/session-tool-result-guard-wrapper.js";
import { SessionManager } from "../agents/sessions/index.js";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { loadSessionEntry, replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveMemoryAudienceFromEntry } from "../plugins/memory-audience.js";
import { createRuntimeAgent } from "../plugins/runtime/runtime-agent.js";
import { MODEL_SELECTION_LOCKED_MESSAGE } from "../sessions/model-overrides.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import { consultRealtimeVoiceAgent } from "./agent-consult-runtime.js";

let state: OpenClawTestState;
const checkedResult = () => ({ payloads: [{ text: "Checked" }], meta: { durationMs: 0 } });
beforeEach(async () => {
  state = await createOpenClawTestState({ label: "voice-consult-store" });
});
afterEach(async () => {
  await state.cleanup();
});

function createConsultFixture() {
  const cfg: OpenClawConfig = {
    agents: { entries: { main: { workspace: state.workspaceDir } } },
  };
  const runEmbeddedAgent = vi.fn(async (_params: RunEmbeddedAgentParams) => checkedResult());
  const agentRuntime = { ...createRuntimeAgent(), runEmbeddedAgent };
  const consult = (params: Partial<Parameters<typeof consultRealtimeVoiceAgent>[0]>) =>
    consultRealtimeVoiceAgent({
      cfg,
      agentRuntime,
      logger: { warn: vi.fn() },
      agentId: "main",
      sessionKey: "agent:main:voice-consult",
      messageProvider: "webchat",
      lane: "talk",
      runIdPrefix: "test-consult",
      args: { question: "Check this" },
      transcript: [],
      surface: "test voice",
      userLabel: "User",
      ...params,
    });
  return { cfg, agentRuntime, runEmbeddedAgent, consult };
}

describe("voice consult concrete store ownership", () => {
  it("refreshes consult policy and delivery after an in-process write", async () => {
    const { runEmbeddedAgent, consult } = createConsultFixture();
    const sessionKey = "agent:main:voice-preparation";
    const storePath = state.statePath("consult", "sessions.sqlite");
    const target = { agentId: "main", sessionKey, storePath };
    const run = () => consult({ ...target, messageProvider: "voice" });

    const revisions = [
      ["workspace", "telegram", "chat:initial", "initial-account"],
      ["guarded", "discord", "channel:updated", "updated-account"],
    ] as const;
    for (const [revision, [permissionMode, channel, to, accountId]] of revisions.entries()) {
      await replaceSessionEntry(target, {
        sessionId: "voice-session",
        updatedAt: revision + 1,
        permissionMode,
        delivery: normalizeSessionDeliveryState({ context: { channel, to, accountId } }),
      });
      await expect(run()).resolves.toEqual({ text: "Checked" });
      expect(runEmbeddedAgent.mock.calls[revision]?.[0]).toMatchObject({
        permissionMode,
        messageProvider: channel,
        messageTo: to,
        agentAccountId: accountId,
      });
    }
  });

  it("preserves live run identity and source text through transcript storage", async () => {
    const runIdPrefix = "zoom-meetings:zoom_meeting_11111111-2222-4333-8444-123456789012";
    const { cfg, runEmbeddedAgent, consult } = createConsultFixture();
    const runIds: string[] = [];
    const secret = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    runEmbeddedAgent.mockImplementation(async (params) => {
      const target = await resolveAgentRunSessionTarget({
        ...params,
        missingSessionKey: "resolve-existing",
      });
      expect(params.runId).toBe(runIds.at(-1));
      expect(params.runId.startsWith(runIdPrefix)).toBe(true);
      const manager = SessionManager.open(target, state.workspaceDir);
      guardSessionManager(manager, {
        config: cfg,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        runId: params.runId,
      }).appendMessage(makeAgentAssistantMessage({ content: [{ type: "text", text: secret }] }));
      const persisted = SessionManager.open(target, state.workspaceDir)
        .getEntries()
        .filter((entry) => entry.type === "message");
      expect(persisted.map((entry) => readSessionMessageIdentity(entry.message)?.runId)).toEqual(
        runIds,
      );
      expect(JSON.stringify(persisted)).toContain(secret);
      return checkedResult();
    });
    for (let turn = 0; turn < 2; turn++) {
      await expect(
        consult({
          sessionKey: "agent:main:voice-identity",
          runIdPrefix,
          onRunStarted: ({ runId }) => void runIds.push(runId),
        }),
      ).resolves.toEqual({ text: "Checked" });
    }
    expect(new Set(runIds).size).toBe(2);
  });

  it.each([
    { parentAgentId: "main", locked: false },
    { parentAgentId: "other", locked: false },
    { parentAgentId: "main", locked: true },
  ])(
    "keeps parent $parentAgentId policy and routing in its configured store (locked=$locked)",
    async ({ parentAgentId, locked }) => {
      const { cfg, agentRuntime, runEmbeddedAgent, consult } = createConsultFixture();
      cfg.agents = {
        entries: { main: { workspace: state.workspaceDir }, other: {} },
        ownership: "explicit",
      };
      const spawnedBy = `agent:${parentAgentId}:parent`;
      const parentStore = agentRuntime.session.resolveStorePath(cfg.session?.store, {
        agentId: parentAgentId,
      });
      const createdActor = { type: "human", source: "profile", id: "parent-creator" } as const;
      await replaceSessionEntry(
        { agentId: parentAgentId, sessionKey: spawnedBy, storePath: parentStore },
        {
          sessionId: "parent-session",
          updatedAt: 1,
          createdVia: "operator",
          createdActor,
          sandbox: "required",
          modelSelectionLocked: locked,
          delivery: normalizeSessionDeliveryState({
            context: { channel: "discord", to: "channel:synthetic", accountId: "test-account" },
          }),
        },
      );
      const sessionKey = "agent:main:voice-child";
      const storePath = state.statePath("consult", "sessions.sqlite");
      const target = { agentId: "main", sessionKey, storePath };
      const result = consult({ ...target, spawnedBy, contextMode: "isolated" });
      if (locked) {
        await expect(result).rejects.toThrow(MODEL_SELECTION_LOCKED_MESSAGE);
        expect(runEmbeddedAgent).not.toHaveBeenCalled();
        expect(loadSessionEntry(target)).toBeUndefined();
        return;
      }
      await expect(result).resolves.toEqual({ text: "Checked" });
      const child = loadSessionEntry(target);
      expect(child).toMatchObject({ sandbox: "required", createdActor, spawnedBy });
      expect(runEmbeddedAgent.mock.calls[0]?.[0]).toMatchObject({
        messageProvider: "discord",
        messageTo: "channel:synthetic",
        agentAccountId: "test-account",
        sessionTarget: target,
      });
    },
  );
});

describe("voice consult session-entry patch conflict recovery", () => {
  function createConflictTarget() {
    return {
      agentId: "main",
      sessionKey: "agent:main:voice-conflict",
      storePath: state.statePath("consult", "sessions.sqlite"),
    };
  }

  function wrapPrepareWithCompetingWrite(
    agentRuntime: ReturnType<typeof createConsultFixture>["agentRuntime"],
    scope: ReturnType<typeof createConflictTarget>,
    injectLimit: number,
  ) {
    const original = agentRuntime.session.prepareSessionEntryPatch;
    let injected = 0;
    const prepareSessionEntryPatch = vi.fn((request: Parameters<typeof original>[0]) =>
      original({
        ...request,
        prepare: async (entry, context) => {
          const patch = await request.prepare(entry, context);
          if (injected < injectLimit) {
            injected += 1;
            // A real competing writer commits after the patch snapshot was captured,
            // so the data layer's compare-and-swap check fails at commit time.
            await replaceSessionEntry(scope, { ...entry, updatedAt: (entry.updatedAt ?? 0) + 1 });
          }
          return patch;
        },
      }),
    );
    agentRuntime.session = { ...agentRuntime.session, prepareSessionEntryPatch };
    return prepareSessionEntryPatch;
  }

  it("re-reads and retries once when a concurrent writer wins the patch race", async () => {
    const { agentRuntime, runEmbeddedAgent, consult } = createConsultFixture();
    const scope = createConflictTarget();
    await replaceSessionEntry(scope, { sessionId: "voice-session", updatedAt: 1 });
    const preparePatch = wrapPrepareWithCompetingWrite(agentRuntime, scope, 1);
    await expect(consult(scope)).resolves.toEqual({ text: "Checked" });
    expect(preparePatch).toHaveBeenCalledTimes(2);
    expect(runEmbeddedAgent).toHaveBeenCalledTimes(1);
    expect(loadSessionEntry(scope)).toMatchObject({ sessionId: "voice-session" });
  });

  it("fails only after the retry also conflicts", async () => {
    const { agentRuntime, runEmbeddedAgent, consult } = createConsultFixture();
    const scope = createConflictTarget();
    await replaceSessionEntry(scope, { sessionId: "voice-session", updatedAt: 1 });
    const preparePatch = wrapPrepareWithCompetingWrite(agentRuntime, scope, 2);
    await expect(consult(scope)).rejects.toThrow(
      "SQLite session state changed while preparing session-entry.patch",
    );
    expect(preparePatch).toHaveBeenCalledTimes(2);
    expect(runEmbeddedAgent).not.toHaveBeenCalled();
  });

  it("does not retry non-conflict patch failures", async () => {
    const { agentRuntime, runEmbeddedAgent, consult } = createConsultFixture();
    const scope = createConflictTarget();
    const original = agentRuntime.session.prepareSessionEntryPatch;
    const prepareSessionEntryPatch = vi.fn((request: Parameters<typeof original>[0]) =>
      original({
        ...request,
        prepare: () => {
          throw new Error("prepare failed for an unrelated reason");
        },
      }),
    );
    agentRuntime.session = { ...agentRuntime.session, prepareSessionEntryPatch };
    await expect(consult(scope)).rejects.toThrow("prepare failed for an unrelated reason");
    expect(prepareSessionEntryPatch).toHaveBeenCalledTimes(1);
    expect(runEmbeddedAgent).not.toHaveBeenCalled();
  });
});

it.each([
  { chatType: "direct", senderIsOwner: true, contextMode: "fork", audience: "owner-private" },
  // Meeting consults pass no ingress owner bit, so they never inherit owner-private memory.
  { chatType: "direct", senderIsOwner: undefined, contextMode: "fork", audience: "conversation" },
  { chatType: "group", senderIsOwner: true, contextMode: "isolated", audience: "conversation" },
] as const)(
  "consult children of a $chatType root (owner=$senderIsOwner, $contextMode) resolve $audience memory",
  async ({ chatType, senderIsOwner, contextMode, audience }) => {
    const { cfg, agentRuntime, consult } = createConsultFixture();
    const storePath = agentRuntime.session.resolveStorePath(cfg.session?.store, {
      agentId: "main",
    });
    const rootKey = chatType === "group" ? "agent:main:qa-channel:group:room" : "agent:main:main";
    const root = {
      sessionId: randomUUID(),
      lifecycleRevision: randomUUID(),
      chatType,
      updatedAt: 1,
    };
    await replaceSessionEntry({ agentId: "main", sessionKey: rootKey, storePath }, root);
    const sessionKey = "agent:main:subagent:meet:consult";
    await expect(
      consult({
        sessionKey,
        spawnedBy: rootKey,
        senderIsOwner,
        contextMode,
      }),
    ).resolves.toEqual({ text: "Checked" });
    const child = loadSessionEntry({ agentId: "main", sessionKey, storePath })!;
    expect(child).toMatchObject({
      spawnedBy: rootKey,
      spawnedBySessionId: root.sessionId,
      parentSessionLifecycleRevision: root.lifecycleRevision,
      spawnedBySenderIsOwner: senderIsOwner === true,
    });
    // The consult child's own turn is never the owner; only its receipt can carry that bit.
    const resolution = await resolveMemoryAudienceFromEntry(
      { agentId: "main", sessionKey, sessionId: child.sessionId, senderIsOwner: false, storePath },
      child,
    );
    expect(resolution).toMatchObject({ status: "granted", audience: { kind: audience } });
    if (resolution.status === "granted") {
      resolution.release();
    }
  },
);
