import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  providerContextTokenCacheKey,
  replaceDiscoveredContextTokenCache,
} from "../agents/context-cache.js";
import { resetContextWindowCacheForTest } from "../agents/context.test-support.js";
import { prepareCandidateModelProfile } from "../agents/model-profile-selection.js";
import { enqueueFollowupRun } from "../auto-reply/reply/queue.js";
import { createQueueTestRun } from "../auto-reply/reply/queue.test-helpers.js";
import type { InternalFollowupRun } from "../auto-reply/reply/queue/types.js";
import { getRuntimeConfig } from "../config/io.js";
import type { SessionEntry } from "../config/sessions.js";
import { contextBudgetStatusFixture } from "../config/sessions/context-budget.test-support.js";
import { loadSessionEntry, loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "../config/sessions/types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import {
  createColdPluginFixture,
  isColdPluginRuntimeLoaded,
} from "../plugins/test-helpers/cold-plugin-fixtures.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import { retireSessionControllerInput } from "../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";
import {
  forkableClaudeCliBackend,
  registerForkableCliBackend,
} from "./server.sessions.create.forks.test-support.js";
import {
  setupSessionCreateHandlerTestHarness,
  requireNonEmptyString,
  installSessionCatalog,
} from "./server.sessions.create.test-support.js";
import { gatewayConnect } from "./server/client-fixtures.test-support.js";
import type { GatewaySessionCommitResult } from "./session-create-service.types.js";
import { roleClient } from "./session-sharing.test-utils.js";
import { agentDiscoveryMock, testState, writeSessionStore } from "./test-helpers.js";
import { createClaudeCliRegistrationFixture } from "./test-helpers.plugin-registry.js";
import {
  createCompactedSessionFixture,
  sessionStoreEntry,
  directSessionReq,
  seedSessionTranscript,
  getGatewayConfigModule,
} from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir } = setupSessionCreateHandlerTestHarness();

test("sessions.create keeps ordinary dashboard chats independent of Home", async () => {
  const { storePath } = await createSessionStoreDir();
  testState.sessionConfig = undefined;
  testState.agentConfig = { model: { primary: "openai/current-model" } };
  const home = {
    ...sessionStoreEntry("sess-home"),
    providerOverride: "anthropic",
    modelOverride: "parent-model",
    modelOverrideSource: "user" as const,
  };
  await writeSessionStore({ entries: { "agent:main:main": home } });

  const created = await directSessionReq<{
    key?: string;
    entry?: { parentSessionKey?: string; spawnDepth?: number };
    resolved?: { modelProvider?: string; model?: string };
  }>("sessions.create", { agentId: "main" });

  expect(created.ok, JSON.stringify(created.error)).toBe(true);
  expect(created.payload?.key).toMatch(/^agent:main:dashboard:/);
  expect(created.payload?.entry?.parentSessionKey).toBeUndefined();
  expect(created.payload?.entry?.spawnDepth).toBe(0);
  const key = requireNonEmptyString(created.payload?.key, "created session key");
  const child = expectDefined(loadSessionEntry({ sessionKey: key, storePath }), "created session");
  expect(child.parentSessionKey).toBeUndefined();
  const { createModelSelectionState } = await import("../auto-reply/reply/model-selection.js");
  const cfg = getRuntimeConfig();
  const reply = await createModelSelectionState({
    cfg,
    agentId: "main",
    agentCfg: cfg.agents?.defaults,
    sessionEntry: child,
    sessionStore: { "agent:main:main": home },
    sessionKey: key,
    parentSessionKey: child.parentSessionKey,
    defaultProvider: "openai",
    defaultModel: "current-model",
    provider: "openai",
    model: "current-model",
    hasModelDirective: false,
  });
  expect(created.payload?.resolved).toMatchObject({
    modelProvider: "openai",
    model: "current-model",
  });
  expect({ provider: reply.provider, model: reply.model }).toEqual({
    provider: "openai",
    model: "current-model",
  });
});

test.each([
  {
    params: { agentId: "ops", parentSessionKey: "agent:main:missing" },
    message: "unknown parent session: agent:main:missing",
  },
  {
    params: {
      key: "main",
      parentSessionKey: "agent:main:main",
      emitCommandHooks: true,
      task: "hello after replacing parent",
    },
    message: "sessions.create key must differ from parentSessionKey",
  },
] as const)(
  "sessions.create rejects invalid child intent: $message",
  async ({ params, message }) => {
    await createSessionStoreDir();
    testState.agentsConfig = { ownership: "explicit", entries: { main: {}, ops: {} } };
    testState.agentConfig = { sessionStore: { agentId: "main" } };
    await writeSessionStore({ entries: { main: sessionStoreEntry("sess-parent-task") } });
    const created = await directSessionReq("sessions.create", { agentId: "main", ...params });
    expect(created).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST", message } });
  },
);

