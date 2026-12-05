import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { buildSourceConversationContext, buildGroupIntro } from "../../auto-reply/reply/groups.js";
import { buildInboundMetaSystemPrompt } from "../../auto-reply/reply/inbound-meta.js";
import type { TemplateContext } from "../../auto-reply/templating.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import {
  loadSessionEntry,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.sqlite-entry.js";
import { deleteSessionEntryLifecycle } from "../../config/sessions/session-accessor.sqlite-lifecycle.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveVisibleActiveSessionRunState } from "../../gateway/server-methods/session-active-runs.js";
import { registerAgentRunCapacityWait } from "../../infra/agent-run-capacity-wait.js";
import {
  claimAgentRunContext,
  clearAgentRunContext,
  getAgentRunContext,
  getAgentRunLifecycleGeneration,
} from "../../infra/agent-run-registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createDirectOutboundTestAdapter,
  createOutboundTestPlugin,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import {
  buildCurrentTurnInstructions,
  splitExtraSystemPrompt,
} from "../internal-runtime-context.js";
import { prepareEmbeddedSessionState } from "./session-preparation.js";

vi.mock("../subagents/registry/subagent-registry-read.js", () => ({
  getLatestLiveSubagentRunByChildSessionKey: () => undefined,
  isSubagentRunQueued: () => false,
}));
vi.mock("../../sessions/session-state-events.js", () => ({
  recordSessionHumanDirectMessage: vi.fn(),
}));
vi.mock("../../skills/discovery/agent-filter.js", () => ({
  resolveEffectiveAgentSkillFilter: () => undefined,
}));
// mock-isolation: Session-preparation tests own their skill snapshot and exec eligibility without host storage.
vi.mock("./runtime-loaders.js", () => ({
  loadSkillsRuntime: async () => ({
    getRemoteSkillEligibility: () => ({}),
    resolveReusableWorkspaceSkillSnapshot: skillSnapshot,
  }),
  loadExecDefaultsRuntime: async () => ({
    resolveNodeExecEligibilityAsync: () => ({ canExec: false }),
  }),
}));

const { skillSnapshot } = vi.hoisted(() => ({
  skillSnapshot: vi.fn(() => ({
    snapshot: undefined as SessionEntry["skillsSnapshot"],
    shouldRefresh: false,
  })),
}));

type Prepare = Parameters<typeof prepareEmbeddedSessionState>[0];
const preparedRunId = "command-session-test";
function prepare(params: Pick<Prepare, "opts"> & Partial<Prepare>) {
  return prepareEmbeddedSessionState({
    runId: preparedRunId,
    cfg: {},
    sessionAgentId: "main",
    sessionId: "conversation-id",
    storePath: "/unused/command.sqlite",
    lifecycleGeneration: getAgentRunLifecycleGeneration(),
    executionWorkspaceDir: "/workspace",
    watchSkills: false,
    isNewSession: false,
    isSubagentLaneTurn: false,
    suppressVisibleSessionEffects: true,
    sessionStateActor: { actorType: "agent" },
    ...params,
  });
}
afterEach(() => {
  clearAgentRunContext(preparedRunId);
  skillSnapshot.mockReturnValue({ snapshot: undefined, shouldRefresh: false });
  resetPluginRuntimeStateForTest();
});

