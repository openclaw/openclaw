import { AsyncLocalStorage } from "node:async_hooks";
import { join as joinPath } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../test/helpers/promise.js";
import { INTERNAL_WAKE_TRANSCRIPT_PROMPTS } from "../auto-reply/heartbeat.js";
import * as labelGenerator from "../auto-reply/reply/conversation-label-generator.js";
import * as skillCommands from "../skills/discovery/chat-commands.js";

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
// mock-isolation: Title orchestration writes synthetic entry state instead of acquiring a persistence owner.
vi.mock("../config/sessions/session-accessor.js", () => ({
  patchSessionEntryCore: mocks.patch,
}));
// mock-isolation: Title orchestration reads synthetic session entries without starting storage workers.
vi.mock("../config/sessions/session-entry-read-runtime.js", () => ({
  readSessionEntryReadOnlyInWorker: async (scope: unknown) => mocks.load(scope),
}));
// mock-isolation: Title orchestration tests supply transcript reads without starting workers.
vi.mock("./session-transcript-title-reader.js", () => ({
  readSessionTitleFieldsFromTranscriptAsync: mocks.readTranscript,
}));

import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { AgentHarnessModelRequestPolicyError } from "../agents/harness/errors.js";
import { clearAgentHarnesses, registerAgentHarness } from "../agents/harness/registry.js";
import { isCrustaceanSlug } from "../agents/session-slug.js";
import type { WorktreeSourceStage } from "../agents/worktrees/types.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getActiveDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import { registerDiagnosticTracePropagationBridge } from "../infra/diagnostic-trace-propagation.js";
import { runWithAsyncWorkResources } from "../shared/async-work-resources.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import type { ChatAttachment } from "./chat-attachments.js";
import {
  buildDashboardSessionTitleSource,
  generateAutomationName,
  generateWorktreeSessionTitle,
  maybeGenerateDashboardSessionTitle,
  maybeGenerateSessionTitle,
  prepareDashboardSessionTitle,
} from "./dashboard-session-title.js";
import { deriveGoalSessionTitle } from "./derive-goal-session-title.js";
import { sessionLog } from "./session-log.js";
import { sessionTitleRequests } from "./session-title-state.js";

const realPrepareSkillCommands = skillCommands.prepareSkillCommandsForWorkspace;

beforeAll(() => {
  const generate = vi
    .spyOn(labelGenerator, "generateConversationLabelWithFallback")
    .mockImplementation(mocks.generate);
  const prepare = vi
    .spyOn(skillCommands, "prepareSkillCommandsForWorkspace")
    .mockImplementation(mocks.prepareSkills);
  return () => {
    prepare.mockRestore();
    generate.mockRestore();
  };
});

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

function mockSessionUpdate(
  read: SessionEntry | (() => Promise<SessionEntry>),
  beforeCommit?: () => Promise<void>,
): void {
  mocks.patch.mockImplementation(async (_scope, update, options) => {
    const current = typeof read === "function" ? await read() : read;
    const patch = await update({ ...current });
    await beforeCommit?.();
    options.assertCommitAllowed?.();
    options.workerGuard?.source?.();
    if (patch) {
      options.workerGuard?.assertMutationAllowed?.();
    }
    const result = patch ? { ...current, ...patch } : current;
    mocks.load.mockReturnValue(result);
    return result;
  });
}