test("sessions.create forks the parent transcript into the new session", async () => {
  registerForkableCliBackend();
  const { dir, storePath } = await createSessionStoreDir();
  testState.sessionConfig = { scope: "per-sender" };
  const parent = await createCompactedSessionFixture(dir);
  const creator = roleClient("write", "transcript-fork-creator");
  const creatorProfileId = requireNonEmptyString(
    creator.authenticatedUserProfile?.profileId,
    "fork creator profile",
  );
  const projectRoot = path.join(dir, "qa-writer");
  await fs.mkdir(projectRoot);
  await writeSessionStore({
    entries: {
      main: sessionStoreEntry(parent.sessionId, {
        visibility: "draft",
        createdActor: { type: "human", source: "profile", id: creatorProfileId },
        sessionFile: parent.sessionFile,
        projectId: "qa-writer",
        spawnedCwd: projectRoot,
        sessionRoot: projectRoot,
        totalTokens: 123,
        totalTokensFresh: true,
        totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
        cliSessionBindings: {
          "claude-cli": { sessionId: "native-parent", resumeCheckpointId: "parent-checkpoint" },
        },
      }),
    },
  });
  await seedSessionTranscript({
    sessionId: parent.sessionId,
    sessionKey: "agent:main:main",
    storePath,
    messages: [
      { role: "user", content: "before compaction" },
      { role: "assistant", content: [{ type: "text", text: "working on it" }] },
    ],
  });

  const created = await directSessionReq<{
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
  }>(
    "sessions.create",
    {
      agentId: "main",
      parentSessionKey: "main",
      key: "agent:main:dashboard:fork-publication",
      fork: true,
    },
    { client: creator },
  );

  expect(created.ok, JSON.stringify(created.error)).toBe(true);
  expect(created.payload?.entry?.parentSessionKey).toBe("agent:main:main");
  expect(created.payload?.entry?.forkSource).toEqual({
    sessionKey: "agent:main:main",
    sessionId: parent.sessionId,
  });
  expect(created.payload?.entry?.forkedFromParent).toBe(true);
  expect(created.payload?.entry?.totalTokens).toBeUndefined();
  expect(created.payload?.entry?.totalTokensFresh).toBe(false);
  expect(created.payload?.sessionId).not.toBe(parent.sessionId);
  expect(created.payload?.entry).not.toHaveProperty("sessionFile");
  const readMessages = async (scope: {
    sessionFile?: string;
    sessionId: string;
    sessionKey: string;
    storePath: string;
  }) =>
    (await loadTranscriptEvents(scope))
      .filter((entry): entry is { type: "message"; message: unknown } => {
        return (
          entry !== null &&
          typeof entry === "object" &&
          "type" in entry &&
          entry.type === "message" &&
          "message" in entry
        );
      })
      .map((entry) => entry.message);
  const forkedSessionId = requireNonEmptyString(created.payload?.sessionId, "forked session id");
  expect(
    await readMessages({
      sessionId: forkedSessionId,
      sessionKey: created.payload?.key ?? "",
      storePath,
    }),
  ).toEqual(
    await readMessages({
      sessionId: parent.sessionId,
      sessionKey: "agent:main:main",
      storePath,
    }),
  );

  const key = requireNonEmptyString(created.payload?.key, "forked session key");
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
  expect(loadSessionEntry({ sessionKey: key, storePath })).not.toHaveProperty("forkedFromParent");
  const listed = await directSessionReq<{
    sessions?: Array<{
      key: string;
      forkedFromParent?: boolean;
    }>;
  }>("sessions.list", {}, { client: creator });
  expect(listed.ok, JSON.stringify(listed.error)).toBe(true);
  const listedFork = listed.payload?.sessions?.find((row) => row.key === key);
  expect(listedFork).toBeDefined();
  expect(listedFork?.forkedFromParent).toBe(true);
  const hidden = await directSessionReq<{ sessions: Array<{ key: string }> }>(
    "sessions.list",
    {},
    { client: roleClient("write", "transcript-fork-outsider") },
  );
  expect(hidden.ok, JSON.stringify(hidden.error)).toBe(true);
  expect(hidden.payload?.sessions.some((row) => row.key === key)).toBe(false);
  testState.sessionConfig = undefined;
});

async function seedSizedForkParent(dir: string, entry: Parameters<typeof sessionStoreEntry>[1]) {
  const parent = await createCompactedSessionFixture(dir);
  await writeSessionStore({
    entries: {
      main: sessionStoreEntry(parent.sessionId, {
        sessionFile: parent.sessionFile,
        totalTokensFresh: true,
        totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
        ...entry,
      }),
    },
  });
}