it.each([
  { refresh: true, skipTouch: false, current: "original" },
  { refresh: true, skipTouch: true, current: "original" },
  { refresh: false, skipTouch: false, current: "original" },
  { refresh: false, skipTouch: true, current: "original" },
  { refresh: true, skipTouch: false, current: "policy-cleared" },
  { refresh: true, skipTouch: false, current: "deleted" },
  { refresh: true, skipTouch: false, current: "replaced" },
])(
  "prepares session metadata against the current row (refresh=$refresh, skipTouch=$skipTouch, current=$current)",
  async (testCase) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const sessionKey = "agent:main:prepare-metadata";
      const scope = {
        agentId: "main",
        sessionKey,
        storePath: path.join(state.sessionsDir(), "sessions.json"),
      };
      const initial = (await replaceSessionEntry(scope, {
        sessionId: "metadata-session",
        updatedAt: 1,
        sessionStartedAt: 1,
        lastInteractionAt: 1,
        agentStatus: { note: "busy", expiresAt: 10 },
        elevatedLevel: "full",
        inheritedToolAllow: ["exec"],
        sendPolicy: "allow",
      }))!;
      const snapshot = { prompt: "skill instructions", skills: [], version: 1 };
      const store: Record<string, SessionEntry> = { [sessionKey]: initial };
      if (testCase.current === "policy-cleared" || testCase.current === "replaced") {
        const replaced = testCase.current === "replaced";
        await replaceSessionEntry(scope, {
          sessionId: replaced ? "replacement-session" : initial.sessionId,
          updatedAt: 2,
          label: replaced ? "Replacement" : "Renamed while preparing",
          ...(replaced ? {} : { sessionStartedAt: 1, sendPolicy: "deny" as const }),
        });
      } else if (testCase.current === "deleted") {
        await deleteSessionEntryLifecycle({
          ...scope,
          target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
          archiveTranscript: false,
          deleteTranscriptWithoutArchive: true,
        });
      }
      const before = loadSessionEntry({ ...scope, readConsistency: "latest" });
      if (testCase.current === "deleted") {
        expect(before).toBeUndefined();
      } else if (testCase.current === "replaced") {
        expect(before?.sessionId).toBe("replacement-session");
      }
      skillSnapshot.mockReturnValue({
        snapshot: testCase.refresh ? snapshot : undefined,
        shouldRefresh: testCase.refresh,
      });
      const prepared = await prepare({
        opts: { message: "hello", skipInitialSessionTouch: testCase.skipTouch },
        sessionEntry: initial,
        sessionStore: store,
        sessionKey,
        sessionId: initial.sessionId,
        storePath: scope.storePath,
        executionWorkspaceDir: state.workspaceDir,
        isSubagentLaneTurn: true,
        suppressVisibleSessionEffects: false,
        sessionStateActor: { actorType: "human" },
      });
      const persisted = loadSessionEntry({ ...scope, readConsistency: "latest" });
      expect(persisted).toEqual(prepared.sessionEntry);
      expect(store[sessionKey]).toEqual(prepared.sessionEntry);
      if (testCase.current === "deleted" || testCase.current === "replaced") {
        expect(prepared.sessionEntry).toEqual(before);
        return;
      }
      expect(prepared.sessionEntry).toMatchObject({
        sessionId: "metadata-session",
        sessionStartedAt: 1,
        lastInteractionAt: testCase.skipTouch ? 1 : expect.any(Number),
      });
      expect(prepared.sessionEntry?.skillsSnapshot).toEqual(
        testCase.refresh ? snapshot : undefined,
      );
      expect(prepared.sessionEntry?.agentStatus).toEqual(
        testCase.skipTouch ? { note: "busy", expiresAt: 10 } : undefined,
      );
      if (testCase.current === "policy-cleared") {
        expect(prepared.sessionEntry).toMatchObject({
          label: "Renamed while preparing",
          sendPolicy: "deny",
        });
        expect(prepared.sessionEntry?.elevatedLevel).toBeUndefined();
        expect(prepared.sessionEntry?.inheritedToolAllow).toBeUndefined();
      }
    });
  },
);

it.each([
  { opts: { verboseOnce: "off" }, verboseOverride: undefined, saved: "full" },
  { opts: {}, verboseOverride: "off" as const, saved: "off" },
])("runs at verbose off and saves $saved for $opts", async ({ opts, verboseOverride, saved }) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const sessionKey = "agent:main:shared-voice";
    const scope = {
      agentId: "main",
      sessionKey,
      storePath: path.join(state.sessionsDir(), "sessions.json"),
    };
    const initial = (await replaceSessionEntry(scope, {
      sessionId: "shared-session",
      updatedAt: 1,
      verboseLevel: "full",
    }))!;

    const prepared = await prepare({
      opts: { message: "hello", ...opts },
      sessionEntry: initial,
      sessionStore: { [sessionKey]: initial },
      sessionKey,
      sessionId: initial.sessionId,
      storePath: scope.storePath,
      executionWorkspaceDir: state.workspaceDir,
      suppressVisibleSessionEffects: false,
      sessionStateActor: { actorType: "human" },
      verboseOverride,
      persistedVerbose: "full",
    });

    expect(prepared.resolvedVerboseLevel).toBe("off");
    expect(getAgentRunContext(preparedRunId)?.verboseLevel).toBe("off");
    expect(loadSessionEntry({ ...scope, readConsistency: "latest" })?.verboseLevel).toBe(saved);
  });
});

