import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../test/helpers/promise.js";
import { INTERNAL_WAKE_TRANSCRIPT_PROMPTS } from "../auto-reply/heartbeat.js";

const mocks = vi.hoisted(() => ({
  generate: vi.fn(),
  utility: vi.fn(),
  readTranscript: vi.fn(),
  prepareSkills: vi.fn(),
  patch: vi.fn(),
  load: vi.fn(),
}));

// mock-isolation: Title routing uses fixture model choices without reading provider configuration.
vi.mock("../agents/utility-model.js", () => ({
  resolveUtilityModelSelectionForAgent: (params: unknown) => {
    const modelRef: string | undefined = mocks.utility(params);
    return modelRef ? { modelRef, source: "config" } : { disabled: "config" };
  },
}));
// mock-isolation: Controlled label results exercise title lifecycle without live model requests.
vi.mock("../auto-reply/reply/conversation-label-generator.js", () => ({
  generateConversationLabelWithFallback: mocks.generate,
}));
// mock-isolation: Title orchestration writes synthetic entry state instead of acquiring a persistence owner.
vi.mock("../config/sessions/session-accessor.js", () => ({
  patchSessionEntryCore: mocks.patch,
}));
// mock-isolation: Title orchestration reads synthetic session entries without starting storage workers.
vi.mock("../config/sessions/session-entry-read-runtime.js", () => ({
  readSessionEntryReadOnlyInWorker: async (scope: unknown) => mocks.load(scope),
}));
// mock-isolation: Registry and transport behavior are covered by the real-provider title suites.
vi.mock("../skills/discovery/chat-commands.js", () => ({
  prepareSkillCommandsForWorkspace: mocks.prepareSkills,
}));
// mock-isolation: Title orchestration tests supply transcript reads without starting workers.
vi.mock("./session-transcript-title-reader.js", () => ({
  readSessionTitleFieldsFromTranscriptAsync: mocks.readTranscript,
}));