test.each<{
  name: string;
  model: string;
  provider: string;
  tokens: number;
  window?: number;
  limit?: string;
  nativeCatalog?: "missing" | "unknown";
  configuredTokens?: number;
}>([
  {
    name: "visible spawn with provider-scoped fallback",
    model: "unresolved-model",
    provider: "unresolved-provider",
    tokens: 200_000,
    window: undefined,
    limit: "200000/100000 tokens",
  },
  {
    name: "visible spawn with inherited large model",
    model: "gpt-large",
    provider: "openai",
    tokens: 391_869,
    window: 922_000,
    limit: undefined,
  },
  {
    name: "visible spawn with selected window clamping configured capacity",
    model: "gpt-selectable",
    provider: "openai",
    tokens: 300_000,
    window: 200_000,
    limit: "300000/200000 tokens",
  },
  {
    name: "explicit fork to a registered CLI provider",
    model: "cli-model",
    provider: "claude-cli",
    tokens: 150_000,
    limit: "150000/100000 tokens",
  },
  {
    name: "missing native capacity beside API inventory",
    model: "gpt-native",
    provider: "openai",
    tokens: 150_000,
    window: 1_000_000,
    nativeCatalog: "missing",
    limit: "150000/100000 tokens",
  },
  {
    name: "unknown native capacity beside warm API capacity",
    model: "gpt-native",
    provider: "openai",
    tokens: 150_000,
    window: 1_000_000,
    nativeCatalog: "unknown",
    limit: "150000/100000 tokens",
  },
  {
    name: "authored capacity for a native runtime",
    model: "gpt-native",
    provider: "openai",
    tokens: 150_000,
    window: 1_000_000,
    nativeCatalog: "unknown",
    configuredTokens: 200_000,
  },
])(
  "sessions.create enforces fork capacity: $name",
  async ({ model, provider, tokens, window, limit, nativeCatalog, configuredTokens }) => {
    const { dir } = await createSessionStoreDir();
    testState.sessionConfig = { scope: "per-sender" };
    resetContextWindowCacheForTest();
    onTestFinished(() => {
      resetContextWindowCacheForTest();
      agentDiscoveryMock.models = [];
      testState.sessionConfig = undefined;
    });
    const cli = provider === forkableClaudeCliBackend.id;
    if (cli) {
      registerForkableCliBackend();
    }
    const visibleSpawn = !cli && !nativeCatalog;
    const selectable = model === "gpt-selectable";
    if (!window) {
      replaceDiscoveredContextTokenCache(
        new Map([
          [model, 300_000],
          [providerContextTokenCacheKey("other-provider", model), 300_000],
        ]),
      );
    } else {
      agentDiscoveryMock.models = [
        {
          id: model,
          name: model,
          provider,
          ...(selectable
            ? {
                contextWindows: [
                  { id: "200k", label: "200K", contextWindow: 200_000 },
                  { id: "1m", label: "1M", contextWindow: 1_000_000 },
                ],
                contextWindowDefault: "1m",
              }
            : { contextWindow: window }),
        },
      ];
    }
    if (nativeCatalog) {
      if (!window) {
        throw new Error("native catalog fixture requires a context window");
      }
      replaceDiscoveredContextTokenCache(
        new Map([
          [model, window],
          [providerContextTokenCacheKey(provider, model), window],
        ]),
      );
      if (nativeCatalog === "unknown") {
        agentDiscoveryMock.models.push({
          id: model,
          name: model,
          provider,
          nativeRuntime: "codex",
        });
      }
    }
    const inherited = !window || model === "gpt-large" || Boolean(nativeCatalog);
    await seedSizedForkParent(dir, {
      totalTokens: tokens,
      ...(inherited ? { providerOverride: provider, modelOverride: model } : {}),
      ...(nativeCatalog ? { agentRuntimeOverride: "codex" } : {}),
      ...(!window ? { modelOverrideSource: "user" } : {}),
    });
    const cfg = {
      ...getRuntimeConfig(),
      models: {
        providers: {
          openai: { models: [{ id: model, contextTokens: configuredTokens ?? 1_000_000 }] },
        },
      },
    };
    const created = await directSessionReq(
      "sessions.create",
      {
        agentId: "main",
        parentSessionKey: "agent:main:main",
        fork: true,
        ...(visibleSpawn ? { spawnDepth: 1 } : {}),
        ...(!inherited ? { model: `${provider}/${model}` } : {}),
        ...(selectable ? { contextWindow: "200k" } : {}),
      },
      {
        ...(selectable || configuredTokens ? { context: { getRuntimeConfig: () => cfg } } : {}),
        client: visibleSpawn
          ? {
              connect: gatewayConnect(["operator.write"]),
              internal: {
                syntheticClient: true,
                sessionCreation: {
                  via: "spawn",
                  actor: { type: "agent", id: "main" },
                  requesterSessionKey: "agent:main:main",
                },
              },
            }
          : undefined,
      },
    );
    expect(created.ok, JSON.stringify(created.error)).toBe(limit === undefined);
    if (limit) {
      expect(created.error?.message).toContain(limit);
    }
  },
);

test.each([undefined, "last-completed"] as const)(
  "sessions.create forks an active parent only from a completed prefix: %s",
  async (forkFrom) => {
    const { storePath } = await createSessionStoreDir();
    testState.sessionConfig = { scope: "per-sender" };
    const parentSessionId = "sess-active-completed-fork-parent";
    await writeSessionStore({
      entries: {
        main: sessionStoreEntry(parentSessionId, {
          visibility: "draft",
          totalTokens: 200_000,
          totalTokensFresh: true,
          totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
        }),
      },
    });
    await seedSessionTranscript({
      sessionId: parentSessionId,
      sessionKey: "agent:main:main",
      storePath,
      messages: [
        { role: "user", content: "completed question" },
        {
          role: "assistant",
          content: [{ type: "text", text: "completed answer" }],
          stopReason: "stop",
        },
        { role: "user", content: "active question" },
        {
          role: "assistant",
          content: [{ type: "text", text: "active tool call" }],
          stopReason: "toolUse",
        },
      ],
    });
    const parentOperation = createReplyOperation({
      sessionKey: "agent:main:main",
      sessionId: parentSessionId,
      agentId: "main",
      resetTriggered: false,
      target: captureSessionTarget({
        storeScope: storePath,
        sessionKey: "agent:main:main",
        incarnation: parentSessionId,
        agentId: "main",
      }),
    });
    parentOperation.setPhase("running");
    try {
      const created = await directSessionReq<{ key: string; sessionId: string }>(
        "sessions.create",
        {
          parentSessionKey: "main",
          fork: true,
          forkFrom,
        },
      );

      if (!forkFrom) {
        expect(created).toMatchObject({
          ok: false,
          error: {
            code: "UNAVAILABLE",
            message: "Parent session main is still active; try again in a moment.",
          },
        });
        return;
      }
      expect(created.ok, JSON.stringify(created.error)).toBe(true);
      expect(
        loadSessionEntry({ sessionKey: created.payload?.key ?? "", storePath })?.visibility,
      ).toBe("draft");
      const messages = await loadTranscriptEvents({
        sessionId: created.payload?.sessionId ?? "",
        sessionKey: created.payload?.key ?? "",
        storePath,
      });
      expect(
        messages.flatMap((entry) =>
          entry &&
          typeof entry === "object" &&
          "type" in entry &&
          entry.type === "message" &&
          "message" in entry
            ? [entry.message]
            : [],
        ),
      ).toEqual([
        expect.objectContaining({ role: "user", content: "completed question" }),
        expect.objectContaining({ role: "assistant", stopReason: "stop" }),
      ]);
    } finally {
      parentOperation.complete();
      testState.sessionConfig = undefined;
    }
  },
);

