import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { formatSqliteSessionFileMarker } from "../../config/sessions/legacy-sqlite-marker.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import {
  addSession,
  deleteSession,
  markExited,
  type ProcessSession,
} from "../bash-process-registry.js";
import { createProcessSessionFixture } from "../bash-process-registry.test-helpers.js";
import {
  configFor,
  createPlatformAuthRoute,
  modelDefinition,
} from "../model-auth.fixtures.test-support.js";
import { prepareParticipationTestRun } from "../participation-ceiling.test-support.js";
import { buildAgentRuntimePlan } from "../runtime-plan/build.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import {
  buildEmbeddedCompactionRuntimeContext,
  resolveCompactionContextTokenBudget,
  resolveCompactionHarnessRuntime,
  prepareEmbeddedCompactionThinking,
  resolveEmbeddedCompactionTarget,
} from "./compaction-runtime-context.js";
import { resolveCompactionRuntimeSelection } from "./compaction-runtime-preparation.js";
import { buildAfterTurnRuntimeContext } from "./run/attempt-prompt-helpers.js";
import { readCompactionAccountingRecorder } from "./run/compaction-accounting-bridge.js";
import { buildContextEngineCompactionSessionTarget } from "./run/session-bootstrap.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
type ContextInput = Parameters<typeof buildEmbeddedCompactionRuntimeContext>[0];
type TargetInput = Parameters<typeof resolveEmbeddedCompactionTarget>[0];
const openAI = {
  provider: "openai",
  modelId: "gpt-5.5",
  defaultProvider: "openai",
  defaultModel: "gpt-5.5",
};
const modelWithWindow = (contextWindow: number) =>
  ({ contextWindow }) as Parameters<typeof resolveCompactionContextTokenBudget>[0]["model"];

function finishProcesses(sessions: ProcessSession[]) {
  for (const session of sessions) {
    markExited(session, 0, null, "completed");
    deleteSession(session.id);
  }
}

function createContext(params: Omit<ContextInput, "workspaceDir"> = {}) {
  return buildEmbeddedCompactionRuntimeContext({
    workspaceDir: "/tmp/workspace",
    agentDir: "/tmp/agent",
    ...params,
  });
}
function checkTarget(params: TargetInput, provider: string, model: string, authProfileId?: string) {
  const result = resolveEmbeddedCompactionTarget({ ...openAI, ...params });
  expect({
    provider: result.provider,
    model: result.model,
    authProfileId: result.authProfileId,
  }).toEqual({ provider, model, authProfileId });
  return result;
}
function think(overrides: Partial<ProviderRuntimeModel> = {}) {
  return prepareEmbeddedCompactionThinking({
    agentRuntime: "openclaw",
    model: {
      ...makeProviderModelFixture({
        id: "demo-model",
        provider: "demo",
        api: "openai-responses",
        baseUrl: "https://example.test",
        reasoning: true,
      }),
      ...overrides,
    },
  });
}

