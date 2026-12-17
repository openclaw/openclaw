import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";

const sessionKey = "agent:main:dashboard:btw-in-progress";
const inProgressPrompt = "Run the migration and report the row count.";

const activePrompt = vi.hoisted(() => vi.fn<(key: string) => string | undefined>());
const forkLatestTurn = vi.hoisted(() => vi.fn());
const cliExecutionProvider = vi.hoisted(() =>
  vi.fn<(params: { authProfileId?: string }) => string | undefined>(() => undefined),
);
const cliBackends = vi.hoisted(() =>
  vi.fn<() => { id: string; subscriptionAuthDispatch?: boolean }[]>(() => []),
);
const sessionAuthSelection = vi.hoisted(() =>
  vi.fn<() => Promise<{ profileId: string; source: "auto" | "user" } | undefined>>(
    async () => undefined,
  ),
);
const activeHooks = vi.hoisted(() => new Set<string>());
const authProfileStore = vi.hoisted(
  () =>
    ({
      version: 1,
      profiles: {},
    }) as {
      version: number;
      profiles: Record<string, { type: "token"; provider: string; token: string }>;
    },
);

vi.mock("./model-runtime-aliases.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-runtime-aliases.js")>()),
  resolveCliRuntimeExecutionProvider: cliExecutionProvider,
}));
vi.mock("../plugins/cli-backends.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/cli-backends.runtime.js")>()),
  resolveRuntimeCliBackends: cliBackends,
}));
vi.mock("./auth-profiles/session-override.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/session-override.js")>()),
  resolveSessionAuthSelection: sessionAuthSelection,
}));
vi.mock("../plugins/hook-runner-global.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/hook-runner-global.js")>()),
  hasGlobalHooks: (name: string) => activeHooks.has(name),
}));
vi.mock("./auth-profiles/store-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/store-runtime.js")>()),
  loadAuthProfileStoreForRuntimeAsync: async () => authProfileStore,
}));

vi.mock("./embedded-agent-runner/runs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./embedded-agent-runner/runs.js")>()),
  getActiveEmbeddedRunPrompt: activePrompt,
}));
vi.mock("./session-fork-run.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-fork-run.js")>()),
  forkSessionLatestTurn: forkLatestTurn,
}));
vi.mock("./harness/runtime-plugin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness/runtime-plugin.js")>()),
  ensureSelectedAgentHarnessPlugin: async () => {},
}));
vi.mock("./harness/selection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness/selection.js")>()),
  selectAgentHarness: () => ({ id: "embedded", label: "Embedded" }),
  selectAgentHarnessForPreparedModelProviders: () => ({ id: "embedded", label: "Embedded" }),
}));
vi.mock("./session-side-fork-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-side-fork-runtime.js")>()),
  withSideForkPreparedRuntime: async (
    input: { config: OpenClawConfig; agentId: string; agentDir?: string; workspaceDir: string },
    run: (snapshot: unknown) => Promise<unknown>,
  ) =>
    await run({
      config: input.config,
      agentId: input.agentId,
      agentDir: input.agentDir,
      workspaceDir: input.workspaceDir,
      pluginRegistry: {},
    }),
  resolveRuntimeModel: async () => ({
    model: { provider: "fixture", id: "model", api: "openai-completions", baseUrl: "" },
    authProfileId: "fixture:primary",
    authProfileIdSource: "auto",
    runtimeAuthPreparation: { attempts: [] },
  }),
  recordSideForkUsage: async () => {},
}));

const { runSessionSideFork, SideQuestionUnavailableError } = await import("./session-side-fork.js");
const { SessionForkNoContextError } = await import("./session-fork-run.js");
const { resolveEmbeddedCliBackendDispatchEligibilityAsync } =
  await import("./embedded-agent-runner/cli-backend-dispatch-eligibility.js");

const sideQuestion = (
  cfg: OpenClawConfig = {},
  overrides: Partial<Parameters<typeof runSessionSideFork>[0]> = {},
) =>
  runSessionSideFork({
    owner: "btw",
    prompt: { sideQuestion: "what is it doing?" },
    tools: [],
    cfg,
    agentId: "main",
    agentDir: "/tmp/btw-in-progress/agent",
    provider: "fixture",
    model: "model",
    question: "what is it doing?",
    sessionEntry: { sessionId: "btw-in-progress", updatedAt: 1 },
    sessionKey,
    storePath: "/tmp/btw-in-progress/sessions.json",
    isNewSession: false,
    resolvedThinkLevel: "off",
    resolvedReasoningLevel: "off",
    ...overrides,
  });