type CreatedSession = Pick<
  Extract<GatewaySessionCommitResult, { ok: true }>,
  "key" | "entry" | "resolved"
> & { sessionId: string };

test.each(["cli", "enabled", "disabled"] as const)(
  "sessions.create resolves a catalog target server-side with a %s harness",
  async (harness) => {
    const { dir, storePath } = await createSessionStoreDir();
    testState.agentConfig = {
      model: { primary: "anthropic/claude-opus-4-8" },
      models: { "anthropic/claude-opus-4-8": { agentRuntime: { id: "missing-harness" } } },
    };
    agentDiscoveryMock.enabled = true;
    agentDiscoveryMock.models = [
      { id: "claude-opus-4-8", name: "Claude Opus 4.8", provider: "anthropic" },
    ];
    const agentRuntime = harness === "cli" ? "claude-cli" : "fixture-harness";
    let fixture: ReturnType<typeof createColdPluginFixture> | undefined;
    if (harness !== "cli") {
      const rootDir = await fs.mkdtemp(path.join(dir, "catalog-harness-"));
      fixture = createColdPluginFixture({
        rootDir,
        pluginId: "fixture-harness",
        manifest: { activation: { onAgentHarnesses: ["fixture-harness"] } },
      });
      const { writeConfigFile } = await getGatewayConfigModule();
      await writeConfigFile({
        plugins: {
          load: { paths: [rootDir] },
          entries: { "fixture-harness": { enabled: harness === "enabled" } },
        },
      });
    }
    const resolveCreateSession = vi.fn(() => ({
      model: "anthropic/claude-opus-4-8",
      agentRuntime,
    }));
    installSessionCatalog(
      resolveCreateSession,
      harness === "cli" ? createClaudeCliRegistrationFixture() : undefined,
    );
    testState.sessionConfig = { dmScope: "main" };
    await writeSessionStore({ entries: { main: sessionStoreEntry("sess-parent-catalog") } });

    try {
      const created = await directSessionReq<CreatedSession>("sessions.create", {
        agentId: "main",
        catalogId: "claude",
        ...(harness === "cli" ? { parentSessionKey: "main", emitCommandHooks: true } : {}),
      });

      if (fixture) {
        expect(isColdPluginRuntimeLoaded(fixture)).toBe(false);
      }
      if (harness === "disabled") {
        expect(created.ok).toBe(false);
        expect(created.error?.message).toContain('requires agent harness "fixture-harness"');
        expect(created.payload).toBeUndefined();
        return;
      }
      expect(created.ok, JSON.stringify(created.error)).toBe(true);
      expect(created.payload?.entry).toMatchObject({
        providerOverride: "anthropic",
        modelOverride: "claude-opus-4-8",
        agentRuntimeOverride: agentRuntime,
        modelSelectionLocked: true,
        pluginOwnerId: "anthropic",
      });
      expect(resolveCreateSession).toHaveBeenCalledWith({ agentId: "main" });
      expect(created.payload?.key).toMatch(/^agent:main:dashboard:/);
      if (harness === "cli") {
        expect(created.payload?.entry?.parentSessionKey).toBe("agent:main:main");
      }

      const patched = await directSessionReq("sessions.patch", {
        key: created.payload?.key,
        agentId: "main",
        model: "anthropic/claude-opus-4-8",
      });
      expect(patched.ok).toBe(false);
      expect(patched.error).toMatchObject({
        code: "INVALID_REQUEST",
        message: "Model selection is locked for this session.",
      });

      const deleted = await directSessionReq("sessions.delete", {
        key: created.payload?.key,
        agentId: "main",
        deleteTranscript: false,
      });
      expect(deleted.ok).toBe(true);
      expect(
        loadSessionEntry({
          agentId: "main",
          sessionKey: created.payload?.key ?? "",
          storePath,
        }),
      ).toBeUndefined();
    } finally {
      testState.agentConfig = undefined;
      testState.sessionConfig = undefined;
      setActivePluginRegistry(createEmptyPluginRegistry());
    }
  },
);