it.each([
  { internal: false, intake: "public" },
  { internal: true, intake: "public" },
  { internal: false, intake: "coordination" },
  { internal: false, intake: "private" },
] as const)(
  "projects command startup and capacity waits (internal=$internal, intake=$intake)",
  async ({ internal, intake }) => {
    const sessionKey = "agent:main:command-activity";
    const sessionId = "command-activity-session";
    const lifecycleGeneration = getAgentRunLifecycleGeneration();
    const state = () =>
      resolveVisibleActiveSessionRunState({
        storePath: "/unused/command.sqlite",
        requestedKey: sessionKey,
        canonicalKey: sessionKey,
        sessionId,
        agentId: "main",
      });

    let releaseWait: (() => void) | undefined;
    try {
      if (intake === "private") {
        // Gateway admission registers private completion intake hidden before the command runs.
        claimAgentRunContext(preparedRunId, {
          sessionKey,
          agentId: "main",
          isControlUiVisible: false,
          sessionEventDelivery: false,
          projectSessionMessages: false,
          projectSessionActive: false,
          lifecycleGeneration,
        });
      }
      await prepare({
        opts: {
          message: "hello",
          ...(intake === "coordination"
            ? {
                inputProvenance: {
                  kind: "inter_session" as const,
                  sourceTool: "sessions_send",
                  sourceRole: "subagent" as const,
                },
              }
            : {}),
          ...(intake === "private"
            ? {
                privateCompletion: true as const,
                inputProvenance: {
                  kind: "inter_session" as const,
                  sourceTool: "subagent_announce",
                  sourceSessionKey: "agent:main:subagent:child",
                },
              }
            : {}),
        },
        sessionKey,
        sessionId,
        lifecycleGeneration,
        suppressVisibleSessionEffects: internal,
        sessionStateActor: { actorType: "human" },
      });
      const hidden = internal || intake !== "public";
      const active = hidden ? { active: false, runIds: [] } : { active: true };
      expect(getAgentRunContext(preparedRunId)?.isControlUiVisible).toBe(!hidden);
      expect(state()).toEqual(active);
      releaseWait = registerAgentRunCapacityWait(preparedRunId, lifecycleGeneration);
      expect(state()).toEqual(hidden ? active : { active: true, status: "queued" });
      releaseWait?.();
      expect(state()).toEqual(active);
    } finally {
      releaseWait?.();
      clearAgentRunContext(preparedRunId);
    }
    expect(state()).toEqual({ active: false, runIds: [] });
  },
);

it.each([
  ["subagent_settle", "persistent"],
  ["sessions_send", "persistent"],
  ["sessions_send", "turn"],
  ["subagent_announce", "turn"],
  ["sessions_send", "span"],
])("keeps %s instructions in their %s scope", async (sourceTool, placement) => {
  const prompt = "Turn instructions.\n\nPersistent policy.";
  for (const sessionKey of ["agent:main:cron:nightly:run:123", "agent:main:subagent:123"]) {
    const completion = placement !== "persistent";
    const { opts } = await prepare({
      opts: {
        message: "Child finished.",
        extraSystemPrompt: prompt,
        inputProvenance: { kind: "inter_session", sourceTool },
        runContext: { messageChannel: "webchat" },
        replyExpectation: completion && sourceTool === "sessions_send" ? "optional" : undefined,
        privateCompletion: completion && sourceTool === "subagent_announce" ? true : undefined,
        extraSystemPromptTurnContext:
          placement === "span" ? { start: 0, text: "Turn instructions." } : undefined,
      },
      sessionKey,
      isSubagentLaneTurn: sessionKey.includes(":subagent:"),
      sessionEntry: {
        sessionId: "conversation-id",
        updatedAt: 1,
        chatType: "direct",
        delivery: { kind: "internal" },
      },
    });
    expect(opts.silentReplyPromptMode).toBeUndefined();
    if (placement === "turn") {
      expect(opts.extraSystemPrompt).toBeUndefined();
      expect(opts.runtimeContextFragments).toEqual([buildCurrentTurnInstructions(prompt)]);
      continue;
    }
    expect(opts.extraSystemPrompt).toBe(prompt);
    expect(opts.runtimeContextFragments).toBeUndefined();
    expect(splitExtraSystemPrompt(opts)).toEqual({
      persistent: placement === "span" ? "Persistent policy." : prompt,
      turn: placement === "span" ? "Turn instructions." : undefined,
    });
  }
});