function pendingLabel(once = false) {
  const started = createDeferredCore();
  const label = createDeferredCore<string>();
  let parent: string | undefined;
  const generate = () => {
    parent = getActiveDiagnosticTraceContext()?.spanId;
    started.resolve();
    return label.promise;
  };
  if (once) {
    mocks.generate.mockImplementationOnce(generate);
  } else {
    mocks.generate.mockImplementation(generate);
  }
  return {
    ...label,
    started: started.promise,
    get parent() {
      return parent;
    },
  };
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
    mocks.readTranscript.mockReset().mockResolvedValue({
      firstUserMessage: null,
      lastMessagePreview: null,
    });
    mocks.prepareSkills.mockReset().mockResolvedValue([]);
    mockSessionUpdate(baseEntry);
  });

  afterEach(() => vi.useRealTimers());

  it("keeps the authorized worktree prompt for on-time deferred native naming", async () => {
    const entry = {
      ...baseEntry,
      pendingWorktree: { titleSource: "Prepare the project workspace" },
    };
    const params = titleParams(entry);
    mockSessionUpdate(entry);
    await expect(
      maybeGenerateSessionTitle({
        ...params,
        sessionKey: "agent:main:node-recording",
        userMessage: "Review this",
        currentUserMessage: "Review this",
        openingReply: Promise.resolve("The release needs a checklist"),
      }),
    ).resolves.toBe(true);
    expect(mocks.generate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        userMessage:
          "User: Prepare the project workspace\nAssistant: The release needs a checklist",
      }),
    );
  });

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
        {
          ...baseEntry,
          providerOverride: "acp-fixture",
          modelOverride: "agent-model",
          agentRuntimeOverride: "acp-fixture",
          agentRuntimeOverrideSource: "user",
          modelSelectionLocked: true,
        },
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

  it("skips a persisted display name even when supplied an older entry", async () => {
    const params = titleParams({ ...baseEntry, displayName: "My release" });
    await expect(maybeGenerateDashboardSessionTitle({ ...params, entry: baseEntry })).resolves.toBe(
      false,
    );
    expectCalls(0, mocks.generate, mocks.patch);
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
    expect(await update?.({ ...entry })).toEqual({ displayName: "Release Planning" });
  });

  it("titles a historical session from its first user message with the remaining budget", async () => {
    vi.useFakeTimers();
    const entry = { ...baseEntry, systemSent: true };
    const transcript = createDeferredCore<{
      firstUserMessage: string;
      lastMessagePreview: string;
    }>();
    mocks.readTranscript.mockReturnValue(transcript.promise);
    mockSessionUpdate(entry);

    const naming = maybeGenerateDashboardSessionTitle({
      ...titleParams(entry),
      cfg: { ...cfg, timeouts: { "session-title": 1_000 } },
      currentUserMessage: "Latest follow-up",
      userMessage: "Latest follow-up",
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.generate).not.toHaveBeenCalled();
    transcript.resolve({
      firstUserMessage: "Original release plan",
      lastMessagePreview: "Latest follow-up",
    });
    await expect(naming).resolves.toBe(true);

    expect(mocks.generate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userMessage: "Original release plan", timeoutMs: 700 }),
    );
  });

  it("uses the remaining automation budget rather than restarting the session title deadline", async () => {
    vi.useFakeTimers();
    const deadline = performance.now() + 45_000;
    vi.advanceTimersByTime(2_000);
    await generateAutomationName({
      cfg: { ...cfg, timeouts: { "session-title": 1_000, "gateway.cron-add-naming": 45_000 } },
      agentId: "main",
      message: "Plan the release",
      deadline,
      operatorAuthority: createTestOperatorAuthority({
        profileId: "example",
        scopes: ["operator.cron"],
      }),
    });
    expect(mocks.generate).toHaveBeenCalledWith(
      expect.objectContaining({ deadline, timeoutMs: 43_000 }),
    );
  });

  it.each([
    [1_000, undefined, 300, 999, 1],
    [1_000, undefined, 300, 1_000, 0],
    [1_000, undefined, 300, 2_000, 0],
    [1_000, undefined, 1_000, 1_000, 0],
    [1_000, 600, 300, 599, 1],
    [1_000, 600, 300, 600, 0],
    [undefined, undefined, 300, 20_000, 15_000],
  ] as const)(
    "shares the title budget (%s, explicit %s) across transcript at %i and opening reply at %i",
    async (budget, explicit, transcriptAt, replyAt, modelBudget) => {
      vi.useFakeTimers();
      const transcript = createDeferredCore<{ firstUserMessage: string }>();
      const reply = createDeferredCore<string>();
      mocks.readTranscript.mockReturnValueOnce(transcript.promise);
      const params = titleParams();
      const link = "https://example.test/release";
      const settled = vi.fn();
      const owner = maybeGenerateDashboardSessionTitle({
        ...params,
        cfg: budget === undefined ? cfg : { ...cfg, timeouts: { "session-title": budget } },
        deadline: explicit,
        userMessage: link,
        openingReply: reply.promise,
      }).then(settled);
      try {
        await vi.advanceTimersByTimeAsync(transcriptAt);
        transcript.resolve({ firstUserMessage: link });
        await vi.advanceTimersByTimeAsync(replyAt - transcriptAt);
        expect(mocks.load()).toEqual({ ...baseEntry, titleFallbackReady: true });
        expect(mocks.generate).not.toHaveBeenCalled();
        if (modelBudget === 0) {
          expect(settled).toHaveBeenCalledExactlyOnceWith(false);
          expect(sessionTitleRequests.get(params)).toBeUndefined();
        } else {
          expect(settled).not.toHaveBeenCalled();
        }
        reply.resolve("Start with the release checklist");
        await owner;
        if (modelBudget === 0) {
          expect(mocks.generate).not.toHaveBeenCalled();
          expect(mocks.patch).toHaveBeenCalledOnce();
          expect(mocks.load()).toEqual({ ...baseEntry, titleFallbackReady: true });
        } else {
          expect(settled).toHaveBeenCalledExactlyOnceWith(true);
          expect(mocks.generate).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              userMessage: `User: ${link}\nAssistant: Start with the release checklist`,
              timeoutMs: modelBudget,
              deadline: explicit ?? budget,
            }),
          );
          expect(mocks.load().displayName).toBe("Release Planning");
        }
      } finally {
        transcript.resolve({ firstUserMessage: link });
        reply.resolve("Late reply");
        await owner;
      }
    },
  );

  it.each([
    ["skill commands", "dashboard:chat-1", "Help me plan the release", "excerpt", undefined],
    ["transcript", "dashboard:chat-1", "Help me plan the release", "excerpt", undefined],
    ["skill commands", "discussion:chat-1", "Help me plan the release", "none", undefined],
    ["transcript", "ios-chat-1", "Help me plan the release", "slug", undefined],
    ["skill commands", "node-device", "Review this", "slug", undefined],
    ["initial read", "ios-chat-1", "Review this", "slug", undefined],
    ["skill commands", "ios-chat-1", "/topic Review this", "none", undefined],
    ["transcript", "ios-chat-1", "/topic Review this", "slug", undefined],
    ["transcript", "node-device", "/skill missing Review this", "none", undefined],
    ["initial read", "node-device", INTERNAL_WAKE_TRANSCRIPT_PROMPTS.cron, "none", undefined],
    ["skill commands", "ios-chat-1", "/status", "slug", "Accepted worktree intent"],
    ["initial read", "ios-chat-1", "/status", "none", "/unsupported"],
    ["opening reply", "node-device", "", "none", "Unrelated worktree intent"],
  ] as const)(
    "expires %s preparation for %s with %j: %s (worktree: %s)",
    async (stage, target, userMessage, fallback, titleSource) => {
      vi.useFakeTimers();
      const entry = {
        ...baseEntry,
        ...(stage === "initial read" ? { lifecycleRevision: "admitted" } : {}),
        ...(titleSource ? { pendingWorktree: { titleSource } } : {}),
      };
      const commands = [{ name: "topic", skillName: "topic", description: "Discuss a topic" }];
      const late = createDeferredCore<
        typeof commands | SessionEntry | { firstUserMessage: string }
      >();
      const reply = createDeferredCore<string>();
      const notify = vi.fn();
      const params = {
        ...titleParams(entry),
        ...(stage === "initial read" ? { entry: undefined, expectedOccurrence: entry } : {}),
        onTitleStateChanged: notify,
        sessionKey: `agent:main:${target}`,
        cfg: { ...cfg, timeouts: { "session-title": 1_000 } },
        userMessage,
        openingReply: userMessage ? undefined : reply.promise,
      };
      mocks.prepareSkills.mockResolvedValue(commands);
      mockSessionUpdate(entry);
      const preparation = {
        "opening reply": undefined,
        "initial read": mocks.load,
        "skill commands": mocks.prepareSkills,
        transcript: mocks.readTranscript,
      }[stage];
      preparation?.mockReturnValueOnce(late.promise);
      const naming = maybeGenerateSessionTitle(params);
      const writesNow = fallback === "slug" && stage !== "initial read";
      let name: string | undefined;
      try {
        await vi.advanceTimersByTimeAsync(1_000);
        if (preparation) {
          expect(preparation).toHaveBeenCalledOnce();
        }
        await expect(Promise.race([naming, Promise.resolve("still pending")])).resolves.toBe(
          writesNow,
        );
        expect(sessionTitleRequests.get(params)).toBeUndefined();
        expect(mocks.patch).toHaveBeenCalledTimes(writesNow || fallback === "excerpt" ? 1 : 0);
        const current = mocks.load();
        name = current.displayName;
        expect(isCrustaceanSlug(name ?? "")).toBe(writesNow);
        expect(current).toEqual({
          ...entry,
          ...(writesNow ? { displayName: name } : {}),
          ...(fallback === "excerpt" ? { titleFallbackReady: true } : {}),
        });
      } finally {
        late.resolve(
          stage === "initial read"
            ? entry
            : stage === "skill commands"
              ? commands
              : { firstUserMessage: "Discarded transcript" },
        );
        reply.resolve("Discarded reply");
        await naming;
        await vi.advanceTimersByTimeAsync(0);
      }
      expectCalls(2, mocks.load);
      expect(mocks.prepareSkills).toHaveBeenCalledTimes(
        stage === "skill commands" || stage === "transcript" ? 1 : 0,
      );
      expect(mocks.readTranscript).toHaveBeenCalledTimes(stage === "transcript" ? 1 : 0);
      expect(mocks.generate).not.toHaveBeenCalled();
      expect(mocks.patch).toHaveBeenCalledTimes(fallback === "none" ? 0 : 1);
      if (stage === "initial read") {
        expect(notify).toHaveBeenCalledTimes(fallback === "slug" ? 1 : 0);
      }
      const stored = mocks.load();
      if (fallback === "slug") {
        expect(isCrustaceanSlug(stored.displayName)).toBe(true);
        if (writesNow) {
          expect(stored.displayName).toBe(name);
        }
        expect(stored).toEqual({ ...entry, displayName: stored.displayName });
        await expect(maybeGenerateSessionTitle(params)).resolves.toBe(false);
        expect(mocks.generate).not.toHaveBeenCalled();
      } else {
        expect(stored.displayName).toBeUndefined();
        expect(stored).toEqual(
          fallback === "excerpt" ? { ...entry, titleFallbackReady: true } : entry,
        );
        const retry = {
          ...params,
          userMessage:
            userMessage === "/topic Review this" ? userMessage : "Help me plan the release",
          openingReply: undefined,
        };
        await expect(maybeGenerateSessionTitle(retry)).resolves.toBe(true);
        expect(mocks.generate).toHaveBeenCalledOnce();
        expect(mocks.load().displayName).toBe("Release Planning");
      }
    },
  );

  it.each([
    ["untitled", "dashboard:chat-1", true],
    ["deferred", "dashboard:chat-1", true],
    ["new owner", "dashboard:chat-1", true],
    ["missing", "dashboard:chat-1", false],
    ["replacement", "dashboard:chat-1", false],
    ["reset", "dashboard:chat-1", false],
    ["named", "dashboard:chat-1", false],
    ["already published", "dashboard:chat-1", false],
    ["read rejected", "dashboard:chat-1", false],
    ["owner closed", "dashboard:chat-1", false],
    ["custody lost", "dashboard:chat-1", false],
    ["source unavailable", "dashboard:chat-1", false],
    ["untitled", "ios-chat-1", false],
    ["id-only reset", "ios-chat-1", false],
    ["reset", "ios-chat-1", false],
    ["untitled", "discussion:chat-1", false],
  ] as const)(
    "reconciles an expired first session read (%s, %s)",
    async (scenario, target, publishes) => {
      vi.useFakeTimers();
      const params = {
        ...titleParams(),
        sessionKey: `agent:main:${target}`,
        cfg: { ...cfg, timeouts: { "session-title": 1_000 } },
      };
      const initial = createDeferredCore<SessionEntry | undefined>();
      const commit = createDeferredCore();
      const next = createDeferredCore<boolean>();
      const reply = createDeferredCore<string>();
      const owner = new AsyncWorkScope();
      const warn = vi.spyOn(sessionLog, "warn").mockImplementation(() => {});
      const notify = vi.fn();
      const row =
        scenario === "missing"
          ? undefined
          : {
              ...baseEntry,
              ...(scenario === "named" ? { label: "Saved name" } : {}),
              ...(scenario === "replacement" ? { sessionId: "replaced" } : {}),
              ...(["reset", "id-only reset"].includes(scenario)
                ? { lifecycleRevision: "reset" }
                : {}),
              ...(scenario === "already published" ? { titleFallbackReady: true as const } : {}),
            };
      mocks.load.mockReturnValueOnce(initial.promise).mockReturnValue(row);
      mockSessionUpdate(baseEntry, () => commit.promise);
      let custody = true;
      let sourceCalls = 0;
      const withSource: WorktreeSourceStage = async (run) => {
        sourceCalls++;
        if (scenario === "source unavailable") {
          throw new Error("source unavailable");
        }
        return run({ assertCurrent: () => {} });
      };
      const name = target.startsWith("dashboard:")
        ? maybeGenerateDashboardSessionTitle
        : maybeGenerateSessionTitle;
      const release = sessionTitleRequests.holdCreation(params);
      const naming = owner.run(() =>
        name({
          ...params,
          entry: scenario === "reset" ? params.entry : undefined,
          openingReply: scenario === "deferred" ? reply.promise : undefined,
          commitGuard: () => {
            if (!custody) {
              throw new Error("custody lost");
            }
          },
          withSource: ["new owner", "owner closed", "custody lost", "source unavailable"].includes(
            scenario,
          )
            ? withSource
            : undefined,
          onTitleStateChanged: notify,
        }),
      );
      const settled = vi.fn();
      void naming.then(settled, settled);
      let replacement: Promise<boolean> | undefined;
      try {
        await vi.advanceTimersByTimeAsync(999);
        expect(sessionTitleRequests.isPending(params)).toBe(true);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toHaveBeenCalledExactlyOnceWith(false);
        expect(sessionTitleRequests.get(params)).toBeUndefined();
        expect(sessionTitleRequests.isPending(params)).toBe(false);
        expect(notify).toHaveBeenCalledOnce();
        expect(mocks.patch).not.toHaveBeenCalled();
        if (scenario === "new owner") {
          replacement = sessionTitleRequests.run(params, (markStarted) => {
            markStarted();
            return next.promise;
          });
        }
        if (scenario === "owner closed") {
          owner.beginClose(new Error("owner closed"));
        }
        custody = scenario !== "custody lost";
        await vi.advanceTimersByTimeAsync(250);
        if (scenario === "read rejected") {
          initial.reject(new Error("read rejected"));
        } else {
          initial.resolve(row);
        }
        await vi.advanceTimersByTimeAsync(0);
        expectCalls(1, mocks.load);
        expectCalls(0, mocks.prepareSkills, mocks.readTranscript, mocks.generate);
        expect(mocks.load()).toEqual(row);
        const writePending = owner.hasPendingWork;
        commit.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.load()).toEqual(publishes ? { ...baseEntry, titleFallbackReady: true } : row);
        expect(writePending).toBe(publishes);
        expect(mocks.patch).toHaveBeenCalledTimes(publishes ? 1 : 0);
        expect(sourceCalls).toBe(
          scenario === "new owner" || scenario === "source unavailable" ? 1 : 0,
        );
        expect(notify).toHaveBeenCalledTimes(publishes ? 2 : 1);
        expect(sessionTitleRequests.get(params)).toBe(replacement);
        expect(sessionTitleRequests.isPending(params)).toBe(Boolean(replacement));
        if (
          ["read rejected", "owner closed", "custody lost", "source unavailable"].includes(scenario)
        ) {
          expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(scenario));
        } else {
          expect(warn).not.toHaveBeenCalled();
        }
      } finally {
        release();
        initial.resolve(row);
        commit.resolve();
        reply.resolve("Late reply");
        next.resolve(false);
        await Promise.allSettled([naming, replacement]);
        await owner.drain();
        warn.mockRestore();
      }
    },
  );

  it.each([
    ["first read", "same target", false],
    ["writer admission", "equivalent store", false],
    ["first read", "other session", true],
    ["first read", "other store", true],
  ] as const)(
    "reconciles a late native %s with a new title request for %s",
    async (stage, target, keepsSlug) => {
      const { withOpenClawTestState } = await import("../test-utils/openclaw-test-state.js");
      const { loadSessionEntry, patchSessionEntryCore, replaceSessionEntry } =
        await import("../config/sessions/session-accessor.entry.js");
      await withOpenClawTestState({ label: "native-title-owner" }, async (state) => {
        const entry = { ...baseEntry, lifecycleRevision: "opening" };
        const original = {
          agentId: "main",
          sessionKey: "agent:main:ios-release",
          sessionId: entry.sessionId,
          storePath: joinPath(state.sessionsDir(), "sessions.json"),
        };
        const replacement = {
          ...original,
          sessionKey: target === "other session" ? "agent:main:node-other" : original.sessionKey,
          storePath:
            target === "other store"
              ? state.statePath("other.sqlite")
              : target === "equivalent store"
                ? joinPath(state.agentDir(), "openclaw-agent.sqlite")
                : original.storePath,
        };
        await replaceSessionEntry(original, entry);
        if (keepsSlug) {
          await replaceSessionEntry(replacement, entry);
        }
        const read = createDeferredCore();
        const held = createDeferredCore();
        const release = createDeferredCore();
        const nextRead = createDeferredCore();
        mocks.patch.mockImplementation(patchSessionEntryCore);
        if (stage === "writer admission") {
          const holdPreparedPatch: typeof patchSessionEntryCore = (scope, update, options) =>
            patchSessionEntryCore(
              scope,
              async (...args) => {
                const patch = await update(...args);
                held.resolve();
                await release.promise;
                return patch;
              },
              options,
            );
          mocks.patch.mockImplementationOnce(holdPreparedPatch);
        }
        mocks.load.mockImplementation(loadSessionEntry).mockImplementationOnce(async (scope) => {
          const row = loadSessionEntry(scope);
          await read.promise;
          return row;
        });
        const label = pendingLabel();
        const userMessage = "Help plan the next release";
        const owner = new AsyncWorkScope();
        const waitForFallback = () =>
          AsyncWorkScope.runWhenAllIdle(
            () => [owner],
            () => {},
          );
        const notify = vi.fn();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
        const expired = owner.run(() =>
          maybeGenerateDashboardSessionTitle({
            ...original,
            cfg: { ...cfg, timeouts: { "session-title": 1_000 } },
            expectedOccurrence: entry,
            userMessage,
            onTitleStateChanged: notify,
          }),
        );
        let next: Promise<boolean> | undefined;
        try {
          await vi.advanceTimersByTimeAsync(1_000);
          await expect(expired).resolves.toBe(false);
          expect(sessionTitleRequests.get(original)).toBeUndefined();
          vi.useRealTimers();
          if (stage === "writer admission") {
            read.resolve();
            await awaitGateBeforeSettlement(
              held.promise,
              waitForFallback(),
              "fallback was not prepared",
            );
            mocks.load.mockImplementationOnce(async (scope) => {
              const row = loadSessionEntry(scope);
              await nextRead.promise;
              return row;
            });
          }
          next = maybeGenerateDashboardSessionTitle({ ...replacement, cfg, userMessage });
          if (stage === "first read") {
            await awaitGateBeforeSettlement(label.started, next, "replacement model never started");
          }
          const current = sessionTitleRequests.get(replacement);
          expect(current).toBeDefined();
          expect(sessionTitleRequests.isPending(replacement)).toBe(stage === "first read");
          read.resolve();
          release.resolve();
          await waitForFallback();
          expect(sessionTitleRequests.get(replacement)).toBe(current);
          const beforeModel = loadSessionEntry(original);
          nextRead.resolve();
          await awaitGateBeforeSettlement(label.started, next, "replacement model never started");
          expect(sessionTitleRequests.isPending(replacement)).toBe(true);
          label.resolve("Release checklist");
          const named = await next;
          expect({
            slugBeforeModel: isCrustaceanSlug(beforeModel?.displayName ?? ""),
            fallbackChanges: notify.mock.calls.length,
            named,
            saved: loadSessionEntry(replacement)?.displayName,
          }).toEqual({
            slugBeforeModel: keepsSlug,
            fallbackChanges: keepsSlug ? 1 : 0,
            named: true,
            saved: "Release checklist",
          });
          expect(sessionTitleRequests.isPending(replacement)).toBe(false);
          expect(mocks.generate).toHaveBeenCalledOnce();
        } finally {
          vi.useRealTimers();
          read.resolve();
          release.resolve();
          nextRead.resolve();
          label.resolve("Release checklist");
          await Promise.allSettled([expired, next]);
          await owner.drain();
        }
      });
    },
  );

  it.each([
    ["opening reply", "excerpt"],
    ["before retry", "excerpt"],
    ["before retry", "write rejected"],
    ["skill commands", "excerpt"],
    ["transcript", "saved title"],
    ["skill commands", "new occurrence"],
    ["transcript", "lost custody"],
    ["null result", "cancelled"],
    ["model failure", "write rejected"],
  ] as const)(
    "releases %s naming at its deadline with one owned fallback write (%s)",
    async (stage, outcome) => {
      vi.useFakeTimers();
      const prep = createDeferredCore<null>();
      const reply = createDeferredCore<string>();
      if (stage === "skill commands" || stage === "transcript") {
        (stage === "skill commands"
          ? mocks.prepareSkills
          : mocks.readTranscript
        ).mockReturnValueOnce(prep.promise);
      }
      const failedModel =
        stage === "null result" || stage === "model failure" || stage === "before retry";
      if (stage === "model failure") {
        mocks.generate.mockRejectedValueOnce(new Error("No available title model"));
      } else if (failedModel) {
        mocks.generate.mockResolvedValueOnce(null);
      }
      const write = createDeferredCore();
      const titleAck = createDeferredCore();
      const label = pendingLabel();
      const params = { ...titleParams(), cfg: { ...cfg, timeouts: { "session-title": 1_000 } } };
      mockSessionUpdate(async () => mocks.load());
      const save = mocks.patch.getMockImplementation()!;
      mocks.patch.mockImplementationOnce(async (...args) => {
        await write.promise;
        return save(...args);
      });
      mocks.patch.mockImplementationOnce(async (...args) => {
        const saved = await save(...args);
        await titleAck.promise;
        return saved;
      });

      const owner = new AsyncWorkScope();
      const notify = vi.fn(() => sessionTitleRequests.isPending(params));
      const warn = vi.spyOn(sessionLog, "warn").mockImplementation(() => {});
      let current = true;
      const deferred = stage === "opening reply";
      const release = deferred ? sessionTitleRequests.holdCreation(params) : undefined;
      const expired = owner.run(() =>
        maybeGenerateDashboardSessionTitle({
          ...params,
          openingReply: deferred ? reply.promise : undefined,
          retryAfter: stage === "before retry" ? reply.promise : undefined,
          commitGuard: () => {
            if (!current) {
              throw new Error("title custody lost");
            }
          },
          onTitleStateChanged: notify,
        }),
      );
      release?.();
      const settled = vi.fn();
      void expired.then(settled, settled);
      let next: Promise<boolean> | undefined;
      try {
        await vi.advanceTimersByTimeAsync(999);
        const preparationExpired = stage === "skill commands" || stage === "transcript";
        expect(mocks.patch).toHaveBeenCalledTimes(preparationExpired ? 0 : 1);
        expect(sessionTitleRequests.isPending(params)).toBe(true);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(mocks.patch).toHaveBeenCalledOnce();
        expect(mocks.load()).toEqual(baseEntry);
        expect(settled).toHaveBeenCalledExactlyOnceWith(false);
        expect(sessionTitleRequests.get(params)).toBeUndefined();
        const initialStates = deferred ? [false] : [true, false];
        expect(notify.mock.results.map(({ value }) => value)).toEqual(initialStates);
        expect(owner.hasPendingWork).toBe(true);

        if (outcome === "new occurrence") {
          mocks.load.mockReturnValue({ ...baseEntry, lifecycleRevision: "next" });
        }
        next = maybeGenerateDashboardSessionTitle({ ...params, entry: mocks.load() });
        await label.started;
        const newOwner = sessionTitleRequests.get(params);
        expect(newOwner).toBeDefined();
        if (outcome === "saved title") {
          label.resolve("Release Planning");
          await vi.advanceTimersByTimeAsync(0);
          expect(mocks.load().displayName).toBe("Release Planning");
        }
        current = outcome !== "lost custody";
        if (outcome === "cancelled") {
          owner.beginClose(new Error("title owner closed"));
        }
        prep.resolve(null);
        reply.resolve("Late reply");
        if (outcome === "write rejected") {
          write.reject(new Error("fallback write refused"));
        } else {
          write.resolve();
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(owner.hasPendingWork).toBe(false);
        expect(sessionTitleRequests.get(params)).toBe(newOwner);
        expect(sessionTitleRequests.isPending(params)).toBe(true);
        expect(notify.mock.results.map(({ value }) => value)).toEqual(
          outcome === "excerpt" ? [...initialStates, true] : initialStates,
        );
        expect(mocks.load().titleFallbackReady).toBe(outcome === "excerpt" ? true : undefined);
        if (outcome === "lost custody" || outcome === "cancelled" || outcome === "write rejected") {
          const reason = {
            "lost custody": "title custody lost",
            cancelled: "title owner closed",
            "write rejected": "fallback write refused",
          }[outcome];
          expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(reason));
        } else {
          expect(warn).not.toHaveBeenCalled();
        }
        label.resolve("Release Planning");
        titleAck.resolve();
        await expect(next).resolves.toBe(true);
        expect(mocks.load().displayName).toBe("Release Planning");
        expectCalls(failedModel ? 2 : 1, mocks.generate);
        expectCalls(2, mocks.patch);
      } finally {
        prep.resolve(null);
        reply.resolve("Late reply");
        write.resolve();
        label.resolve("Release Planning");
        titleAck.resolve();
        await Promise.allSettled([expired, next]);
        await owner.drain();
        warn.mockRestore();
      }
    },
  );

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

  it.each(["unavailable", "renamed", "recovered"])(
    "shows the fallback while waiting to retry a title (%s)",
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
      try {
        const owner = sessionTitleRequests.get(params);
        expect(owner).toBeDefined();
        expect(sessionTitleRequests.isPending(params)).toBe(true);
        expectCalls(0, mocks.patch, onFallback);
        label.reject(new Error("conversation label generation failed (primary fallback)"));
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.load().titleFallbackReady).toBe(true);
        expect(sessionTitleRequests.isPending(params)).toBe(false);
        expect(sessionTitleRequests.get(params)).toBe(owner);
        expect(mocks.generate).toHaveBeenCalledOnce();
        expect(onFallback).not.toHaveBeenCalled();
        if (outcome === "renamed") {
          mockSessionUpdate({ ...baseEntry, label: "My custom name" });
        }
      } finally {
        label.resolve("Release Planning");
        reply.resolve();
        await pending;
      }
      await expect(pending).resolves.toBe(outcome === "recovered");
      if (outcome === "unavailable") {
        expect(mocks.patch).toHaveBeenCalledOnce();
        expect(mocks.load().titleFallbackReady).toBe(true);
        expect(mocks.load().displayName).toBeUndefined();
        expect(onFallback).toHaveBeenCalledOnce();
      } else if (outcome === "renamed") {
        expect(mocks.load()).toMatchObject({ label: "My custom name" });
        expect(mocks.load().displayName).toBeUndefined();
        expect(onFallback).not.toHaveBeenCalled();
      } else {
        expect(mocks.load().displayName).toBe("Release Planning");
        expect(onFallback).not.toHaveBeenCalled();
      }
      expect(mocks.generate).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ["preview", "cold import"],
    ["dashboard", "cold import"],
    ["native", "cold import"],
    ["preview", "remote preparation"],
    ["dashboard", "remote preparation"],
    ["native", "remote preparation"],
  ] as const)("ends %s discovery before late %s can start more work", async (target, stage) => {
    vi.useFakeTimers();
    const started = createDeferredCore();
    const release = createDeferredCore();
    const remoteSkills = await import("../skills/runtime/remote-skills.js");
    const eligibility = await import("../agents/exec-defaults.js");
    const commandSpecs = await import("../skills/discovery/command-specs.js");
    using remote = vi
      .spyOn(remoteSkills, "prepareRemoteSkillConnections")
      .mockImplementation(async () => {
        started.resolve();
        await release.promise;
      });
    using node = vi
      .spyOn(eligibility, "resolveNodeExecEligibilityAsync")
      .mockResolvedValue({ canExec: false });
    using workspace = vi
      .spyOn(commandSpecs, "prepareWorkspaceSkillCommandSpecs")
      .mockResolvedValue([]);
    const prepare = vi.fn<typeof skillCommands.prepareSkillCommandsForWorkspace>();
    using setup = new DisposableStack();
    setup.use(
      vi.doMock(import("../skills/discovery/chat-commands.js"), async (importOriginal) => {
        const actual = await importOriginal();
        prepare.mockImplementation(realPrepareSkillCommands);
        if (stage === "cold import") {
          started.resolve();
          await release.promise;
        }
        return { ...actual, prepareSkillCommandsForWorkspace: prepare };
      }),
    );
    const params = {
      ...titleParams(),
      cfg: { ...cfg, timeouts: { "session-title": 1_000 } },
      userMessage: target === "preview" ? "/topic Plan the release" : "Plan the release",
      sessionKey: target === "native" ? "agent:main:ios-topic" : titleDefaults.sessionKey,
    };
    const naming =
      target === "preview"
        ? prepareDashboardSessionTitle(params)
        : maybeGenerateSessionTitle(params);
    try {
      await awaitGateBeforeSettlement(started.promise, naming, "discovery stage never started");
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(naming).resolves.toBe(target === "preview" ? null : target === "native");
    } finally {
      release.resolve();
      await naming;
      await nextTurn();
    }
    expectCalls(stage === "cold import" ? 0 : 1, prepare, remote);
    expectCalls(0, node, workspace, mocks.generate, mocks.readTranscript);
    expectCalls(target === "preview" ? 0 : 1, mocks.patch);
    expect(mocks.load().titleFallbackReady).toBe(target === "dashboard" ? true : undefined);
    expect(isCrustaceanSlug(mocks.load().displayName ?? "")).toBe(target === "native");
    expect(sessionTitleRequests.get(params)).toBeUndefined();
  });

  it.each(["deadline", "abort", "access"] as const)(
    "checks %s inside preview skill preparation even before a due timer fires",
    async (cause) => {
      vi.useFakeTimers({ toFake: ["performance"] });
      const caller = new AbortController();
      let current = true;
      const refused = new Error("Preview no longer authorized");
      const next = vi.fn();
      mocks.prepareSkills.mockImplementationOnce(async (_params, assertCurrent) => {
        vi.advanceTimersByTime(1_000);
        if (cause === "abort") {
          caller.abort(refused);
        } else if (cause === "access") {
          current = false;
        }
        assertCurrent();
        next();
        return [];
      });
      const naming = prepareDashboardSessionTitle({
        cfg: { ...cfg, timeouts: { "session-title": 1_000 } },
        userMessage: "/topic Plan the release",
        agentId: "main",
        abortSignal: caller.signal,
        assertCurrent: () => {
          if (!current) {
            throw refused;
          }
        },
      });
      if (cause === "deadline") {
        await expect(naming).resolves.toBeNull();
      } else {
        await expect(naming).rejects.toBe(refused);
      }
      expectCalls(0, next, mocks.generate, mocks.patch);
    },
  );

  it.each(["cold import", "late result", "late rejection"] as const)(
    "settles the pending title before an uncooperative %s finishes",
    async (stage) => {
      vi.useFakeTimers();
      const started = createDeferredCore();
      const late = createDeferredCore<string>();
      using coldImport =
        stage === "cold import"
          ? vi.doMock(
              import("../auto-reply/reply/conversation-label-generator.js"),
              async (importOriginal) => {
                const actual = await importOriginal();
                started.resolve();
                await late.promise;
                return { ...actual, generateConversationLabelWithFallback: mocks.generate };
              },
            )
          : undefined;
      if (!coldImport) {
        mocks.generate.mockImplementationOnce(() => {
          started.resolve();
          return late.promise;
        });
      }
      const params = { ...titleParams(), cfg: { ...cfg, timeouts: { "session-title": 1_000 } } };
      const fallback = vi.fn();
      const settled = vi.fn();
      const naming = maybeGenerateDashboardSessionTitle({
        ...params,
        retryAfter: Promise.resolve(),
        onFallback: fallback,
      }).then(settled);
      try {
        await awaitGateBeforeSettlement(started.promise, naming, "title did not enter generation");
        await vi.advanceTimersByTimeAsync(999);
        expect(sessionTitleRequests.isPending(params)).toBe(true);
        expectCalls(0, settled, mocks.patch);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toHaveBeenCalledExactlyOnceWith(false);
        expect(sessionTitleRequests.get(params)).toBeUndefined();
        expect(mocks.load()).toEqual({ ...baseEntry, titleFallbackReady: true });
        await vi.advanceTimersByTimeAsync(250);
      } finally {
        if (stage === "late rejection") {
          late.reject(new Error("late model failure"));
        } else {
          late.resolve("Too late");
        }
        await naming;
        await nextTurn();
      }
      expectCalls(stage === "cold import" ? 0 : 1, mocks.generate);
      expectCalls(1, mocks.patch, fallback);
      expect(mocks.load()).toEqual({ ...baseEntry, titleFallbackReady: true });
    },
  );

  it.each([
    ["unknown receipt", 1_000],
    ["after commit", 1_000],
    ["unknown receipt", undefined],
    ["unknown receipt", 0],
  ] as const)(
    "keeps ownership without retrying a late %s error (budget: %s)",
    async (stage, timeout) => {
      vi.useFakeTimers();
      const failure = new Error(stage);
      const held = createDeferredCore();
      const receipt = createDeferredCore();
      const patch = mocks.patch.getMockImplementation()!;
      mocks.patch.mockImplementationOnce(async (...args) => {
        if (stage === "after commit") {
          await patch(...args);
        }
        held.resolve();
        await receipt.promise;
        throw failure;
      });
      const params = titleParams();
      const request = maybeGenerateDashboardSessionTitle({
        ...params,
        cfg: { ...cfg, timeouts: timeout === undefined ? undefined : { "session-title": timeout } },
      });
      const failed = expect(request).rejects.toBe(failure);
      try {
        await awaitGateBeforeSettlement(held.promise, request, "title did not reach persistence");
        const owner = sessionTitleRequests.get(params);
        expect(owner).toBeDefined();
        await vi.advanceTimersByTimeAsync(1_010);
        expect(sessionTitleRequests.get(params)).toBe(owner);
        expect(sessionTitleRequests.isPending(params)).toBe(!timeout);
        expectCalls(1, mocks.generate, mocks.patch);
      } finally {
        receipt.resolve();
        await failed;
      }
      expectCalls(1, mocks.generate, mocks.patch);
      expect(mocks.load()).toEqual(
        stage === "after commit" ? { ...baseEntry, displayName: "Release Planning" } : baseEntry,
      );
    },
  );

  it.each([
    ["Release Planning", undefined],
    [null, undefined],
    [null, 0],
  ] as const)(
    "recovers from an interim write rejection when the model retry returns %s (budget: %s)",
    async (retriedTitle, budget) => {
      const warn = vi.spyOn(sessionLog, "warn").mockImplementation(() => {});
      mocks.patch.mockRejectedValueOnce(new Error("interim write refused"));
      mocks.generate.mockResolvedValueOnce(null).mockResolvedValueOnce(retriedTitle);
      try {
        await expect(
          maybeGenerateDashboardSessionTitle({
            ...titleParams(),
            cfg: budget === undefined ? cfg : { ...cfg, timeouts: { "session-title": budget } },
            retryAfter: Promise.resolve(),
          }),
        ).resolves.toBe(retriedTitle !== null);
        expect(mocks.load()).toEqual({
          ...baseEntry,
          ...(retriedTitle ? { displayName: retriedTitle } : { titleFallbackReady: true }),
        });
        expectCalls(2, mocks.generate, mocks.patch);
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining("interim write refused"),
        );
      } finally {
        warn.mockRestore();
      }
    },
  );

  it.each([undefined, 0])(
    "retries with a full title attempt after a long turn (session-title: %s)",
    async (budget) => {
      vi.useFakeTimers();
      const exported: (string | undefined)[] = [];
      onTestFinished(
        registerDiagnosticTracePropagationBridge({
          resolveTraceContext: () => undefined,
          startBackgroundCompletion(trace) {
            exported.push(trace.spanId);
            return () => {};
          },
        }),
      );
      const first = pendingLabel(true);
      const reply = createDeferredCore();
      let retryParent: string | undefined;
      mocks.generate.mockImplementationOnce(async () => {
        retryParent = getActiveDiagnosticTraceContext()?.spanId;
        return "Release Planning";
      });
      const pending = maybeGenerateDashboardSessionTitle({
        ...titleParams(),
        cfg: {
          ...cfg,
          timeouts: {
            "conversation-label": 500,
            ...(budget === undefined ? {} : { "session-title": budget }),
          },
        },
        retryAfter: reply.promise,
      });
      await first.started;
      await vi.advanceTimersByTimeAsync(15_000);
      first.reject(new Error("Endpoint busy"));
      await vi.advanceTimersByTimeAsync(15_000);
      expect(mocks.generate).toHaveBeenCalledOnce();
      reply.resolve();
      await expect(pending).resolves.toBe(true);
      expect(mocks.load().displayName).toBe("Release Planning");
      expect(retryParent).toBeDefined();
      expect(retryParent).toBe(first.parent);
      expect(exported).toEqual([retryParent]);
      expect(
        mocks.generate.mock.calls.map(([request]) => [request.deadline, request.timeoutMs]),
      ).toEqual([
        [undefined, 15_000],
        [undefined, 15_000],
      ]);
    },
  );

  it.each([400, 1_000])(
    "does not restart the model budget after a %s ms retry wait",
    async (elapsed) => {
      vi.useFakeTimers();
      const end = vi.fn();
      onTestFinished(
        registerDiagnosticTracePropagationBridge({
          resolveTraceContext: () => undefined,
          startBackgroundCompletion: () => end,
        }),
      );
      const reply = createDeferredCore();
      const first = pendingLabel(true);
      const pending = maybeGenerateDashboardSessionTitle({
        ...titleParams(),
        cfg: { ...cfg, timeouts: { "session-title": 1_000 } },
        retryAfter: reply.promise,
      });
      await first.started;
      first.reject(new Error("Utility temporarily unavailable"));
      await vi.advanceTimersByTimeAsync(elapsed);
      if (elapsed < 1_000) {
        reply.resolve();
        await expect(pending).resolves.toBe(true);
        expect(mocks.generate.mock.calls.map(([request]) => request.timeoutMs)).toEqual([
          1_000, 600,
        ]);
      } else {
        await expect(pending).resolves.toBe(false);
        expect(mocks.load().titleFallbackReady).toBe(true);
        reply.resolve();
        expect(mocks.generate).toHaveBeenCalledOnce();
      }
      expect(end).toHaveBeenCalledExactlyOnceWith(elapsed >= 1_000);
    },
  );

  it.each(
    ["dashboard:chat-1", "ios-topic"].flatMap((target) =>
      [
        { sessionId: "session-2" },
        { lifecycleRevision: "newer" },
        { label: "My custom name" },
        { displayName: "briny-lobster" },
      ].map((changes) => ({ target, changes })),
    ),
  )(
    "leaves an ineligible $target row unchanged when delivery is late: $changes",
    async ({ target, changes }) => {
      vi.useFakeTimers();
      const row = { ...baseEntry, ...changes };
      mockSessionUpdate(async () => {
        await vi.advanceTimersByTimeAsync(1_250);
        return row;
      });
      await expect(
        maybeGenerateDashboardSessionTitle({
          ...titleParams(),
          sessionKey: `agent:main:${target}`,
          cfg: { ...cfg, timeouts: { "session-title": 1_000 } },
        }),
      ).resolves.toBe(false);
      expectCalls(1, mocks.generate, mocks.patch);
      expect(mocks.load()).toEqual(row);
    },
  );

  it.each([
    ["Review this", "Release notes", "untitled"],
    ["Review this", undefined, "untitled"],
    ["", "Release notes", "untitled"],
    ["", undefined, "untitled"],
    ["", "late", "untitled"],
    ["Review this", "late", "untitled"],
    ["Review this", "Release notes", "renamed"],
    ["", "Release notes", "replaced"],
  ] as const)(
    "settles the native opening at expiry (opening: %s, reply: %s, current: %s)",
    async (opening, reply, state) => {
      vi.useFakeTimers();
      const waiting = createDeferredCore();
      const validation = createDeferredCore<SessionEntry>();
      const lateReply = createDeferredCore<string>();
      const row = {
        ...baseEntry,
        ...(state === "renamed" ? { label: "My review" } : {}),
        ...(state === "replaced" ? { lifecycleRevision: "replacement" } : {}),
      };
      const params = titleParams();
      mocks.load.mockReturnValueOnce(baseEntry);
      if (reply !== "late" && (opening || reply)) {
        mocks.load.mockImplementationOnce(() => {
          waiting.resolve();
          return validation.promise;
        });
      }
      mockSessionUpdate(row);
      const request = maybeGenerateDashboardSessionTitle({
        ...params,
        sessionKey: "agent:main:node-device",
        userMessage: opening,
        openingReply: reply === "late" ? lateReply.promise : Promise.resolve(reply),
        cfg: { ...cfg, timeouts: { "session-title": 1_000 } },
      });
      if (reply === "late") {
        const then = lateReply.promise.then.bind(lateReply.promise);
        vi.spyOn(lateReply.promise, "then").mockImplementation((onFulfilled, onRejected) => {
          waiting.resolve();
          return then(onFulfilled, onRejected);
        });
      }
      const eligible = Boolean(opening || (reply && reply !== "late"));
      const names = eligible && state === "untitled";
      try {
        if (eligible || reply === "late") {
          await awaitGateBeforeSettlement(
            waiting.promise,
            request,
            "opening did not reach its wait",
          );
        } else {
          await request;
        }
        await vi.advanceTimersByTimeAsync(999);
        expect(mocks.patch).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await expect(request).resolves.toBe(names);
      } finally {
        lateReply.resolve("Release notes");
        validation.resolve(row);
        await request;
        await vi.advanceTimersByTimeAsync(0);
      }
      expectCalls(eligible && reply !== "late" ? 2 : 1, mocks.load);
      expectCalls(opening ? 1 : 0, mocks.prepareSkills, mocks.readTranscript);
      expectCalls(eligible ? 1 : 0, mocks.patch);
      expect(mocks.generate).not.toHaveBeenCalled();
      if (eligible) {
        const current = mocks.load();
        if (names) {
          expect(isCrustaceanSlug(current.displayName)).toBe(true);
          expect(current.titleFallbackReady).toBeUndefined();
        } else {
          expect(current).toEqual(row);
        }
      }
    },
  );

  it.each(["ineligible key", "manual name", "joined", "awaited"] as const)(
    "handles rejection of an opening reply when %s",
    async (path) => {
      const params = {
        ...titleParams(),
        sessionKey: path === "ineligible key" ? "agent:main:main" : "agent:main:ios-topic",
        userMessage: "",
      };
      const failure = new Error("opening delivery failed");
      const reply = createDeferredCore<string>();
      if (path === "manual name") {
        mocks.load.mockReturnValue({ ...baseEntry, label: "Keep this name" });
      }
      if (path === "joined") {
        void sessionTitleRequests.run(params, async () => true);
      }
      const request = maybeGenerateDashboardSessionTitle({
        ...params,
        openingReply: reply.promise,
      });
      if (path === "awaited") {
        const refused = expect(request).rejects.toBe(failure);
        reply.reject(failure);
        await refused;
      } else {
        await expect(request).resolves.toBe(false);
        reply.reject(failure);
        await nextTurn();
      }
      expectCalls(0, mocks.generate, mocks.patch);
    },
  );

  it.each(["available", "busy"] as const)(
    "uses only a guarded zero-wait write when native model preparation expires (checkout: %s)",
    async (checkout) => {
      vi.useFakeTimers();
      const waits: Array<number | undefined> = [];
      const withSource: WorktreeSourceStage = async (run, acquisition) => {
        waits.push(acquisition?.maxWaitMs);
        if (checkout === "busy") {
          throw new Error("checkout busy");
        }
        return run({ assertCurrent: () => {} });
      };
      const request = maybeGenerateDashboardSessionTitle({
        ...titleParams(),
        sessionKey: "agent:main:ios-topic",
        openingReply: Promise.resolve("Release notes"),
        cfg: { ...cfg, timeouts: { "session-title": 1_000 } },
        onTitleStateChanged: vi.fn().mockImplementationOnce(() => vi.advanceTimersByTime(1_000)),
        withSource,
      });
      if (checkout === "busy") {
        await expect(request).rejects.toThrow("checkout busy");
      } else {
        await expect(request).resolves.toBe(true);
      }
      expect(waits).toEqual([0]);
      expectCalls(0, mocks.generate);
      expectCalls(2, mocks.load);
      expectCalls(checkout === "busy" ? 0 : 1, mocks.patch);
      expect(isCrustaceanSlug(mocks.load().displayName ?? "")).toBe(checkout === "available");
    },
  );

  it.each(["owner closed", "grant revoked"] as const)(
    "does not commit an expired native fallback after %s",
    async (reason) => {
      vi.useFakeTimers();
      const owner = new AsyncWorkScope();
      const refusal = new Error(reason);
      let granted = true;
      mocks.generate.mockImplementationOnce(async () => {
        vi.advanceTimersByTime(1_000);
        return null;
      });
      mockSessionUpdate(baseEntry, async () => {
        if (reason === "owner closed") {
          owner.beginClose(refusal);
        } else {
          granted = false;
        }
      });
      try {
        await expect(
          owner.run(() =>
            maybeGenerateDashboardSessionTitle({
              ...titleParams(),
              sessionKey: "agent:main:node-device",
              cfg: { ...cfg, timeouts: { "session-title": 1_000 } },
              commitGuard: () => {
                if (!granted) {
                  throw refusal;
                }
              },
            }),
          ),
        ).rejects.toBe(refusal);
        expect(mocks.load()).toEqual(baseEntry);
        expectCalls(1, mocks.generate, mocks.patch);
      } finally {
        await owner.drain();
      }
    },
  );

  it.each([
    ["generated", undefined, 30_000],
    ["fallback", 500, 5_500],
    ["background owner", 60_000, 65_000],
  ] as const)(
    "keeps the worktree read independent of the title owner (%s, configured %s)",
    async (outcome, configured, waitMs) => {
      vi.useFakeTimers();
      const naming = pendingLabel();
      const params = {
        ...titleParams(),
        cfg: { ...cfg, timeouts: configured ? { "session-title": configured } : undefined },
      };
      const backgroundFirst = outcome === "background owner";
      const accepted = createDeferredCore();
      const commit = createDeferredCore();
      if (backgroundFirst) {
        const save = mocks.patch.getMockImplementation()!;
        mocks.patch.mockImplementationOnce(async (...args) => {
          const result = await save(...args);
          accepted.resolve();
          await commit.promise;
          return result;
        });
      }
      const original = backgroundFirst ? maybeGenerateDashboardSessionTitle(params) : undefined;
      const { onError, onTitleStateChanged, worktree } = worktreeRequest({
        ...params,
        sessionKey: backgroundFirst ? "dashboard:chat-1" : params.sessionKey,
      });
      onTitleStateChanged.mockImplementation(() => ({
        pending: sessionTitleRequests.isPending(params),
        excerpt: mocks.load().titleFallbackReady === true,
      }));
      const background = original ?? maybeGenerateDashboardSessionTitle(params);

      await naming.started;
      if (backgroundFirst) {
        naming.resolve("Release Planning");
        await accepted.promise;
      }
      await vi.advanceTimersByTimeAsync(waitMs - 1);
      expect(onError).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const worktreeTitle = await worktree;
      const errorsAtRead = onError.mock.calls.length;
      const patchesAtRead = mocks.patch.mock.calls.length;
      if (backgroundFirst) {
        commit.resolve();
      } else if (outcome !== "fallback") {
        naming.resolve("Release Planning");
      } else {
        naming.reject(new Error("model attempts exhausted"));
      }
      await expect(background).resolves.toBe(backgroundFirst);
      await vi.advanceTimersByTimeAsync(0);
      expect(worktreeTitle).toBe(backgroundFirst ? "Release Planning" : undefined);
      expect(errorsAtRead).toBe(outcome === "fallback" ? 0 : 1);
      expect(patchesAtRead).toBe(outcome === "generated" ? 0 : 1);

      expect(mocks.load().displayName).toBe(
        outcome !== "fallback" ? "Release Planning" : undefined,
      );
      if (outcome === "fallback") {
        expect(mocks.load().titleFallbackReady).toBe(true);
      }
      expect(onTitleStateChanged.mock.results.map(({ value }) => value)).toEqual(
        backgroundFirst
          ? []
          : [
              { pending: true, excerpt: false },
              { pending: false, excerpt: false },
              ...(outcome === "fallback" ? [{ pending: false, excerpt: true }] : []),
            ],
      );
      expectCalls(1, mocks.patch);
      expectCalls(1, mocks.generate);
    },
  );

  it.each(["model start", "persistence"] as const)(
    "settles joined dashboard naming at the title deadline while checkout custody is busy before %s",
    async (stage) => {
      vi.useFakeTimers();
      const transcript = createDeferredCore<null>();
      mocks.readTranscript.mockReturnValueOnce(transcript.promise);
      const naming = pendingLabel();
      const waiters: Array<{ waitMs?: number; checkout: Deferred }> = [];
      const waiting = createDeferredCore();
      let busy = stage === "model start";
      const withSource: WorktreeSourceStage = async (run, acquisition) => {
        if (busy) {
          const checkout = createDeferredCore();
          waiters.push({ waitMs: acquisition?.maxWaitMs ?? acquisition?.waitMs, checkout });
          waiting.resolve();
          await checkout.promise;
        }
        return run({ assertCurrent: vi.fn<() => void>() });
      };
      const params = {
        ...titleParams(),
        cfg: { ...cfg, timeouts: { "session-title": 1_000 } },
      };
      const waitBudget = { remainingMs: 3_000 };
      const worktree = generateWorktreeSessionTitle({
        ...params,
        withSource,
        waitBudget,
        onError: vi.fn(),
      });
      const settled = vi.fn<(result: boolean) => void>();
      const dashboard = maybeGenerateDashboardSessionTitle(params).then(settled);
      try {
        await vi.advanceTimersByTimeAsync(300);
        transcript.resolve(null);
        if (stage === "persistence") {
          await naming.started;
          busy = true;
          naming.resolve("Release Planning");
        }
        await awaitGateBeforeSettlement(
          waiting.promise,
          worktree,
          "title never waited for checkout",
        );
        await vi.advanceTimersByTimeAsync(699);
        expect(sessionTitleRequests.isPending(params)).toBe(true);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(sessionTitleRequests.isPending(params)).toBe(false);
        expect(sessionTitleRequests.get(params)).toBeDefined();
        waiters
          .find(({ waitMs }) => waitMs === 700)
          ?.checkout.reject(new Error("Checkout is busy"));
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toHaveBeenCalledExactlyOnceWith(false);
        expect(waiters.map(({ waitMs }) => waitMs)).toEqual([700, 3_000]);
        await vi.advanceTimersByTimeAsync(1_500);
      } finally {
        transcript.resolve(null);
        naming.resolve("Release Planning");
        busy = false;
        for (const { checkout } of waiters) {
          checkout.resolve();
        }
        await Promise.all([worktree, dashboard]);
      }
      await expect(worktree).resolves.toBeUndefined();
      expect(waitBudget.remainingMs).toBe(1_500);
      expectCalls(stage === "model start" ? 0 : 1, mocks.generate);
      expectCalls(0, mocks.patch);
    },
  );

  it.each([
    ["model start", 999, 1, true],
    ["model start", 1_000, 0, false],
    ["model start", 1_250, 0, false],
    ["persistence", 999, 1, true],
    ["persistence", 1_000, 1, false],
    ["persistence", 1_250, 1, false],
    ["entry read", 999, 1, true],
    ["entry read", 1_000, 1, false],
    ["entry read", 1_250, 1, false],
  ] as const)(
    "uses the original title deadline when %s succeeds at %i ms",
    async (stage, elapsed, calls, writesTitle) => {
      vi.useFakeTimers();
      mocks.readTranscript.mockImplementationOnce(async () => {
        await vi.advanceTimersByTimeAsync(300);
        return null;
      });
      const grants: Array<[number | undefined, number]> = [];
      const withSource: WorktreeSourceStage = async (run, acquisition) => {
        const checkout = grants.length === 0 ? "model start" : "persistence";
        if (checkout === stage) {
          await vi.advanceTimersByTimeAsync(elapsed - 300);
        }
        grants.push([acquisition?.maxWaitMs, performance.now()]);
        return run({ assertCurrent: () => {} });
      };
      if (stage === "entry read") {
        mockSessionUpdate(async () => {
          await vi.advanceTimersByTimeAsync(elapsed - 300);
          return baseEntry;
        });
      }

      const named = await maybeGenerateSessionTitle({
        ...titleParams(),
        cfg: { ...cfg, timeouts: { "session-title": 1_000 } },
        withSource,
      });

      expect(named).toBe(writesTitle);
      expect(mocks.load()).toEqual({
        ...baseEntry,
        ...(writesTitle ? { displayName: "Release Planning" } : { titleFallbackReady: true }),
      });
      expect(mocks.generate).toHaveBeenCalledTimes(calls);
      expect(grants).toEqual(
        stage === "model start"
          ? writesTitle
            ? [
                [700, 999],
                [1, 999],
              ]
            : [
                [700, elapsed],
                [0, elapsed],
              ]
          : [
              [700, 300],
              [700, stage === "persistence" ? elapsed : 300],
            ],
      );
    },
  );

  it.each([
    [1_000, 999, false],
    [1_000, 1_000, true],
    [0, 1_250, false],
    [undefined, 1_250, false],
  ] as const)(
    "bounds a Dashboard join without ending the opening reply wait (budget: %s, elapsed: %i)",
    async (budget, elapsed, joinExpired) => {
      vi.useFakeTimers();
      const reply = createDeferredCore<string>();
      const params = titleParams();
      const owner = maybeGenerateDashboardSessionTitle({
        ...params,
        cfg: { ...cfg, timeouts: { "session-title": 5_000 } },
        userMessage: "https://example.test/release",
        openingReply: reply.promise,
      });
      const shared = sessionTitleRequests.get(params);
      let joined: Promise<boolean> | undefined;
      try {
        await vi.advanceTimersByTimeAsync(2_000);
        expect(mocks.load().titleFallbackReady).toBe(true);
        joined = maybeGenerateDashboardSessionTitle({
          ...params,
          cfg: budget === undefined ? cfg : { ...cfg, timeouts: { "session-title": budget } },
        });
        await vi.advanceTimersByTimeAsync(elapsed);
        await expect(Promise.race([joined, Promise.resolve("waiting")])).resolves.toBe(
          joinExpired ? false : "waiting",
        );
        expect(shared).toBeDefined();
        expect(sessionTitleRequests.get(params)).toBe(shared);
        expect(mocks.generate).not.toHaveBeenCalled();
        reply.resolve("A release checklist");
        await expect(owner).resolves.toBe(true);
        await expect(joined).resolves.toBe(false);
        expect(mocks.load().displayName).toBe("Release Planning");
        expect(mocks.generate).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            userMessage: expect.stringContaining("A release checklist"),
            deadline: 5_000,
            timeoutMs: 3_000 - elapsed,
          }),
        );
      } finally {
        reply.resolve("Late reply");
        await Promise.allSettled([owner, joined]);
      }
    },
  );

  it.each([999, 1_000, 1_001])(
    "retries an expired opening owner only with time left on the joiner's deadline (%i)",
    async (joinDeadline) => {
      vi.useFakeTimers();
      const params = titleParams();
      const opening = createDeferredCore<string>();
      const owner = maybeGenerateDashboardSessionTitle({
        ...params,
        cfg: { ...cfg, timeouts: { "session-title": 1_000 } },
        userMessage: "https://example.test/release",
        openingReply: opening.promise,
      });
      const shared = sessionTitleRequests.get(params);
      const retry = pendingLabel(true);
      let joined: Promise<boolean> | undefined;
      try {
        await vi.advanceTimersByTimeAsync(200);
        const settled = vi.fn();
        joined = maybeGenerateDashboardSessionTitle({
          ...params,
          cfg: { ...cfg, timeouts: { "session-title": joinDeadline - 200 } },
        });
        void joined.then(settled);
        await vi.advanceTimersByTimeAsync(799);
        expect(shared).toBeDefined();
        expect(sessionTitleRequests.get(params)).toBe(shared);
        expect(settled.mock.calls).toEqual(joinDeadline === 999 ? [[false]] : []);
        expect(mocks.generate).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(sessionTitleRequests.get(params)).not.toBe(shared);
        await expect(owner).resolves.toBe(false);
        const retried = joinDeadline > 1_000;
        if (retried) {
          await awaitGateBeforeSettlement(retry.started, joined, "expected a fresh title owner");
          expect(sessionTitleRequests.get(params)).toBeDefined();
          expect(sessionTitleRequests.get(params)).not.toBe(shared);
          expect(sessionTitleRequests.isPending(params)).toBe(true);
          retry.resolve("Release Planning");
        } else {
          expect(sessionTitleRequests.get(params)).toBeUndefined();
        }
        await expect(joined).resolves.toBe(retried);
        expect(sessionTitleRequests.get(params)).toBeUndefined();
        opening.resolve("Late opening reply");
        await vi.advanceTimersByTimeAsync(0);
        if (retried) {
          expect(mocks.generate).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              userMessage: params.userMessage,
              deadline: joinDeadline,
              timeoutMs: 1,
            }),
          );
          expect(mocks.load().displayName).toBe("Release Planning");
        } else {
          expect(mocks.generate).not.toHaveBeenCalled();
          expect(mocks.load()).toEqual({ ...baseEntry, titleFallbackReady: true });
        }
      } finally {
        retry.resolve("Release Planning");
        opening.resolve("Late opening reply");
        await Promise.allSettled([owner, joined]);
      }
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
    [
      '1. **"Not now" is usually a deferral** and not a no.',
      '"Not now" is usually a deferral and not a no.',
    ],
    ["Fix `my_file_name`", "Fix my_file_name"],
    ["Plan:\n1. **Ship** the fix", "Plan: Ship the fix"],
    ["# AGENTS.md instructions for /workspace\n\nDo the thing", undefined],
    ["```\nconst answer = 42;\n```", "``` const answer = 42; ```"],
  ])("derives a plain-text display title from %s", (input, expected) => {
    expect(deriveGoalSessionTitle(input, { plainText: true })).toBe(expected);
  });

  it.each([
    ["Find \\*literal\\*", "Find *literal*"],
    ["Check src/**/*.ts and test/**/*.ts", "Check src/**/*.ts and test/**/*.ts"],
    ["Compare A*B*C", "Compare A*B*C"],
  ])("keeps literal asterisks in display title %s", (input, expected) => {
    expect(deriveGoalSessionTitle(input, { plainText: true })).toBe(expected);
  });

  it("keeps Markdown untouched for persisted title writers by default", () => {
    expect(deriveGoalSessionTitle('1. **"Not now" is usually a deferral** and not a no.')).toBe(
      '1. **"Not now" is usually a deferral** and not a no.',
    );
    expect(deriveGoalSessionTitle("Compare A*B*C")).toBe("Compare A*B*C");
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
    mocks.readTranscript.mockReset().mockResolvedValue({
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

  it("stops waiting for the opening reply when the title owner closes", async () => {
    vi.useFakeTimers();
    const context = new AsyncLocalStorage<string>();
    const owner = new AsyncWorkScope();
    const first = pendingLabel(true);
    const reply = createDeferredCore();
    const failure = new Error("Title owner closed");
    const request = owner.run(() =>
      maybeGenerateSessionTitle({
        ...sourceTitleParams("retry"),
        withSource: sourceStages(context).withSource,
        retryAfter: reply.promise,
      }),
    );
    const settled = request.catch((error: unknown) => error);
    try {
      await awaitGeneration(first.started, request);
      first.reject(new Error("Endpoint busy"));
      await vi.advanceTimersByTimeAsync(0);
      owner.beginClose(failure);
      await vi.advanceTimersByTimeAsync(0);
      await expect(Promise.race([settled, Promise.resolve("still waiting")])).resolves.toBe(
        failure,
      );
      expect(mocks.generate).toHaveBeenCalledOnce();
      expect(mocks.patch).not.toHaveBeenCalled();
    } finally {
      reply.resolve();
      await settled;
      await owner.drain();
      context.disable();
    }
  });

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