test("sessions.create rejects a catalog target with a caller key", async () => {
  const { storePath } = await createSessionStoreDir();
  testState.agentsConfig = { ownership: "explicit", entries: { main: {}, research: {} } };
  const existing = sessionStoreEntry("sess-existing-catalog-target", {
    providerOverride: "openai",
    modelOverride: "gpt-existing",
  });
  await writeSessionStore({ entries: { main: existing } });
  installSessionCatalog(() => ({
    model: "anthropic/claude-opus-4-8",
    agentRuntime: "claude-cli",
  }));
  try {
    const created = await directSessionReq("sessions.create", {
      catalogId: "claude",
      key: "main",
      agentId: "main",
    });
    expect(created).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST", message: "sessions.create catalogId cannot include key" },
    });
    expect(
      loadSessionEntry({ agentId: "main", sessionKey: "agent:main:main", storePath }),
    ).toMatchObject({
      sessionId: existing.sessionId,
      providerOverride: "openai",
      modelOverride: "gpt-existing",
    });
  } finally {
    testState.agentsConfig = undefined;
    setActivePluginRegistry(createEmptyPluginRegistry());
  }
});

test.each<{
  name: string;
  defaults: string;
  parent: Partial<SessionEntry>;
  inherited: Partial<SessionEntry>;
  absent: (keyof SessionEntry)[];
  resolved: CreatedSession["resolved"];
}>([
  {
    name: "explicit selection",
    defaults: "anthropic/current-model",
    parent: {
      providerOverride: "codex",
      modelOverride: "gpt-5.5",
      modelOverrideSource: "user",
      agentRuntimeOverride: "codex",
      modelProvider: "codex",
      model: "gpt-5.5",
      contextTokens: 272000,
      inputTokens: 12000,
      outputTokens: 340,
      totalTokens: 12340,
      totalTokensFresh: false,
      contextBudgetStatus: {
        schemaVersion: 1,
        source: "pre-prompt-estimate",
        updatedAt: 1,
        provider: "codex",
        model: "gpt-5.5",
        route: "compact_only",
        shouldCompact: true,
        estimatedPromptTokens: 250000,
        contextTokenBudget: 128000,
        promptBudgetBeforeReserve: 112000,
        reserveTokens: 16000,
        effectiveReserveTokens: 16000,
        remainingPromptBudgetTokens: 0,
        overflowTokens: 138000,
        toolResultReducibleChars: 5000,
        messageCount: 12,
        unwindowedMessageCount: 12,
      },
      thinkingLevel: "off",
      fastMode: "auto",
      traceLevel: "debug",
      authProfileOverride: "codex-oauth",
      authProfileOverrideSource: "user",
    },
    inherited: {
      providerOverride: "codex",
      modelOverride: "gpt-5.5",
      modelOverrideSource: "user",
      agentRuntimeOverride: "codex",
      thinkingLevel: "off",
      fastMode: "auto",
      traceLevel: "debug",
      authProfileOverride: "codex-oauth",
      authProfileOverrideSource: "user",
    },
    absent: [
      "modelProvider",
      "model",
      "contextTokens",
      "inputTokens",
      "outputTokens",
      "contextBudgetStatus",
    ],
    resolved: { modelProvider: "codex", model: "gpt-5.5" },
  },
  {
    name: "automatic fallback",
    defaults: "openai/gpt-primary",
    parent: {
      providerOverride: "google-vertex",
      modelOverride: "gemini-fallback",
      modelOverrideSource: "auto",
      modelOverrideFallbackOriginProvider: "openai",
      modelOverrideFallbackOriginModel: "gpt-primary",
      agentRuntimeOverride: "vertex-runtime",
      contextWindow: "1m",
      authProfileOverride: "google-vertex:fallback",
      authProfileOverrideSource: "auto",
      thinkingLevel: "high",
    },
    inherited: { contextWindow: "1m", thinkingLevel: "high" },
    absent: [
      "providerOverride",
      "modelOverride",
      "modelOverrideSource",
      "agentRuntimeOverride",
      "authProfileOverride",
      "authProfileOverrideSource",
    ],
    resolved: { modelProvider: "openai", model: "gpt-primary" },
  },
])(
  "sessions.create inherits only durable selection: $name",
  async ({ defaults, parent, inherited, absent, resolved }) => {
    const { storePath } = await createSessionStoreDir();
    testState.agentConfig = { model: { primary: defaults } };
    await writeSessionStore({ entries: { main: sessionStoreEntry("sess-parent", parent) } });
    const created = await directSessionReq<CreatedSession>("sessions.create", {
      agentId: "main",
      label: "Fresh Chat",
      parentSessionKey: "main",
    });
    expect(created.ok).toBe(true);
    expect(created.payload?.resolved).toEqual(resolved);
    const key = requireNonEmptyString(created.payload?.key, "created session key");
    const stored = loadSessionEntry({ agentId: "main", sessionKey: key, storePath });
    for (const entry of [created.payload?.entry, stored]) {
      expect(entry).toMatchObject({
        parentSessionKey: "agent:main:main",
        ...inherited,
        totalTokens: 0,
        totalTokensFresh: true,
        totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      });
      for (const field of absent) {
        expect(entry?.[field], field).toBeUndefined();
      }
    }
  },
);