it.each([
  ["webchat", "direct", undefined, false],
  ["webchat", "direct", true, false],
  ["slack", "direct", undefined, false],
  ["slack", "channel", undefined, false],
  ["webchat", "direct", undefined, true],
] as const)(
  "preserves %s %s completion context (private=%s, returned=%s)",
  async (channel, chatType, privateCompletion, returned) => {
    const sessionKey = "agent:main:conversation";
    const shared = chatType === "channel";
    const sourceTool = returned ? "sessions_send" : "subagent_settle";
    const guidance = returned ? "Consume this returned result once." : undefined;
    const ctx: TemplateContext = {
      Provider: channel,
      Surface: channel,
      OriginatingChannel: channel,
      ChatType: chatType,
      ...(channel === "slack"
        ? { AccountId: "work", OriginatingTo: "C123", MessageThreadId: "42" }
        : {}),
    };
    const entry: SessionEntry = {
      sessionId: "conversation-id",
      updatedAt: 1,
      chatType,
      groupActivation: shared ? "always" : undefined,
      delivery:
        channel === "webchat"
          ? { kind: "internal" }
          : normalizeSessionDeliveryState({
              context: { channel, to: "C123", accountId: "work", threadId: "42" },
              origin: { provider: channel, surface: channel, chatType },
            }),
    };
    const normalContext = [
      buildInboundMetaSystemPrompt(ctx, {}),
      buildSourceConversationContext({ sessionCtx: ctx }),
      shared && buildGroupIntro({ activation: "always", defaultActivation: "mention" }),
    ]
      .filter(Boolean)
      .join("\n\n");
    const prepared = await prepare({
      opts: {
        message: "Child finished.",
        channel,
        to: ctx.OriginatingTo,
        accountId: ctx.AccountId,
        threadId: ctx.MessageThreadId,
        privateCompletion,
        replyExpectation: returned ? "optional" : undefined,
        extraSystemPrompt: guidance,
        inputProvenance: { kind: "inter_session", sourceTool },
      },
      sessionEntry: entry,
      sessionKey,
    });
    expect(prepared.opts.extraSystemPrompt).toBe(normalContext);
    expect(splitExtraSystemPrompt(prepared.opts)).toEqual({ persistent: "", turn: normalContext });
    expect(prepared.opts.runtimeContextFragments).toEqual(
      guidance ? [buildCurrentTurnInstructions(guidance)] : undefined,
    );
    expect(prepared.opts.privateCompletion).toBe(privateCompletion);
    expect(prepared.opts.silentReplyPromptMode).toBe("none");
    expect(prepared.opts.inputProvenance).toEqual({ kind: "inter_session", sourceTool });
  },
);

function registerTelegramFormatPlugin() {
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "telegram",
        source: "test",
        plugin: {
          ...createOutboundTestPlugin({
            id: "telegram",
            outbound: createDirectOutboundTestAdapter({ channel: "telegram" }),
          }),
          agentPrompt: {
            inboundFormattingHints: ({ accountId }) => ({
              text_markup: accountId === "rich" ? "markdown_telegram_rich" : "markdown",
              rules: [],
            }),
          },
        } satisfies ChannelPlugin,
      },
    ]),
  );
}

const telegramConversation: SessionEntry = {
  sessionId: "conversation-id",
  updatedAt: 1,
  chatType: "direct",
  delivery: normalizeSessionDeliveryState({
    context: { channel: "telegram", to: "1222", accountId: "rich" },
    origin: { provider: "telegram", surface: "telegram", chatType: "direct" },
  }),
};