describe("runSessionSideFork", () => {
  it("reads the running turn's prompt by session key and appends it after the question frame", async () => {
    activePrompt.mockImplementation((key) => (key === sessionKey ? inProgressPrompt : undefined));
    forkLatestTurn.mockResolvedValue({ status: "settled", value: { text: "It is migrating." } });

    await expect(sideQuestion()).resolves.toEqual({ text: "It is migrating." });

    expect(activePrompt).toHaveBeenCalledWith(sessionKey);
    const prompt: string = forkLatestTurn.mock.calls[0]?.[0]?.prompt;
    expect(prompt).toContain(`<in_progress_request>\n${inProgressPrompt}\n</in_progress_request>`);
    expect(prompt.indexOf("<in_progress_request>")).toBeLessThan(
      prompt.indexOf("what is it doing?"),
    );
  });

  it("forks with the auth selection the runtime resolved, not the raw session override", async () => {
    activePrompt.mockReturnValue(undefined);
    forkLatestTurn.mockResolvedValue({ status: "settled", value: { text: "ok" } });

    await sideQuestion();

    expect(forkLatestTurn.mock.lastCall?.[0]?.currentModel).toEqual({
      provider: "fixture",
      model: "model",
      auth: { profileId: "fixture:primary", source: "auto" },
    });
  });

  it("tells the user to ask again when the fork answers with no text", async () => {
    activePrompt.mockReturnValue(undefined);
    forkLatestTurn.mockImplementation(async (request) => ({
      status: "settled",
      value: await request.onSettled({ ok: true, text: "  " }, undefined),
    }));

    const failure = sideQuestion().catch((error: unknown) => error);
    await expect(failure).resolves.toBeInstanceOf(SideQuestionUnavailableError);
    await expect(failure).resolves.toMatchObject({
      message: "The side question produced no answer. Try asking again.",
    });
  });
  it("decides CLI eligibility with the session's selected auth profile", async () => {
    activePrompt.mockReturnValue(undefined);
    forkLatestTurn.mockResolvedValue({ status: "settled", value: { text: "ok" } });
    cliBackends.mockReturnValue([{ id: "fixture-cli" }]);
    cliExecutionProvider.mockImplementation(({ authProfileId }) =>
      authProfileId === "fixture:direct" ? undefined : "fixture-cli",
    );
    try {
      sessionAuthSelection.mockResolvedValue({ profileId: "fixture:direct", source: "user" });
      await expect(sideQuestion()).resolves.toEqual({ text: "ok" });

      sessionAuthSelection.mockResolvedValue({ profileId: "fixture-cli:sub", source: "user" });
      const failure = sideQuestion().catch((error: unknown) => error);
      await expect(failure).resolves.toBeInstanceOf(SideQuestionUnavailableError);
      await expect(failure).resolves.toMatchObject({
        message: expect.stringContaining("fixture-cli CLI backend"),
      });
    } finally {
      cliBackends.mockReturnValue([]);
      cliExecutionProvider.mockReturnValue(undefined);
      sessionAuthSelection.mockResolvedValue(undefined);
    }
  });

  it("agrees with CLI dispatch when a directly registered provider has a CLI alias", async () => {
    activePrompt.mockReturnValue(undefined);
    forkLatestTurn.mockResolvedValue({ status: "settled", value: { text: "ok" } });
    cliBackends.mockReturnValue([
      { id: "fixture-cli" },
      { id: "fixture", subscriptionAuthDispatch: true },
    ]);
    cliExecutionProvider.mockReturnValue("fixture-cli");
    try {
      await expect(sideQuestion()).resolves.toEqual({ text: "ok" });
      await expect(
        resolveEmbeddedCliBackendDispatchEligibilityAsync({
          provider: "fixture",
          model: "model",
          preparedAuthStore: { version: 1, profiles: {} },
        }),
      ).resolves.toEqual({ provider: "fixture" });
    } finally {
      cliBackends.mockReturnValue([]);
      cliExecutionProvider.mockReturnValue(undefined);
    }
  });

  it("tells the user to wait for the first saved message when the chat has nothing saved", async () => {
    activePrompt.mockReturnValue(undefined);
    forkLatestTurn.mockRejectedValue(new SessionForkNoContextError("No active session context."));

    const failure = sideQuestion().catch((error: unknown) => error);
    await expect(failure).resolves.toBeInstanceOf(SideQuestionUnavailableError);
    await expect(failure).resolves.toMatchObject({
      message: expect.stringContaining("Wait until your first message is saved"),
    });
  });

  const advisor = { owner: "plugin:advisor", prompt: "on track?" };
  const withLiveCliTurn = async (
    answer: string | undefined,
    fn: (
      ask: ReturnType<
        typeof vi.fn<
          (request?: { signal: AbortSignal; authProfileId?: string }) => Promise<string | undefined>
        >
      >,
    ) => Promise<void>,
  ) => {
    forkLatestTurn.mockReset().mockResolvedValue({ status: "settled", value: { text: "fork" } });
    cliBackends.mockReturnValue([{ id: "fixture-cli", subscriptionAuthDispatch: true }]);
    cliExecutionProvider.mockReturnValue("fixture-cli");
    const op = createReplyOperation({
      sessionKey,
      sessionId: "btw-in-progress",
      resetTriggered: false,
    });
    const ask = vi.fn(async (_request?: { signal: AbortSignal; authProfileId?: string }) => answer);
    op.attachBackend({ kind: "cli", cancel: () => {}, askSideQuestion: ask });
    try {
      await fn(ask);
    } finally {
      op.complete();
      activeHooks.clear();
      authProfileStore.profiles = {};
      cliBackends.mockReturnValue([]);
      cliExecutionProvider.mockReturnValue(undefined);
    }
  };

  it.each([
    ["live answer", "Live.", "Live.", 0],
    ["fallback", undefined, "fork", 1],
  ] as const)(
    "asks a running CLI turn for tool-free plugin forks (%s)",
    async (_, answer, expected, forks) => {
      await withLiveCliTurn(answer, async (ask) => {
        await expect(sideQuestion({}, { ...advisor, question: "on track?" })).resolves.toEqual({
          text: expected,
        });
        expect(ask).toHaveBeenCalledWith(
          expect.objectContaining({
            provider: "fixture-cli",
            model: "model",
            question: "on track?",
          }),
        );
        expect(forkLatestTurn).toHaveBeenCalledTimes(forks);
      });
    },
  );

  it.each([
    ["before_model_request hook", "before_model_request", advisor],
    ["before_agent_run hook", "before_agent_run", advisor],
    ["tools requested", undefined, { ...advisor, tools: ["read"] }],
    ["/btw prompt", undefined, {}],
  ])("skips the running CLI turn when %s", async (_, hook, overrides) => {
    if (hook) {
      activeHooks.add(hook);
    }
    await withLiveCliTurn("Live.", async (ask) => {
      await expect(sideQuestion({}, overrides)).resolves.toEqual({ text: "fork" });
      expect(ask).not.toHaveBeenCalled();
    });
  });

  it("checks assertCurrent before and after asking the running CLI turn", async () => {
    await withLiveCliTurn("Live.", async (ask) => {
      const fail = () => {
        throw new Error("stale");
      };
      await expect(sideQuestion({}, { ...advisor, assertCurrent: fail })).rejects.toThrow("stale");
      expect(ask).not.toHaveBeenCalled();
    });
    await withLiveCliTurn("Live.", async () => {
      let calls = 0;
      const failAfter = () => {
        if (++calls > 1) {
          throw new Error("revoked");
        }
      };
      await expect(sideQuestion({}, { ...advisor, assertCurrent: failAfter })).rejects.toThrow(
        "revoked",
      );
    });
  });

  it("falls back to fork when a hanging live CLI side question hits the live cap", async () => {
    await withLiveCliTurn(undefined, async (ask) => {
      ask.mockImplementation(
        (req) =>
          new Promise((_, rej) => {
            req?.signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
          }),
      );
      await expect(
        sideQuestion({}, { ...advisor, opts: { timeoutOverrideMs: 25 } }),
      ).resolves.toEqual({ text: "fork" });
      expect(ask).toHaveBeenCalledOnce();
      expect(forkLatestTurn).toHaveBeenCalledTimes(1);
    });
  });

  it("preserves session CLI auth binding when asking a running CLI turn", async () => {
    await withLiveCliTurn("Live.", async (ask) => {
      authProfileStore.profiles = {
        "fixture:primary": { type: "token", provider: "fixture", token: "tok-auto" },
        "fixture-cli:auto": { type: "token", provider: "fixture-cli", token: "tok-auto-cli" },
        "fixture-cli:bound": { type: "token", provider: "fixture-cli", token: "tok-bound" },
      };
      const entry = (binding: { sessionId: string; authProfileId?: string }) => ({
        sessionId: "btw-in-progress",
        updatedAt: 1,
        cliSessionBindings: { "fixture-cli": binding },
      });
      await sideQuestion({}, { ...advisor, sessionEntry: entry({ sessionId: "cli-native" }) });
      expect(ask).toHaveBeenCalledOnce();
      expect(ask.mock.lastCall?.[0]?.authProfileId).toBeUndefined();
      await sideQuestion(
        {},
        {
          ...advisor,
          sessionEntry: entry({ sessionId: "cli-stored", authProfileId: "fixture-cli:bound" }),
        },
      );
      expect(ask.mock.lastCall?.[0]?.authProfileId).toBe("fixture-cli:bound");
    });
  });
});