test("sessions.create keeps explicit fork settings and validates the inherited model", async () => {
  const { storePath } = await createSessionStoreDir();
  testState.agentConfig = { model: { primary: "anthropic/claude-opus-5-6" } };
  agentDiscoveryMock.enabled = true;
  agentDiscoveryMock.models = [
    {
      id: "claude-opus-5-6",
      name: "Selectable model",
      provider: "anthropic",
      reasoning: true,
      contextWindows: [
        { id: "200k", label: "200K", contextWindow: 200_000 },
        { id: "1m", label: "1M", contextWindow: 1_000_000 },
      ],
      contextWindowDefault: "1m",
    },
    {
      id: "gpt-4.1",
      name: "Non-reasoning parent model",
      provider: "openai",
      reasoning: false,
      contextWindows: [{ id: "128k", label: "128K", contextWindow: 128_000 }],
      contextWindowDefault: "128k",
    },
  ];
  const parentKey = "agent:main:main";
  const pinnedParentKey = "agent:main:pinned-parent";
  const defaultParentKey = "agent:main:default-parent";
  const wideParentKey = "agent:main:wide-parent";
  const existingTargetKey = "agent:main:existing-target";
  const pinnedSelection = {
    providerOverride: "openai",
    modelOverride: "gpt-4.1",
    contextWindow: "128k",
    thinkingLevel: "off",
  };
  await writeSessionStore({
    entries: {
      [parentKey]: sessionStoreEntry("sess-parent", {
        contextWindow: "200k",
        thinkingLevel: "low",
      }),
      [pinnedParentKey]: sessionStoreEntry("sess-pinned-parent", pinnedSelection),
      [defaultParentKey]: sessionStoreEntry("sess-default-parent", {
        ...pinnedSelection,
        modelOverrideSource: "default",
        contextWindow: "200k",
        thinkingLevel: "low",
      }),
      [wideParentKey]: sessionStoreEntry("sess-wide-parent", { contextWindow: "1m" }),
      [existingTargetKey]: sessionStoreEntry("sess-existing-target", {
        modelProvider: "anthropic",
        model: "claude-opus-5-6",
        contextWindow: "200k",
        contextTokens: 200_000,
        contextTokensSource: "runtime",
        contextBudgetStatus: contextBudgetStatusFixture({
          provider: "anthropic",
          model: "claude-opus-5-6",
          sessionId: "sess-existing-target",
        }),
      }),
    },
  });
  for (const [sessionKey, sessionId] of [
    [parentKey, "sess-parent"],
    [pinnedParentKey, "sess-pinned-parent"],
    [defaultParentKey, "sess-default-parent"],
  ] as const) {
    await seedSessionTranscript({
      sessionId,
      sessionKey,
      storePath,
      messages: [
        { role: "assistant", content: [{ type: "text", text: "saved reply" }], stopReason: "stop" },
      ],
    });
  }

  for (const [patch, expected] of [
    [{ contextWindow: "1m" }, { contextWindow: "1m", thinkingLevel: "low" }],
    [{ thinkingLevel: "high" }, { contextWindow: "200k", thinkingLevel: "high" }],
    [{}, { contextWindow: "200k", thinkingLevel: "low" }],
  ] as const) {
    const created = await directSessionReq<CreatedSession>("sessions.create", {
      parentSessionKey: parentKey,
      fork: true,
      ...patch,
    });
    expect(created.ok, JSON.stringify(created.error)).toBe(true);
    const key = requireNonEmptyString(created.payload?.key, "created session key");
    expect(created.payload?.entry).toMatchObject(expected);
    expect(loadSessionEntry({ sessionKey: key, storePath })).toMatchObject(expected);
  }
  for (const [name, patch, message] of [
    ["thinking", { thinkingLevel: "high" }, /thinkingLevel.*(?:not supported|use off)/i],
    ["context", { contextWindow: "1m" }, /contextWindow/i],
  ] as const) {
    const key = `agent:main:rejected-fork-${name}`;
    const rejected = await directSessionReq("sessions.create", {
      key,
      parentSessionKey: pinnedParentKey,
      fork: true,
      ...patch,
    });
    expect(rejected.ok, JSON.stringify(rejected)).toBe(false);
    expect(rejected.error).toMatchObject({
      code: "INVALID_REQUEST",
      message: expect.stringMatching(message),
    });
    expect(loadSessionEntry({ sessionKey: key, storePath })).toBeUndefined();
  }
  const inheritedModel = await directSessionReq<CreatedSession>("sessions.create", {
    parentSessionKey: pinnedParentKey,
    fork: true,
    contextWindow: "128k",
  });
  expect(inheritedModel.ok, JSON.stringify(inheritedModel.error)).toBe(true);
  expect(inheritedModel.payload?.entry).toMatchObject(pinnedSelection);
  const inheritedKey = requireNonEmptyString(inheritedModel.payload?.key, "inherited model key");
  expect(loadSessionEntry({ sessionKey: inheritedKey, storePath })).toMatchObject(pinnedSelection);
  expect(loadSessionEntry({ sessionKey: pinnedParentKey, storePath })).toMatchObject(
    pinnedSelection,
  );
  expect(loadSessionEntry({ sessionKey: parentKey, storePath })).toMatchObject({
    contextWindow: "200k",
    thinkingLevel: "low",
  });

  expect(loadSessionEntry({ sessionKey: existingTargetKey, storePath })).toMatchObject({
    contextWindow: "200k",
    contextTokens: 200_000,
    contextTokensSource: "runtime",
  });
  const reused = await directSessionReq<CreatedSession>(
    "sessions.create",
    { key: existingTargetKey, parentSessionKey: wideParentKey, contextWindow: "1m" },
    {
      client: {
        connect: gatewayConnect(["operator.admin"]),
      },
    },
  );
  expect(reused.ok, JSON.stringify(reused.error)).toBe(true);
  expect(reused.payload?.entry.contextWindow).toBe("1m");
  const updated = loadSessionEntry({ sessionKey: existingTargetKey, storePath });
  for (const entry of [reused.payload?.entry, updated]) {
    expect
      .soft(entry?.contextTokens, "changed target must clear context accounting")
      .toBeUndefined();
    expect
      .soft(entry?.contextTokensSource, "changed target must clear context accounting")
      .toBeUndefined();
    expect
      .soft(entry?.contextBudgetStatus, "changed target must clear context accounting")
      .toBeUndefined();
  }
  const followingDefault = await directSessionReq<CreatedSession>("sessions.create", {
    parentSessionKey: defaultParentKey,
    fork: true,
    thinkingLevel: "high",
    contextWindow: "1m",
  });
  expect(
    followingDefault.ok,
    `default-following model must use its current default: ${JSON.stringify(followingDefault.error)}`,
  ).toBe(true);
  expect(followingDefault.payload).toMatchObject({
    entry: { modelOverrideSource: "default", thinkingLevel: "high", contextWindow: "1m" },
    resolved: { modelProvider: "anthropic", model: "claude-opus-5-6" },
  });
  const defaultKey = requireNonEmptyString(
    followingDefault.payload?.key,
    "default-following child key",
  );
  expect(loadSessionEntry({ sessionKey: defaultKey, storePath })).toMatchObject({
    modelOverrideSource: "default",
    thinkingLevel: "high",
    contextWindow: "1m",
  });
  expect(loadSessionEntry({ sessionKey: defaultParentKey, storePath })).toMatchObject({
    ...pinnedSelection,
    modelOverrideSource: "default",
    contextWindow: "200k",
    thinkingLevel: "low",
  });
});

