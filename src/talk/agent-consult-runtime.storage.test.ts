import { randomUUID } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSessionMessageIdentity } from "../../packages/gateway-client/src/session-projection-message-identity.js";
import type { RunEmbeddedAgentParams } from "../agents/embedded-agent-runner/run/params.js";
import { resolveAgentRunSessionTarget } from "../agents/run-session-target.js";
import { guardSessionManager } from "../agents/session-tool-result-guard-wrapper.js";
import { SessionManager } from "../agents/sessions/index.js";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { loadSessionEntry, replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createMeetingRealtimeEngineBindings } from "../meeting-bot/agent-consult.js";
import { TEST_MEETING_PLATFORM_METADATA } from "../meeting-bot/observation-provenance.test-support.js";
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
  it("does not reuse a previously forked meeting transcript after switching to no tools", async () => {
    const { cfg, agentRuntime } = createConsultFixture();
    const dispatch = vi.fn<typeof agentRuntime.runCommandFromIngress>(async () => ({
      ...checkedResult(),
      payloads: [{ text: "Checked", mediaUrl: null }],
    }));
    const storePath = agentRuntime.session.resolveStorePath(cfg.session?.store, {
      agentId: "main",
    });
    const parentKey = "agent:main:main";
    const legacyKey = "agent:main:subagent:test-meeting:meeting-1";
    const parentId = randomUUID();
    const legacyId = randomUUID();
    const privateText = "Private requester context, not meeting content";
    for (const [sessionKey, sessionId] of [
      [parentKey, parentId],
      [legacyKey, legacyId],
    ] as const) {
      const target = { agentId: "main", sessionKey, sessionId, storePath };
      await replaceSessionEntry(target, {
        sessionId,
        lifecycleRevision: randomUUID(),
        chatType: "direct",
        updatedAt: 1,
      });
      const manager = await SessionManager.openAsync(target, state.workspaceDir);
      await manager.appendMessageAsync({
        role: "user",
        content: privateText,
        timestamp: 1,
      });
    }
    const bindings = createMeetingRealtimeEngineBindings({
      platform: TEST_MEETING_PLATFORM_METADATA,
      config: { realtime: { agentId: "main", toolPolicy: "none" } },
      fullConfig: cfg,
      runtime: { agent: { ...agentRuntime, runCommandFromIngress: dispatch } },
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    });
    await expect(
      bindings.consultAgent({
        meetingSessionId: "meeting-1",
        requesterSessionKey: parentKey,
        transcript: [{ role: "user", text: "Meeting question" }],
        args: { question: "Answer only the meeting question" },
      }),
    ).resolves.toEqual({ text: "Checked" });
    const dispatched = expectDefined(dispatch.mock.calls[0]?.[0], "meeting consult run");
    const target = await resolveAgentRunSessionTarget({
      agentId: "main",
      config: cfg,
      sessionKey: dispatched.sessionKey,
      sessionId: expectDefined(
        loadSessionEntry({
          agentId: "main",
          sessionKey: expectDefined(dispatched.sessionKey, "meeting session key"),
          storePath,
        }),
        "meeting session entry",
      ).sessionId,
      missingSessionKey: "resolve-existing",
    });
    expect(target.sessionId).not.toBe(legacyId);
    const transcript = await SessionManager.openAsync(target, state.workspaceDir);
    expect(JSON.stringify(transcript.getEntries())).not.toContain(privateText);
    expect(dispatched).toMatchObject({ toolsAllow: [] });
    expect(dispatched.message).toContain("Meeting question");
    expect(dispatched.message).not.toContain(privateText);
    const child = expectDefined(loadSessionEntry(target), "isolated meeting child");
    expect(child.spawnedBy).toBe(parentKey);
    const resolution = await resolveMemoryAudienceFromEntry(
      { ...target, senderIsOwner: false },
      child,
    );
    try {
      expect(resolution).toMatchObject({ status: "granted", audience: { kind: "conversation" } });
    } finally {
      if (resolution.status === "granted") {
        resolution.release();
      }
    }
    expect(loadSessionEntry({ agentId: "main", sessionKey: legacyKey, storePath })?.sessionId).toBe(
      legacyId,
    );
  });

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

  it("refuses a pinned agent turn if registration replaces the selected session", async () => {
    const { agentRuntime, consult } = createConsultFixture();
    const target = {
      agentId: "main",
      sessionKey: "agent:main:phone-desk",
      storePath: state.statePath("consult", "sessions.sqlite"),
    };
    await replaceSessionEntry(target, { sessionId: "selected", updatedAt: 1 });
    const dispatch = vi.fn<typeof agentRuntime.runCommandFromIngress>(async () => ({
      ...checkedResult(),
      payloads: [{ text: "Checked", mediaUrl: null }],
    }));
    const cleanup = vi.fn();

    await expect(
      consult({
        ...target,
        agentRuntime: { ...agentRuntime, runCommandFromIngress: dispatch },
        expectedSessionId: "selected",
        runner: "agent-turn",
        onRunStarted: async () => {
          await replaceSessionEntry(target, { sessionId: "replacement", updatedAt: 2 });
          return { cleanup };
        },
      }),
    ).rejects.toThrow("session replaced");

    expect(loadSessionEntry(target)?.sessionId).toBe("replacement");
    expect(dispatch).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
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

it.each([
  { chatType: "direct", senderIsOwner: true, contextMode: "fork", audience: "owner-private" },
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