describe("compaction runtime context", () => {
  it.each([
    [16_000, 3_000],
    [2_000, 2_000],
  ])(
    "caps requested %i by the authored native window despite a larger contextTokens cap",
    (requestedTokenBudget, expected) => {
      expect(
        resolveCompactionContextTokenBudget({
          config: configFor("custom", "https://models.example.test/v1", {
            models: [
              modelDefinition("tiny-model", {
                reasoning: false,
                contextWindow: 3_000,
                contextTokens: 16_000,
                maxTokens: 256,
              }),
            ],
          }),
          provider: "custom",
          modelId: "tiny-model",
          model: modelWithWindow(3_000),
          requestedTokenBudget,
        }),
      ).toBe(expected);
    },
  );

  it("defaults thinking to low", () => {
    expect(think().initial.agentCoreThinkingLevel).toBe("low");
  });

  it("revalidates provider-denied default thinking", () => {
    const { selection, initial, policy } = think({
      thinkingLevelMap: { minimal: null, low: null, medium: null },
    });
    expect(selection).toEqual({ requestedLevel: "low", level: "high", supported: false });
    expect(initial.providerThinkingLevel).toBe("high");
    expect(policy.canRetry("low")).toBe(false);
  });

  it("projects Ultra and retries from the same compaction model on each route", () => {
    const primary = think({
      compactionThinkingDefault: "ultra",
      compat: { thinkingLevels: ["low", "high"] },
    });
    const fallback = think({
      compactionThinkingDefault: "ultra",
      compat: { thinkingLevels: ["low"] },
    });
    expect(primary.selection.level).toBe("ultra");
    expect(primary.initial.agentCoreThinkingLevel).toBe("high");
    expect(fallback.initial.agentCoreThinkingLevel).toBe("low");
    expect(fallback.policy.canRetry("high")).toBe(false);
    expect(primary.policy.canRetry("high")).toBe(true);
  });

  it("preserves routing, sender authority and delegated tool allowlist", () => {
    const routing = {
      sessionKey: "agent:main:thread:1",
      pinnedWidgetAuthoring: true,
      messageChannel: "slack",
      messageProvider: "slack",
      chatType: "channel",
      agentAccountId: "acct-1",
      conversationRoutePeerId: "peer",
      currentChannelId: "C123",
      currentThreadTs: "thread-9",
      currentMessageId: "msg-42",
      authProfileId: "openai:p1",
      workspaceDir: "/tmp/workspace",
      bootstrapWorkspaceDir: "/tmp/agent-workspace",
      cwd: "/tmp/task-repo",
      requireWorkspaceOnly: true,
      agentDir: "/tmp/agent",
      config: {},
      senderIsOwner: true,
      senderId: "user-123",
      toolsAllow: ["read"],
    } satisfies ContextInput;
    expect(createContext({ ...routing, provider: "openai", modelId: "gpt-5.4" })).toMatchObject({
      ...routing,
      provider: "openai",
      model: "gpt-5.4",
    });
  });

  it("keeps scheduled and conversation restrictions through after-turn and recovery preparation", () => {
    const policy = {
      disableTools: true,
      scheduledToolPolicy: {
        version: 1,
        mode: "account",
        ownerSessionKey: "agent:main:whatsapp:group:team",
        ownerAccountId: "creator",
      },
      agentAccountId: "delivery",
      conversationToolPolicy: { deny: ["sessions_history"] },
      senderIsOwner: false,
      runtimePluginToolGrant: { pluginId: "fixture", toolNames: ["fixture_read"] },
    } satisfies Partial<ContextInput>;
    const sessionKey = "agent:main:cron:job:run:session";
    const afterTurn = buildAfterTurnRuntimeContext({
      workspaceDir: "workspace",
      agentDir: "agent",
      activeAgentId: "main",
      attempt: {
        ...policy,
        sessionId: "session",
        sessionKey,
        provider: "fixture",
        modelId: "chat",
      },
    });
    expect(afterTurn).toMatchObject(policy);
    for (const profile of ["full", "recovery"] as const) {
      expect(
        buildEmbeddedCompactionRuntimeContext(
          { ...policy, sessionKey, workspaceDir: "workspace" },
          profile,
        ),
      ).toMatchObject(policy);
    }
  });

  it("carries exact grants through after-turn context without changing literal names", () => {
    const exactToolGrant = { mode: "exact" as const, allow: ["read", "tts", "*"] };
    const context = buildAfterTurnRuntimeContext({
      workspaceDir: "workspace",
      agentDir: "agent",
      activeAgentId: "main",
      attempt: {
        sessionId: "after-turn-tools",
        sessionKey: "agent:main:after-turn-tools",
        provider: "fixture",
        modelId: "chat",
        toolsAllow: [],
        exactToolGrant,
      },
    });
    expect(context.toolsAllow).toBe(exactToolGrant);
  });

  it("includes only processes from the current session scope", () => {
    const scopeKey = "agent:main:compaction-runtime-context";
    const startedAt = Date.now() - 1_000;
    const active = createProcessSessionFixture({
      id: "compaction-runtime-active",
      command: "sleep 600",
      backgrounded: true,
      pid: 1234,
      startedAt,
    });
    const other = createProcessSessionFixture({
      id: "compaction-runtime-other",
      command: "sleep 600",
      backgrounded: true,
    });
    active.scopeKey = scopeKey;
    other.scopeKey = "agent:other";
    addSession(active);
    addSession(other);
    try {
      expect(createContext({ sessionKey: scopeKey }).activeProcessSessions).toEqual([
        {
          command: "sleep 600",
          cwd: "/tmp",
          name: "sleep 600",
          pid: 1234,
          runtimeMs: expect.any(Number),
          sessionId: active.id,
          startedAt,
          status: "running",
          tail: "",
          truncated: false,
        },
      ]);
      expect(createContext().activeProcessSessions).toBeUndefined();
    } finally {
      finishProcesses([active, other]);
    }
  });

  it("keeps the selected harness and model authoritative for locked sessions", () => {
    const params = { ...openAI, authProfileId: "openai:default", modelSelectionLocked: true };
    expect(createContext({ ...params, harnessRuntime: "codex" })).toMatchObject({
      agentHarnessId: "codex",
      modelSelectionLocked: true,
      provider: "openai",
      model: "gpt-5.5",
      authProfileId: "openai:default",
    });
  });

  it("forwards only target-matching prepared auth plans", () => {
    const runtimeAuthPlan = {
      providerForAuth: "openai",
      modelId: "gpt-5.5",
      authProfileProviderForAuth: "openai",
      forwardedAuthProfileId: "openai:work",
      forwardedAuthProfileSource: "user",
      modelRoute: createPlatformAuthRoute(),
    } as const;
    const matching = createContext({
      provider: "openai",
      modelId: "gpt-5.5",
      authProfileId: "openai:work",
      authProfileIdSource: "user",
      runtimeAuthPlan,
    });
    expect(matching.runtimeAuthPlan).toBe(runtimeAuthPlan);
    expect(matching.authProfileIdSource).toBe("user");
    expect(
      createContext({ provider: "openai", modelId: "gpt-5.4", runtimeAuthPlan }).runtimeAuthPlan,
    ).toBeUndefined();
  });

  it("resolves bound, then matching prepared, then configured harness ownership", () => {
    const preparedRuntimePlan = {
      resolvedRef: { provider: "openai", modelId: "gpt-5.5", harnessId: "codex" },
      auth: { providerForAuth: "openai", modelId: "gpt-5.5", authProfileProviderForAuth: "openai" },
    } as never;
    for (const [overrides, expected] of [
      [{ boundHarnessRuntime: "copilot" }, "copilot"],
      [{}, "codex"],
      [{ modelId: "gpt-5.4" }, "custom"],
    ] as const) {
      expect(
        resolveCompactionHarnessRuntime({
          preparedRuntimePlan,
          configuredHarnessRuntime: "custom",
          provider: "openai",
          modelId: "gpt-5.5",
          ...overrides,
        }),
      ).toBe(expected);
    }
  });

  it("keeps a CLI session's own runtime when it compacts on its own model", () => {
    const selection = resolveCompactionRuntimeSelection({
      provider: "cursor-cli",
      modelId: "auto",
      boundHarnessRuntime: "cursor-cli",
      allowPluginNormalization: false,
    });

    expect(selection.target.provider).toBe("cursor-cli");
    expect(selection.selectedHarnessRuntime).toBe("cursor-cli");
    expect(selection.boundHarnessRuntime).toBe("cursor-cli");
  });

  it.each([undefined, "openclaw"] as const)(
    "keeps the session model under harness %s",
    (harnessRuntime) => {
      const result = checkTarget(
        { harnessRuntime, authProfileId: "openai:default" },
        "openai",
        "gpt-5.5",
        "openai:default",
      );
      expect(result.nativeHarnessCompaction).toBeUndefined();
    },
  );

  it("leaves an unmapped legacy marker's key absent", async () => {
    const storePath = path.join(tempDirs.make("compaction-marker-"), "sessions.json");
    const sessionId = "legacy-unmapped-session";
    expect(
      await buildContextEngineCompactionSessionTarget({
        sessionFile: formatSqliteSessionFileMarker({ agentId: "main", sessionId, storePath }),
        sessionId,
      }),
    ).toEqual({ agentId: "main", sessionId, storePath });
  });
});