test("sessions.create preserves write-scoped fresh selection but gates adopted rows", async () => {
  const { storePath } = await createSessionStoreDir();
  agentDiscoveryMock.enabled = true;
  agentDiscoveryMock.models = [
    {
      id: "gpt-test-a",
      name: "A",
      provider: "openai",
      contextWindows: [
        { id: "200k", label: "200K", contextWindow: 200_000 },
        { id: "1m", label: "1M", contextWindow: 1_000_000 },
      ],
      contextWindowDefault: "1m",
    },
    { id: "gpt-test-b", name: "B", provider: "openai" },
  ];
  testState.agentConfig = { subagents: { model: "openai/gpt-test-a" } };
  const writeClient = { connect: { scopes: ["operator.write"] } } as never;
  const adminClient = { connect: { scopes: ["operator.admin"] } } as never;
  const unscopedClient = { connect: {} } as never;
  const freshKey = "agent:main:dashboard:fresh-model";
  const existingKey = "agent:main:dashboard:existing-model";
  const existingProfileKey = "agent:main:dashboard:existing-profile-model";
  const existingSubagentKey = "agent:main:subagent:existing-model";
  await writeSessionStore({
    entries: {
      [existingKey]: sessionStoreEntry("sess-existing", {
        contextWindow: "200k",
        providerOverride: "openai",
        modelOverride: "gpt-test-a",
        thinkingLevel: "low",
        fastMode: false,
      }),
      [existingProfileKey]: sessionStoreEntry("sess-existing-profile", {
        providerOverride: "openai",
        modelOverride: "gpt-test-a",
        authProfileOverride: "work",
        authProfileOverrideSource: "user",
      }),
      [existingSubagentKey]: sessionStoreEntry("sess-existing-subagent"),
    },
  });

  const fresh = await directSessionReq<CreatedSession>(
    "sessions.create",
    { key: freshKey, model: "openai/gpt-test-a", fastMode: true },
    { client: writeClient },
  );
  expect(fresh.ok, JSON.stringify(fresh.error)).toBe(true);
  expect(fresh.payload?.entry).toMatchObject({
    providerOverride: "openai",
    modelOverride: "gpt-test-a",
    fastMode: true,
  });

  const sameSelection = await directSessionReq<CreatedSession>(
    "sessions.create",
    { key: existingKey, model: "openai/gpt-test-a", thinkingLevel: "low", fastMode: false },
    { client: writeClient },
  );
  expect(sameSelection.ok, JSON.stringify(sameSelection.error)).toBe(true);
  expect(sameSelection.payload?.entry).toMatchObject({
    providerOverride: "openai",
    modelOverride: "gpt-test-a",
    thinkingLevel: "low",
    fastMode: false,
  });

  const sameSubagentSelection = await directSessionReq<CreatedSession>(
    "sessions.create",
    { key: existingSubagentKey, model: "openai/gpt-test-a" },
    { client: writeClient },
  );
  expect(sameSubagentSelection.ok, JSON.stringify(sameSubagentSelection.error)).toBe(true);
  expect(sameSubagentSelection.payload?.entry).toMatchObject({
    providerOverride: "openai",
    modelOverride: "gpt-test-a",
  });

  const sameSelectionWithProfile = await directSessionReq<CreatedSession>(
    "sessions.create",
    { key: existingProfileKey, model: "openai/gpt-test-a" },
    { client: writeClient },
  );
  expect(sameSelectionWithProfile.ok, JSON.stringify(sameSelectionWithProfile.error)).toBe(true);
  expect(sameSelectionWithProfile.payload?.entry).toMatchObject({
    providerOverride: "openai",
    modelOverride: "gpt-test-a",
    authProfileOverride: "work",
  });

  const profileDenied = await directSessionReq(
    "sessions.create",
    { key: existingProfileKey, model: "openai/gpt-test-a@other" },
    { client: writeClient },
  );
  expect(profileDenied.ok).toBe(false);
  expect(profileDenied.error).toMatchObject({
    code: "FORBIDDEN",
    message: "missing scope: operator.admin",
  });

  const denied = await directSessionReq(
    "sessions.create",
    { key: existingKey, model: "openai/gpt-test-b" },
    { client: writeClient },
  );
  expect(denied.ok).toBe(false);
  expect(denied.error).toMatchObject({
    code: "FORBIDDEN",
    message: "missing scope: operator.admin",
  });

  const unscopedDenied = await directSessionReq(
    "sessions.create",
    { key: existingKey, model: "openai/gpt-test-b" },
    { client: unscopedClient },
  );
  expect(unscopedDenied.ok).toBe(false);
  expect(unscopedDenied.error).toMatchObject({
    code: "FORBIDDEN",
    message: "missing scope: operator.admin",
  });

  testState.agentConfig = {
    models: {
      "openai/gpt-test-b": { alias: "gpt-test-a" },
    },
  };
  const aliasDenied = await directSessionReq(
    "sessions.create",
    { key: existingKey, model: "gpt-test-a" },
    { client: writeClient },
  );
  expect(aliasDenied.ok).toBe(false);
  expect(aliasDenied.error).toMatchObject({
    code: "FORBIDDEN",
    message: "missing scope: operator.admin",
  });

  expect(loadSessionEntry({ sessionKey: existingKey, storePath })).toMatchObject({
    sessionId: "sess-existing",
    providerOverride: "openai",
    modelOverride: "gpt-test-a",
    thinkingLevel: "low",
  });
  expect(loadSessionEntry({ sessionKey: existingProfileKey, storePath })).toMatchObject({
    sessionId: "sess-existing-profile",
    providerOverride: "openai",
    modelOverride: "gpt-test-a",
    authProfileOverride: "work",
  });

  const thinkingDenied = await directSessionReq(
    "sessions.create",
    { key: existingKey, thinkingLevel: "high" },
    { client: writeClient },
  );
  expect(thinkingDenied.ok).toBe(false);
  expect(thinkingDenied.error).toMatchObject({
    code: "FORBIDDEN",
    message: "missing scope: operator.admin",
  });

  const fastModeDenied = await directSessionReq(
    "sessions.create",
    { key: existingKey, fastMode: true },
    { client: writeClient },
  );
  expect(fastModeDenied.ok).toBe(false);
  expect(fastModeDenied.error).toMatchObject({
    code: "FORBIDDEN",
    message: "missing scope: operator.admin",
  });

  const profile = prepareCandidateModelProfile({
    provider: "openai",
    modelId: "gpt-test-a",
    wireModelId: "gpt-test-a",
    runtime: "openclaw",
  });
  const queueSelection = (pathForStore: string) => {
    const queued: InternalFollowupRun = createQueueTestRun(
      { prompt: "queued" },
      {
        sessionKey: existingKey,
        sessionId: "sess-existing",
        agentId: "main",
        model: "gpt-test-a",
        thinkLevel: "low",
        config: getRuntimeConfig(),
        hasSessionModelOverride: true,
        modelOverrideSource: "user",
      },
    );
    queued.run.preparedModelProfile = profile;
    expect(
      enqueueFollowupRun(existingKey, queued, { mode: "followup" }, "none", undefined, false, {
        storePath: pathForStore,
      }),
    ).toBe(true);
    const input = expectDefined(queued.controllerInput, "queued selection");
    onTestFinished(async () => {
      retireSessionControllerInput(input);
      await input.settlement.promise;
    });
    return queued;
  };
  const foreign = queueSelection(path.join(path.dirname(storePath), "other", "sessions.json"));
  const primary = queueSelection(storePath);
  expect(primary.controllerInput?.mailbox).not.toBe(foreign.controllerInput?.mailbox);

  const admin = await directSessionReq<CreatedSession>(
    "sessions.create",
    { key: existingKey, model: "openai/gpt-test-b", thinkingLevel: "high", fastMode: true },
    { client: adminClient },
  );
  expect(admin.ok, JSON.stringify(admin.error)).toBe(true);
  expect(admin.payload?.entry).toMatchObject({
    providerOverride: "openai",
    modelOverride: "gpt-test-b",
    thinkingLevel: "high",
    fastMode: true,
  });
  expect(admin.payload?.entry?.contextWindow).toBeUndefined();
  expect(primary.run).toMatchObject({ model: "gpt-test-b", thinkLevel: "high" });
  expect(primary.run.preparedModelProfile).toBeUndefined();
  expect(foreign.run).toMatchObject({ model: "gpt-test-a", thinkLevel: "low" });
  expect(foreign.run.preparedModelProfile).toBe(profile);
  const stored = loadSessionEntry({ sessionKey: existingKey, storePath });
  expect(stored?.modelOverride).toBe("gpt-test-b");
  expect(stored?.contextWindow).toBeUndefined();
});