import { AgentHarnessModelRequestPolicyError } from "../agents/harness/errors.js";
import { clearAgentHarnesses, registerAgentHarness } from "../agents/harness/registry.js";
import type { WorktreeSourceStage } from "../agents/worktrees/types.js";
import type { InternalSessionEntry, SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { runWithAsyncWorkResources } from "../shared/async-work-resources.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import type { ChatAttachment } from "./chat-attachments.js";
import {
  buildDashboardSessionTitleSource,
  generateWorktreeSessionTitle,
  maybeGenerateDashboardSessionTitle,
  maybeGenerateSessionTitle,
  prepareDashboardSessionTitle,
} from "./dashboard-session-title.js";
import { deriveGoalSessionTitle } from "./derive-goal-session-title.js";

const cfg: OpenClawConfig = {
  agents: { defaults: { model: { primary: "openai/gpt-5.5" } } },
};
const baseEntry: SessionEntry = { sessionId: "session-1", updatedAt: 1 };
const titleDefaults = {
  cfg,
  agentId: "main",
  sessionId: "session-1",
  sessionKey: "agent:main:dashboard:chat-1",
  storePath: "/tmp/openclaw/sessions.json",
  userMessage: "Help me plan the release",
};

function titleParams(entry: SessionEntry | undefined = baseEntry) {
  mocks.load.mockReturnValue(entry);
  return { ...titleDefaults, entry };
}

function mockSessionUpdate(current: InternalSessionEntry): void {
  mocks.patch.mockImplementation(async (_scope, update) => {
    const patch = await update({ ...current });
    const result = patch ? { ...current, ...patch } : current;
    mocks.load.mockReturnValue(result);
    return result;
  });
}

function pendingLabel(once = false) {
  const started = createDeferredCore();
  const label = createDeferredCore<string>();
  const generate = () => {
    started.resolve();
    return label.promise;
  };
  if (once) {
    mocks.generate.mockImplementationOnce(generate);
  } else {
    mocks.generate.mockImplementation(generate);
  }
  return { ...label, started: started.promise };
}

function expectCalls(count: number, ...fns: Array<{ mock: { calls: unknown[][] } }>) {
  for (const fn of fns) {
    expect(fn.mock.calls).toHaveLength(count);
  }
}

function worktreeRequest(params: ReturnType<typeof titleParams>) {
  const callbacks = { onError: vi.fn(), onTitleStateChanged: vi.fn() };
  return { ...callbacks, worktree: generateWorktreeSessionTitle({ ...params, ...callbacks }) };
}

async function expectTitleRoute(expected: Record<string, string>, entry = baseEntry, config = cfg) {
  mockSessionUpdate(entry);
  await expect(
    maybeGenerateDashboardSessionTitle({ ...titleParams(entry), cfg: config }),
  ).resolves.toBe(true);
  expect(mocks.generate).toHaveBeenCalledWith(expect.objectContaining(expected));
}

describe("maybeGenerateDashboardSessionTitle", () => {
  beforeEach(() => {
    mocks.generate.mockReset().mockResolvedValue("Release Planning");
    mocks.utility.mockReset().mockReturnValue("openai/gpt-5.6-luna");
    mocks.patch.mockReset();
    mocks.load.mockReset().mockReturnValue(baseEntry);
    mocks.readTranscript.mockReset().mockReturnValue({
      firstUserMessage: null,
      lastMessagePreview: null,
    });
    mocks.prepareSkills.mockReset().mockResolvedValue([]);
    mockSessionUpdate(baseEntry);
  });

  afterEach(() => vi.useRealTimers());

  it.each([
    ["Plan the release", 0],
    ["[Wed 2026-10-28 12:00 PDT] Plan the release", 0],
    ["/topic Plan the release", 1],
    ["[Wed 2026-10-28 12:00 PDT] /skill topic Plan the release", 1],
  ] as const)(
    "prepares skill commands only when needed for %s",
    async (userMessage, preparations) => {
      mocks.prepareSkills.mockResolvedValue([
        { name: "topic", skillName: "topic", description: "Discuss a topic" },
      ]);
      await expect(
        prepareDashboardSessionTitle({ cfg, agentId: "main", userMessage }),
      ).resolves.toBe("Release Planning");
      expect(mocks.prepareSkills).toHaveBeenCalledTimes(preparations);
      expect(mocks.generate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          userMessage: "Plan the release",
          utilityOnly: true,
          streamParamsMode: "preferred",
        }),
      );
    },
  );

  it("resolves a library-slug /skill command through the pinned session entry", async () => {
    const skillLibrarySelections = [
      {
        skillId: "00000000-0000-0000-0000-000000000001",
        revision: "1".repeat(64),
        name: "guide",
        ownerProfileId: null,
      },
    ];
    const entry = { ...baseEntry, skillLibrarySelections };
    const librarySpec = {
      name: "s_guide_abc",
      skillName: "s_guide_abc",
      librarySlug: "topic",
      description: "Discuss a topic",
    };
    // Library specs materialize from the pinned entry's selections, which only
    // reach title preparation on the entry-carrying path.
    mocks.prepareSkills.mockImplementation(async (params: { sessionEntry?: SessionEntry }) =>
      params.sessionEntry?.skillLibrarySelections?.length ? [librarySpec] : [],
    );
    mockSessionUpdate(entry);

    await expect(
      maybeGenerateDashboardSessionTitle({
        ...titleParams(entry),
        userMessage: "[Wed 2026-10-28 12:00 PDT] /skill topic Plan the release",
      }),
    ).resolves.toBe(true);

    expect(mocks.prepareSkills).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sessionEntry: expect.objectContaining({ skillLibrarySelections }),
        sessionKey: "agent:main:dashboard:chat-1",
      }),
      expect.any(Function),
    );
    expect(mocks.generate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        userMessage: "Plan the release",
        streamParamsMode: "preferred",
      }),
    );
  });

  it.each(Object.entries(INTERNAL_WAKE_TRANSCRIPT_PROMPTS))(
    "does not generate a title from a %s wake",
    async (_kind, userMessage) => {
      await expect(
        prepareDashboardSessionTitle({ cfg, agentId: "main", userMessage }),
      ).resolves.toBeNull();
      await expect(
        maybeGenerateDashboardSessionTitle({ ...titleParams(), userMessage }),
      ).resolves.toBe(false);
      expectCalls(0, mocks.generate, mocks.patch);
    },
  );

  it("routes both attempts through the effective session model and auth profile", async () => {
    mocks.utility.mockReturnValue("anthropic/claude-haiku-4-5@work");
    await expectTitleRoute(
      {
        utilityModelRef: "anthropic/claude-haiku-4-5@work",
        regularModelRef: "anthropic/claude-fable-5@work",
        preferredProfile: "work",
        streamParamsMode: "preferred",
      },
      {
        ...baseEntry,
        providerOverride: "anthropic",
        modelOverride: "claude-fable-5",
        authProfileOverride: "work",
      },
    );
  });

  it("preserves a locked session harness as the title runtime owner", async () => {
    await expectTitleRoute(
      { agentHarnessRuntimeOverride: "codex" },
      {
        ...baseEntry,
        agentHarnessId: "codex",
        agentRuntimeOverride: "openclaw",
        modelSelectionLocked: true,
      },
    );
  });

  it.each([
    ["follows the default route for a runtime stored without a user choice", undefined, undefined],
    ["keeps a runtime the user chose", "user", "codex"],
  ] as const)("%s", async (_case, agentRuntimeOverrideSource, runtime) => {
    await expectTitleRoute(
      {},
      {
        ...baseEntry,
        providerOverride: "openai",
        modelOverride: "gpt-5.5",
        agentRuntimeOverride: "codex",
        ...(agentRuntimeOverrideSource ? { agentRuntimeOverrideSource } : {}),
      },
    );
    expect(mocks.generate.mock.calls[0]?.[0]?.agentHarnessRuntimeOverride).toBe(runtime);
  });

  it.each([
    ["a chat-only harness with the agent's model", {}, "openai/gpt-5.5", "openai"],
    [
      "a harness with one-off completions with its own model",
      { runIsolatedCompletionV2: vi.fn() },
      "acp-fixture/agent-model",
      "acp-fixture",
    ],
  ])("names a chat on %s", async (_case, completion, regularModelRef, primaryProvider) => {
    registerAgentHarness({
      id: "acp-fixture",
      label: "ACP fixture",
      supports: ({ provider }) =>
        provider === "acp-fixture"
          ? { supported: true, priority: 100 }
          : { supported: false, reason: "fixture route only" },
      runAttempt: vi.fn(),
      ...completion,
    });
    try {
      await expectTitleRoute(
        { regularModelRef },
        { ...baseEntry, providerOverride: "acp-fixture", modelOverride: "agent-model" },
      );
      expect(mocks.utility).toHaveBeenCalledWith(expect.objectContaining({ primaryProvider }));
    } finally {
      clearAgentHarnesses();
    }
  });

  it("preserves the native primary auth profile for utility models under ACP", async () => {
    await expectTitleRoute(
      {
        utilityModelRef: "openai/gpt-5.6-luna",
        regularModelRef: "openai/gpt-5.5@personal",
        preferredProfile: "personal",
      },
      baseEntry,
      {
        agents: {
          defaults: {
            model: { primary: "openai/gpt-5.5@personal" },
            utilityModel: "openai/gpt-5.6-luna",
          },
          entries: { main: { model: "harness-only@harness-profile", runtime: { type: "acp" } } },
        },
      },
    );
  });

  it("keeps a persisted name while initializing its follow-up window", async () => {
    const current = { ...baseEntry, displayName: "My release" };
    mockSessionUpdate(current);
    const params = titleParams(current);
    await expect(maybeGenerateDashboardSessionTitle({ ...params, entry: baseEntry })).resolves.toBe(
      false,
    );
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.load()).toMatchObject({
      displayName: "My release",
      conversationLabelRefinement: { remainingMessages: 6 },
    });
  });

  it("counts distinct messages waiting behind an earlier naming operation", async () => {
    const entry = {
      ...baseEntry,
      displayName: "Email",
      conversationLabelRefinement: {
        sessionId: baseEntry.sessionId,
        remainingMessages: 6,
        lastMessageId: "opening",
      },
    };
    let current = entry;
    mocks.load.mockImplementation(() => current);
    const started = createDeferredCore();
    const release = createDeferredCore();
    let writes = 0;
    mocks.patch.mockImplementation(async (_scope, update) => {
      if (writes++ === 0) {
        started.resolve();
        await release.promise;
      }
      const patch = await update({ ...current });
      if (patch) {
        current = { ...current, ...patch };
      }
      return current;
    });
    const first = maybeGenerateDashboardSessionTitle({
      ...titleDefaults,
      userMessage: "Check the mailbox",
      messageId: "one",
    });
    await started.promise;
    const second = maybeGenerateDashboardSessionTitle({
      ...titleDefaults,
      userMessage: "Check the mail rules",
      messageId: "two",
    });
    release.resolve();
    await Promise.all([first, second]);
    expect(current.conversationLabelRefinement).toMatchObject({
      remainingMessages: 4,
      lastMessageId: "two",
    });
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("titles over an Android platform auto-label without treating it as a rename", async () => {
    const entry = { ...baseEntry, autoLabel: "OpenClaw App · Pixel · 1234567890ab" };
    mockSessionUpdate(entry);

    await expect(
      maybeGenerateDashboardSessionTitle({
        ...titleParams(entry),
        sessionKey: "agent:main:node-1234567890ab",
      }),
    ).resolves.toBe(true);

    expect(mocks.generate.mock.calls[0]?.[0].streamParamsMode).toBeUndefined();
    const update = mocks.patch.mock.calls[0]?.[1];
    expect(await update?.({ ...entry })).toEqual({
      displayName: "Release Planning",
      conversationLabelRefinement: {
        sessionId: "session-1",
        remainingMessages: 6,
      },
    });
  });

  it("waits for the actual first input after a prepared title", async () => {
    await expect(
      maybeGenerateSessionTitle({
        ...titleParams(),
        allowReassessment: true,
        awaitingFirstMessage: true,
      }),
    ).resolves.toBe(true);
    expect(mocks.load().conversationLabelRefinement).toEqual({
      sessionId: "session-1",
      remainingMessages: 6,
      awaitingFirstMessage: true,
    });
  });

  it.each([
    {
      kind: "approved opening",
      approved: "Help me plan the release",
      prior: undefined,
      awaiting: false,
      retained: true,
    },
    {
      kind: "unapproved creation",
      approved: undefined,
      prior: undefined,
      awaiting: true,
      retained: false,
    },
    {
      kind: "earlier transcript",
      approved: "Help me plan the release",
      prior: "Earlier approved task",
      awaiting: false,
      retained: false,
    },
  ])(
    "retains only the matching committed $kind as opening context",
    async ({ approved, prior, awaiting, retained }) => {
      mocks.readTranscript.mockReturnValue({ firstUserMessage: prior, lastMessagePreview: null });
      mockSessionUpdate(baseEntry);
      await expect(
        maybeGenerateDashboardSessionTitle({
          ...titleParams(),
          currentUserMessage: "Help me plan the release",
          ...(approved ? { approvedOpeningText: approved } : {}),
          ...(awaiting ? { awaitingFirstMessage: true } : {}),
          messageId: "opening",
        }),
      ).resolves.toBe(true);
      const state = mocks.load().conversationLabelRefinement;
      if (retained) {
        expect(state.inputMessages).toEqual([approved]);
      } else {
        expect(state.inputMessages).toBeUndefined();
      }
    },
  );

  it("retries a historical session from the transcript's first user message", async () => {
    const entry = { ...baseEntry, systemSent: true };
    const transcript = createDeferredCore<{
      firstUserMessage: string;
      lastMessagePreview: string;
    }>();
    mocks.readTranscript.mockReturnValue(transcript.promise);
    mockSessionUpdate(entry);

    const naming = maybeGenerateDashboardSessionTitle({
      ...titleParams(entry),
      currentUserMessage: "Latest follow-up",
      userMessage: "Latest follow-up",
    });
    expect(mocks.generate).not.toHaveBeenCalled();
    transcript.resolve({
      firstUserMessage: "Original release plan",
      lastMessagePreview: "Latest follow-up",
    });
    await expect(naming).resolves.toBe(true);

    expect(mocks.generate.mock.calls[0]?.[0]?.userMessage).toBe("Original release plan");
  });

  it("does not persist a deterministic title when utility-only speculation fails", async () => {
    mocks.generate.mockRejectedValueOnce(new Error("route unavailable"));

    await expect(
      prepareDashboardSessionTitle({
        cfg,
        agentId: "main",
        userMessage: "Help me plan the release",
      }),
    ).resolves.toBeNull();
    expect(mocks.generate).toHaveBeenCalledWith(expect.objectContaining({ utilityOnly: true }));
    expect(mocks.patch).not.toHaveBeenCalled();
  });

  it("keeps the fallback title without retrying a blocked request after the reply", async () => {
    mocks.generate.mockRejectedValueOnce(new AgentHarnessModelRequestPolicyError());
    await maybeGenerateDashboardSessionTitle({ ...titleParams(), retryAfter: Promise.resolve() });
    expect(mocks.generate).toHaveBeenCalledOnce();
    expect(mocks.load().titleFallbackReady).toBe(true);
  });

  it.each(["unavailable", "renamed"])(
    "finishes a contended title safely when the session is %s",
    async (outcome) => {
      vi.useFakeTimers();
      const reply = createDeferredCore();
      const label = pendingLabel(true);
      const params = titleParams();
      const onFallback = vi.fn();
      if (outcome === "unavailable") {
        mocks.generate.mockRejectedValue(new Error("endpoint unavailable"));
      }
      const pending = maybeGenerateDashboardSessionTitle({
        ...params,
        retryAfter: reply.promise,
        onFallback,
      });
      await label.started;
      label.reject(new Error("conversation label generation failed (primary fallback)"));
      try {
        await vi.advanceTimersByTimeAsync(0);
        expectCalls(0, mocks.patch, onFallback);
        if (outcome === "renamed") {
          mockSessionUpdate({ ...baseEntry, label: "My custom name" });
        }
      } finally {
        reply.resolve();
        await pending;
      }
      await expect(pending).resolves.toBe(false);
      if (outcome === "unavailable") {
        expect(mocks.load().titleFallbackReady).toBe(true);
        expect(mocks.load().displayName).toBeUndefined();
        expect(onFallback).toHaveBeenCalledOnce();
      } else {
        expect(mocks.load()).toMatchObject({ label: "My custom name" });
        expect(mocks.load().displayName).toBeUndefined();
        expect(onFallback).not.toHaveBeenCalled();
      }
      expect(mocks.generate).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["/status", "/model default", ...Object.values(INTERNAL_WAKE_TRANSCRIPT_PROMPTS)])(
    "does not reassess from attachment text when the approved body is a control: %s",
    async (currentUserMessage) => {
      const entry: InternalSessionEntry = {
        ...baseEntry,
        displayName: "Release planning",
        conversationLabelRefinement: { sessionId: "before-reset", remainingMessages: 0 },
      };
      mockSessionUpdate(entry);
      await expect(
        maybeGenerateDashboardSessionTitle({
          ...titleParams(entry),
          currentUserMessage,
          userMessage: "Unrelated attachment text",
        }),
      ).resolves.toBe(false);
      expectCalls(0, mocks.generate, mocks.patch);
      expect(mocks.load()).toEqual(entry);
    },
  );

  it.each(["/status", "/model default", ...Object.values(INTERNAL_WAKE_TRANSCRIPT_PROMPTS)])(
    "does not use a control-only attachment source with an empty body: %s",
    async (userMessage) => {
      const entry: InternalSessionEntry = {
        ...baseEntry,
        displayName: "Release planning",
        conversationLabelRefinement: { sessionId: "before-reset", remainingMessages: 0 },
      };
      mockSessionUpdate(entry);
      await expect(
        maybeGenerateDashboardSessionTitle({
          ...titleParams(entry),
          currentUserMessage: "",
          userMessage,
        }),
      ).resolves.toBe(false);
      expectCalls(0, mocks.generate, mocks.patch);
      expect(mocks.load()).toEqual(entry);
    },
  );

  it("counts an attachment-only follow-up once for a named session", async () => {
    const entry: InternalSessionEntry = {
      ...baseEntry,
      displayName: "Release planning",
      conversationLabelRefinement: {
        sessionId: baseEntry.sessionId,
        remainingMessages: 2,
        inputMessages: ["Previous task"],
      },
    };
    mockSessionUpdate(entry);
    const params = {
      ...titleParams(entry),
      currentUserMessage: "",
      userMessage: "Approved attachment task",
      messageId: "attachment-turn",
    };
    await expect(maybeGenerateDashboardSessionTitle(params)).resolves.toBe(false);
    expect(mocks.load().conversationLabelRefinement).toMatchObject({
      remainingMessages: 1,
      lastMessageId: "attachment-turn",
      inputMessages: ["Previous task", "Approved attachment task"],
    });
    await expect(maybeGenerateDashboardSessionTitle(params)).resolves.toBe(false);
    expectCalls(1, mocks.patch);
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it.each([undefined, "openai/gpt-5.5"])(
    "allows the regular model for committed reset input with utility route %s",
    async (utility) => {
      mocks.utility.mockReturnValue(utility);
      const entry: InternalSessionEntry = {
        ...baseEntry,
        displayName: "Release planning",
        conversationLabelRefinement: { sessionId: "before-reset", remainingMessages: 0 },
      };
      mockSessionUpdate(entry);
      await expect(
        maybeGenerateDashboardSessionTitle({
          ...titleParams(entry),
          currentUserMessage: "",
          userMessage: "Orchard planting schedule",
        }),
      ).resolves.toBe(true);
      expect(mocks.generate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          userMessage: "Orchard planting schedule",
          regularModelRef: "openai/gpt-5.5",
        }),
      );
      expect(mocks.generate.mock.calls[0]?.[0]?.utilityOnly).not.toBe(true);
    },
  );

  it("keeps the approved body as the reassessment source when it is a task", async () => {
    const entry: InternalSessionEntry = {
      ...baseEntry,
      displayName: "Release planning",
      conversationLabelRefinement: { sessionId: "before-reset", remainingMessages: 0 },
    };
    mockSessionUpdate(entry);
    await expect(
      maybeGenerateDashboardSessionTitle({
        ...titleParams(entry),
        currentUserMessage: "Plan the approved trip",
        userMessage: "Plan the approved trip\nAttachment context",
      }),
    ).resolves.toBe(true);
    expect(mocks.generate).toHaveBeenCalledWith(
      expect.objectContaining({ userMessage: "Plan the approved trip" }),
    );
  });

  it("keeps a manual title exactly when reassessment returns it", async () => {
    const currentName =
      '"My deliberately detailed release name that is longer than sixty characters"';
    const entry: InternalSessionEntry = {
      ...baseEntry,
      label: currentName,
      conversationLabelRefinement: {
        sessionId: "before-reset",
        remainingMessages: 0,
      },
    };
    mockSessionUpdate(entry);
    mocks.generate.mockImplementation(async ({ normalizeLabel, maxLength }) => {
      expect(maxLength).toBeGreaterThanOrEqual(currentName.length);
      return normalizeLabel(currentName);
    });
    await expect(maybeGenerateDashboardSessionTitle(titleParams(entry))).resolves.toBe(false);
    expect(mocks.load()).toMatchObject({
      label: currentName,
      conversationLabelRefinement: { sessionId: "session-1", remainingMessages: 6 },
    });
  });

  it.each(["rename", "reset", "reset-same-id"])(
    "discards reassessment after a concurrent %s",
    async (change) => {
      let current: InternalSessionEntry = {
        ...baseEntry,
        lifecycleRevision: "revision-before",
        displayName: "Release planning",
        conversationLabelRefinement: {
          sessionId: "before-reset",
          remainingMessages: 0,
        },
      };
      const params = titleParams(current);
      mocks.load.mockImplementation(() => current);
      mocks.patch.mockImplementation(async (_scope, update) => {
        const patch = await update(current);
        if (patch) {
          current = { ...current, ...patch };
        }
        return current;
      });
      const naming = pendingLabel();
      const pending = maybeGenerateDashboardSessionTitle(params);
      await naming.started;
      current =
        change === "rename"
          ? { ...current, label: "My chosen name" }
          : change === "reset-same-id"
            ? { ...current, lifecycleRevision: "revision-after" }
            : { ...current, sessionId: "after-another-reset" };
      naming.resolve("Different subject");
      await expect(pending).resolves.toBe(false);
      expect(current.displayName).toBe("Release planning");
      expect(current.conversationLabelRefinement?.sessionId).toBe("before-reset");
      if (change === "reset-same-id") {
        expect(current.sessionId).toBe(baseEntry.sessionId);
        expect(current.lifecycleRevision).toBe("revision-after");
      }
    },
  );

  it("rejects an admitted legacy generation when reset adds a revision before the background read", async () => {
    const params = { ...titleParams(), lifecycleRevision: undefined };
    const afterReset: InternalSessionEntry = {
      ...baseEntry,
      lifecycleRevision: "after-reset",
      displayName: "Email",
      conversationLabelRefinement: { sessionId: baseEntry.sessionId, remainingMessages: 0 },
    };
    mocks.load.mockReturnValue(afterReset);
    mockSessionUpdate(afterReset);
    await expect(maybeGenerateDashboardSessionTitle(params)).resolves.toBe(false);
    expectCalls(0, mocks.generate, mocks.patch);
  });

  it("does not write into a reset session generation", async () => {
    mockSessionUpdate({ ...baseEntry, sessionId: "session-2" });

    await expect(maybeGenerateDashboardSessionTitle(titleParams())).resolves.toBe(false);

    expect(mocks.generate).toHaveBeenCalledOnce();
  });

  it.each(["generated", "fallback", "background owner"])(
    "persists a late title after the worktree caller stops waiting (%s)",
    async (outcome) => {
      vi.useFakeTimers();
      const naming = pendingLabel();
      const params = titleParams();
      const backgroundFirst = outcome === "background owner";
      const original = backgroundFirst ? maybeGenerateDashboardSessionTitle(params) : undefined;
      const { onError, onTitleStateChanged, worktree } = worktreeRequest({
        ...params,
        sessionKey: backgroundFirst ? "dashboard:chat-1" : params.sessionKey,
      });
      const background = original ?? maybeGenerateDashboardSessionTitle(params);

      await naming.started;
      await vi.advanceTimersByTimeAsync(8_000);
      expect(onError).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(22_000);
      await expect(worktree).resolves.toBeUndefined();
      expect(onError).toHaveBeenCalledOnce();
      expect(mocks.patch).not.toHaveBeenCalled();
      if (outcome !== "fallback") {
        naming.resolve("Release Planning");
      } else {
        naming.reject(new Error("model attempts exhausted"));
      }
      await expect(background).resolves.toBe(backgroundFirst);
      await vi.advanceTimersByTimeAsync(0);

      expect(mocks.load().displayName).toBe(
        outcome !== "fallback" ? "Release Planning" : undefined,
      );
      expect(onTitleStateChanged).toHaveBeenCalledTimes(backgroundFirst ? 0 : 2);
      expectCalls(1, mocks.patch);
      expectCalls(outcome !== "fallback" ? 1 : 2, mocks.generate);
    },
  );

  it("does not start another model call from a read overtaken by a successful title write", async () => {
    const naming = pendingLabel();
    const params = titleParams();
    const first = maybeGenerateSessionTitle(params);
    await naming.started;

    const delayedRead = createDeferredCore<SessionEntry>();
    mocks.load.mockReturnValueOnce(delayedRead.promise);
    const duplicate = maybeGenerateSessionTitle(params);
    try {
      naming.resolve("Release Planning");
      await expect(first).resolves.toBe(true);
    } finally {
      delayedRead.resolve(baseEntry);
      await duplicate;
    }

    expectCalls(1, mocks.generate, mocks.patch);
  });

  it("retries a joined title write failure only once", async () => {
    const naming = pendingLabel(true);
    const params = titleParams();
    mocks.patch.mockRejectedValueOnce(new Error("temporary write failure"));
    const { onTitleStateChanged, worktree } = worktreeRequest(params);
    const background = maybeGenerateDashboardSessionTitle(params);
    const expected = expect(background).resolves.toBe(true);
    naming.resolve("Release Planning");
    await Promise.all([worktree, expected]);

    expectCalls(2, mocks.generate, mocks.patch, onTitleStateChanged);
    expect(mocks.load().displayName).toBe("Release Planning");
  });

  it("revalidates worktree authority inside the final title commit", async () => {
    const writePrepared = createDeferredCore();
    const releaseWrite = createDeferredCore();
    let active = true;
    const commitGuard = () => {
      if (!active) {
        throw new Error("run closed");
      }
    };
    mocks.patch.mockImplementation(async (_scope, update, options) => {
      const patch = await update({ ...baseEntry });
      writePrepared.resolve();
      await releaseWrite.promise;
      options.workerGuard?.source?.();
      mocks.load.mockReturnValue({ ...baseEntry, ...patch });
      return mocks.load();
    });
    const onTitleStateChanged = vi.fn();
    const worktree = generateWorktreeSessionTitle({
      ...titleParams(),
      commitGuard,
      onError: vi.fn(),
      onTitleStateChanged,
    });
    const rejected = expect(worktree).rejects.toThrow("run closed");
    await writePrepared.promise;
    active = false;
    releaseWrite.resolve();
    await rejected;
    expect(mocks.load()).not.toHaveProperty("displayName");
    expect(onTitleStateChanged).toHaveBeenCalledTimes(2);
  });
});

describe("buildDashboardSessionTitleSource", () => {
  it("combines an ordinary command with large pasted text within the title-source cap", async () => {
    const pastedText = `Release details ${"x".repeat(2_000)}`;
    const source = buildDashboardSessionTitleSource({
      message: "Review this rollout [[reply_to_current]]",
      attachments: [textAttachment("Deployment context"), textAttachment(pastedText)],
    });
    expect(source).toBe(
      `Review this rollout [[reply_to_current]]\nDeployment context\n${pastedText}`.slice(0, 1_000),
    );
  });

  it.each([
    ["malformed base64", { mimeType: "text/plain", content: "%%%" }],
    [
      "invalid UTF-8",
      { mimeType: "text/plain", content: Buffer.from([0xc3, 0x28]).toString("base64") },
    ],
    ["non-text", { mimeType: "image/png", content: Buffer.from("not text").toString("base64") }],
  ] satisfies Array<[string, ChatAttachment]>)(
    "ignores %s attachments",
    async (_name, attachment) =>
      expect(buildDashboardSessionTitleSource({ message: "", attachments: [attachment] })).toBe(""),
  );
});

function textAttachment(text: string): ChatAttachment {
  return {
    type: "file",
    mimeType: "text/plain",
    content: Buffer.from(text).toString("base64"),
  };
}

describe("deriveGoalSessionTitle", () => {
  it.each([
    ["/new", undefined],
    [
      "Hey. Investigate why heartbeat failed overnight.",
      "Investigate why heartbeat failed overnight.",
    ],
  ])("derives a task title from %s", (input, expected) => {
    expect(deriveGoalSessionTitle(input)).toBe(expected);
  });
});

describe("worktree title source lifecycle", () => {
  const sourceEntry: SessionEntry = { sessionId: "source-title-session", updatedAt: 1 };
  let current: SessionEntry;

  function sourceTitleParams(name: string) {
    return {
      ...titleDefaults,
      entry: sourceEntry,
      sessionId: sourceEntry.sessionId,
      sessionKey: `agent:main:dashboard:source-${name}`,
      storePath: "/synthetic/title-sessions.sqlite",
    };
  }

  function sourceStages(
    context: AsyncLocalStorage<string>,
    unwindFailure?: { after: Promise<void>; error: Error },
  ) {
    const entered: string[] = [];
    const closed: string[] = [];
    const asserted: string[] = [];
    const active = new Set<string>();
    const withSource: WorktreeSourceStage = async (run) => {
      const stage = `source:${entered.length + 1}`;
      entered.push(stage);
      active.add(stage);
      return await context.run(stage, async () => {
        try {
          const result = await run({
            assertCurrent: () => {
              if (!active.has(stage) || context.getStore() !== stage) {
                throw new Error("source stage is no longer current");
              }
              asserted.push(stage);
            },
          });
          if (unwindFailure) {
            await unwindFailure.after;
            throw unwindFailure.error;
          }
          return result;
        } finally {
          active.delete(stage);
          closed.push(stage);
        }
      });
    };
    return { withSource, entered, closed, asserted, active };
  }

  const awaitGeneration = (started: Promise<void>, request: Promise<unknown>) =>
    awaitGateBeforeSettlement(started, request, "title completed before generation started");

  beforeEach(() => {
    current = { ...sourceEntry };
    mocks.generate.mockReset();
    mocks.utility.mockReset().mockReturnValue(undefined);
    mocks.readTranscript.mockReset().mockReturnValue({
      firstUserMessage: null,
      lastMessagePreview: null,
    });
    mocks.load.mockReset().mockImplementation(() => ({ ...current }));
    mocks.patch.mockReset().mockImplementation(async (_scope, update, options) => {
      const patch = await update({ ...current });
      options.workerGuard?.source?.();
      if (patch) {
        current = { ...current, ...patch };
      }
      return { ...current };
    });
  });

  it.each([false, true])(
    "uses fresh source authority for persistence (late completion: %s)",
    async (late) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const context = new AsyncLocalStorage<string>();
      const owner = new AsyncWorkScope();
      const source = sourceStages(context);
      const started = createDeferredCore();
      const continueGeneration = createDeferredCore();
      const persisted = createDeferredCore();
      const generationContexts: Array<string | undefined> = [];
      let continuationAborted: boolean | undefined;
      let writeContext: string | undefined;
      let acceptanceContext: string | undefined;
      let writeAssertions: string[] = [];
      mocks.generate.mockImplementation(async ({ abortSignal }: { abortSignal?: AbortSignal }) => {
        generationContexts.push(context.getStore());
        started.resolve();
        await continueGeneration.promise;
        generationContexts.push(context.getStore());
        continuationAborted = abortSignal?.aborted;
        return "Scoped release planning";
      });
      mocks.load.mockImplementation(() => {
        if (current.displayName) {
          acceptanceContext = context.getStore();
        }
        return { ...current };
      });
      mocks.patch.mockImplementation(async (_scope, update, options) => {
        const patch = await update({ ...current });
        await Promise.resolve();
        writeContext = context.getStore();
        const before = source.asserted.length;
        options.workerGuard?.source?.();
        writeAssertions = source.asserted.slice(before);
        current = { ...current, ...patch };
        return { ...current };
      });
      const onError = vi.fn();
      const onTitleStateChanged = vi.fn(() => {
        if (current.displayName) {
          persisted.resolve();
        }
      });
      const request = context.run("caller", () =>
        owner.run(() =>
          generateWorktreeSessionTitle({
            ...sourceTitleParams("success"),
            withSource: source.withSource,
            onError,
            onTitleStateChanged,
          }),
        ),
      );
      const settled = request.catch(() => {});
      try {
        await awaitGeneration(started.promise, request);
        await nextTurn();
        expect(source.entered.length).toBeGreaterThan(0);
        expect(source.closed).toEqual(source.entered);
        expect(source.active.size).toBe(0);
        expect(mocks.patch).not.toHaveBeenCalled();
        if (late) {
          await vi.advanceTimersByTimeAsync(30_000);
          await expect(request).resolves.toBeUndefined();
          expect(onError).toHaveBeenCalledOnce();
        }
        continueGeneration.resolve();
        await persisted.promise;
        if (!late) {
          await expect(request).resolves.toBe("Scoped release planning");
          expect(source.entered).toContain(acceptanceContext);
          expect(acceptanceContext).not.toBe(writeContext);
          expect(acceptanceContext).not.toBe(source.entered[0]);
          expect(onError).not.toHaveBeenCalled();
        }
        expect(generationContexts).toEqual(["caller", "caller"]);
        expect(continuationAborted).toBe(false);
        expect(source.entered).toContain(writeContext);
        expect(writeContext).not.toBe(source.entered[0]);
        expect(writeAssertions).toEqual([writeContext]);
        expect(source.closed).toEqual(source.entered);
        expect(onTitleStateChanged).toHaveBeenCalledTimes(2);
        expect(current.displayName).toBe("Scoped release planning");
      } finally {
        continueGeneration.resolve();
        await settled;
        await owner.drain();
        context.disable();
        vi.useRealTimers();
      }
    },
  );

  it("keeps duplicate cancellation separate from the original title owner", async () => {
    const context = new AsyncLocalStorage<string>();
    const owner = new AsyncWorkScope();
    const duplicateOwner = new AsyncWorkScope();
    const source = sourceStages(context);
    const started = createDeferredCore();
    const generation = createDeferredCore<string>();
    let signal: AbortSignal | undefined;
    let cancellationContext: string | undefined;
    let duplicateSources = 0;
    const duplicateSource: WorktreeSourceStage = async () => {
      duplicateSources += 1;
      throw new Error("duplicate must not acquire title generation custody");
    };
    mocks.generate.mockImplementation(async ({ abortSignal }: { abortSignal?: AbortSignal }) => {
      signal = abortSignal;
      if (abortSignal) {
        abortSignal.addEventListener(
          "abort",
          () => {
            cancellationContext = context.getStore();
            generation.reject(abortSignal.reason);
          },
          { once: true },
        );
      }
      started.resolve();
      return await generation.promise;
    });
    const params = sourceTitleParams("duplicate");
    const first = context.run("owner", () =>
      owner.run(() => maybeGenerateSessionTitle({ ...params, withSource: source.withSource })),
    );
    const settled = first.catch(() => {});
    try {
      await awaitGeneration(started.promise, first);
      const duplicate = context.run("duplicate", () =>
        duplicateOwner.run(() =>
          maybeGenerateSessionTitle({ ...params, withSource: duplicateSource }),
        ),
      );
      context.run("duplicate", () => duplicateOwner.beginClose(new Error("duplicate closed")));
      await duplicateOwner.drain();
      expect(signal?.aborted).toBe(false);
      expect(duplicateSources).toBe(0);

      const originalClosed = new Error("original title owner closed");
      const duplicateRejected = expect(duplicate).rejects.toBe(originalClosed);
      context.run("unrelated", () => owner.beginClose(originalClosed));
      await expect(first).rejects.toBe(originalClosed);
      await duplicateRejected;
      expect(signal?.reason).toBe(originalClosed);
      expect(cancellationContext).toBe("owner");
      expect(mocks.generate).toHaveBeenCalledOnce();
      expect(mocks.patch).not.toHaveBeenCalled();
      expect(source.closed).toEqual(source.entered);
    } finally {
      generation.resolve("Fixture cleanup");
      await settled;
      await Promise.all([owner.drain(), duplicateOwner.drain()]);
      context.disable();
    }
  });

  it.each(["source unwind", "parent close"] as const)(
    "joins owned resource cleanup before rejecting %s",
    async (cause) => {
      const context = new AsyncLocalStorage<string>();
      const owner = new AsyncWorkScope();
      const failure = new Error(
        cause === "source unwind" ? "source scope unwind failed" : "title owner closed",
      );
      const started = createDeferredCore();
      const generation = createDeferredCore<string>();
      const source = sourceStages(
        context,
        cause === "source unwind" ? { after: started.promise, error: failure } : undefined,
      );
      const cleanupStarted = createDeferredCore();
      const finishCleanup = createDeferredCore();
      const events: string[] = [];
      let signal: AbortSignal | undefined;
      let cancellationContext: string | undefined;
      let cleanupContext: string | undefined;
      let requestSettled = false;
      mocks.generate.mockImplementation(({ abortSignal }: { abortSignal?: AbortSignal }) => {
        signal = abortSignal;
        abortSignal?.addEventListener(
          "abort",
          () => {
            cancellationContext = context.getStore();
            events.push("cancelled");
            if (cause === "parent close") {
              generation.reject(abortSignal.reason);
            }
          },
          { once: true },
        );
        return runWithAsyncWorkResources(async (onAcquired) => {
          onAcquired({
            release: async () => {
              cleanupContext = context.getStore();
              events.push("cleanup-started");
              cleanupStarted.resolve();
              await finishCleanup.promise;
              events.push("cleanup-finished");
            },
          });
          started.resolve();
          if (cause === "parent close") {
            return await generation.promise;
          }
          events.push("logical-result");
          return "Unpublished title";
        });
      });
      const request = context.run("caller", () =>
        owner.run(() =>
          maybeGenerateSessionTitle({ ...sourceTitleParams(cause), withSource: source.withSource }),
        ),
      );
      const outcome = request.then(
        (value) => {
          requestSettled = true;
          events.push("resolved");
          return { value };
        },
        (error: unknown) => {
          requestSettled = true;
          events.push("rejected");
          return { error };
        },
      );
      try {
        if (cause === "parent close") {
          await started.promise;
          await nextTurn();
          expect(source.closed).toEqual(source.entered);
          context.run("unrelated", () => owner.beginClose(failure));
        }
        await awaitGateBeforeSettlement(
          cleanupStarted.promise,
          outcome,
          "title settled before cleanup started",
        );
        await nextTurn();
        if (cause === "source unwind") {
          expect(source.closed).toEqual(["source:1"]);
          expect(events).toContain("logical-result");
        }
        expect(signal?.aborted).toBe(true);
        expect(signal?.reason).toBe(failure);
        expect(cancellationContext).toBe("caller");
        expect(cleanupContext).toBe("caller");
        expect(requestSettled).toBe(false);
        expect(mocks.patch).not.toHaveBeenCalled();
        finishCleanup.resolve();
        await expect(outcome).resolves.toEqual({ error: failure });
        expect(events).toContain("cleanup-finished");
        expect(events.indexOf("cleanup-finished")).toBeLessThan(events.indexOf("rejected"));
        expect(current).toEqual(sourceEntry);
      } finally {
        context.run("caller", () => owner.beginClose(new Error("Fixture cleanup")));
        started.resolve();
        generation.resolve("Fixture cleanup");
        finishCleanup.resolve();
        try {
          await outcome;
          await owner.drain();
        } finally {
          context.disable();
        }
      }
    },
  );
});