it.each([true, false])("preserves process scope and model policy (locked=%s)", async (locked) => {
  const scopedId = "after-turn-session";
  const sessions: ProcessSession[] = [];
  for (const [id, scopeKey, pid] of [
    [scopedId, "agent:main:session-123", 1234],
    ["after-turn-foreign", "agent:main", undefined],
  ] as const) {
    const session = createProcessSessionFixture({
      id,
      command: "sleep 600",
      backgrounded: true,
      pid,
    });
    session.scopeKey = scopeKey;
    addSession(session);
    sessions.push(session);
  }
  try {
    const runtimePlan = buildAgentRuntimePlan({
      provider: "openai",
      modelId: "gpt-5.5",
      workspaceDir: "/tmp/workspace",
      providerRuntimeHandle: {
        provider: "openai",
        modelId: "gpt-5.5",
        workspaceDir: "/tmp/workspace",
        prepared: true,
      },
      preparedAuthPlan: {
        providerForAuth: "openai",
        modelId: "gpt-5.5",
        authProfileProviderForAuth: "openai",
        forwardedAuthProfileId: "openai:p1",
        forwardedAuthProfileSource: "user",
      },
    });
    const context = buildAfterTurnRuntimeContext({
      workspaceDir: "/tmp/workspace",
      agentDir: "/tmp/agent",
      activeAgentId: "main",
      attempt: {
        admittedRunContext: await prepareParticipationTestRun({
          kind: "send",
          profileId: "guest",
          sessionKey: "agent:main:session-123",
          permission: "read-only",
        }).preparedRunAdmission.admit("embedded"),
        sessionId: "session-123",
        sessionKey: "agent:main:session-123",
        sandboxSessionKey: "global",
        sandboxAgentId: "main",
        provider: "openai",
        modelId: "gpt-5.5",
        thinkLevel: "low",
        trigger: "cron",
        inputProvenance: { kind: "external_user" },
        authProfileId: "openai:p1",
        authProfileIdSource: "user",
        modelSelectionLocked: locked,
        runtimePlan,
        config: {},
      },
    });
    expect(
      readCompactionAccountingRecorder(context)?.operatorAuthority?.participationCeiling
        ?.permission,
    ).toBe("read-only");
    expect(context).not.toHaveProperty("admittedRunContext");
    expect(context).not.toHaveProperty("participationCeiling");
    expect(context.activeProcessSessions).toHaveLength(1);
    expect(context).toMatchObject({
      activeProcessSessions: [{ sessionId: scopedId, command: "sleep 600", pid: 1234 }],
      transcriptStorage: { kind: "sqlite" },
      modelSelectionLocked: locked,
      sandboxSessionKey: "global",
      sandboxAgentId: "main",
      provider: "openai",
      model: "gpt-5.5",
      authProfileId: "openai:p1",
      modelCallUrgency: "background",
    });
    expect(context.runtimeAuthPlan).toBe(runtimePlan.auth);
  } finally {
    finishProcesses(sessions);
  }
});