it.each([
  { deliver: true, replyAccountId: "rich", markup: "markdown_telegram_rich" },
  { deliver: true, replyAccountId: "plain", markup: "markdown" },
  // A private completion keeps the stored conversation's format, like the session's own turns.
  { deliver: false, replyAccountId: undefined, markup: "markdown_telegram_rich" },
])("uses the delivering account's format once ($deliver, $replyAccountId)", async (testCase) => {
  registerTelegramFormatPlugin();
  const ctx: TemplateContext = {
    Provider: "telegram",
    Surface: "telegram",
    OriginatingChannel: "telegram",
    OriginatingTo: "1222",
    AccountId: "rich",
    ChatType: "direct",
  };
  const { opts: prepared } = await prepare({
    opts: {
      message: "Child finished.",
      deliver: testCase.deliver,
      replyAccountId: testCase.replyAccountId,
      inputProvenance: { kind: "inter_session", sourceTool: "subagent_settle" },
      runContext: { messageChannel: "telegram", currentChannelId: "1222", accountId: "rich" },
    },
    sessionKey: "agent:main:telegram:direct:1222",
    sessionEntry: telegramConversation,
  });
  const prompt = prepared.extraSystemPrompt ?? "";
  expect(prompt).toContain('"account_id": "rich"');
  expect(prompt.split("### Delivery Format")).toHaveLength(2);
  expect(prompt).toContain(`"text_markup": "${testCase.markup}"`);
  if (testCase.markup === "markdown_telegram_rich") {
    expect(prompt).toBe(
      [
        buildInboundMetaSystemPrompt(ctx, {}),
        buildSourceConversationContext({ sessionCtx: ctx }),
      ].join("\n\n"),
    );
  }
});

it("describes the session's conversation on internal-channel peer turns", async () => {
  registerTelegramFormatPlugin();
  const turn = (opts: Omit<Prepare["opts"], "message">) =>
    prepare({
      opts: { message: "Peer message.", ...opts },
      sessionKey: "agent:main:telegram:direct:1222",
      sessionEntry: telegramConversation,
    }).then((prepared) => prepared.opts.extraSystemPrompt);
  const delivering = await turn({
    deliver: true,
    inputProvenance: { kind: "inter_session", sourceTool: "subagent_settle" },
    runContext: { messageChannel: "telegram", currentChannelId: "1222", accountId: "rich" },
  });
  // sessions_send runs on the internal channel; its prompt still names the stored chat.
  const peer = await turn({
    channel: "webchat",
    inputProvenance: { kind: "inter_session", sourceTool: "sessions_send" },
  });

  expect(delivering).toContain("### Delivery Format");
  expect(peer).toBe(delivering);
});

it("keeps a returned sessions_send result's prompt and routing as on the session's peer turns", async () => {
  registerTelegramFormatPlugin();
  const guidance = "Another session returned the result. This result is delivered once.";
  const route = {
    channel: "webchat",
    deliver: false,
    sourceReplyDeliveryMode: "message_tool_only",
    senderIsOwner: true,
  } as const;
  const turn = (opts: Omit<Prepare["opts"], "message">) =>
    prepare({
      opts: { message: "Peer reply.", ...route, ...opts },
      sessionKey: "agent:main:telegram:direct:1222",
      sessionEntry: telegramConversation,
    }).then((prepared) => prepared.opts);
  const peer = await turn({
    inputProvenance: { kind: "inter_session", sourceTool: "sessions_send" },
  });
  const inputProvenance = { kind: "inter_session", sourceTool: "sessions_send" } as const;
  const returned = await turn({
    replyExpectation: "optional",
    extraSystemPrompt: guidance,
    inputProvenance,
  });

  // Claude CLI renders extraSystemPrompt into its system prompt; the guidance rides with the turn.
  expect(returned.extraSystemPrompt).toBe(peer.extraSystemPrompt);
  expect(returned.extraSystemPrompt).not.toContain(guidance);
  expect(returned.runtimeContextFragments).toEqual([buildCurrentTurnInstructions(guidance)]);
  expect(returned).toMatchObject({ ...route, replyExpectation: "optional", inputProvenance });
  expect(returned.runContext).toEqual(peer.runContext);
});
