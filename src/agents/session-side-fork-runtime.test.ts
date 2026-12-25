import { expect, it, vi } from "vitest";
import { createPluginMetadataSnapshot } from "../config/plugin-auto-enable.test-helpers.js";
import type { SessionEntry } from "../config/sessions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createEmptyPreparedModelRuntimeFixture } from "./embedded-agent-runner/model.fixture.test-support.js";
import { AuthStorage } from "./sessions/auth-storage.js";
import { ModelRegistry } from "./sessions/model-registry.js";

const authSelectionCalls = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const stopAfterAuthSelection = vi.hoisted(() => new Error("stop after auth selection"));
const useRealAuthSelection = vi.hoisted(() => ({ current: false }));

vi.mock("./harness/session-runtime-ownership.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness/session-runtime-ownership.js")>()),
  readSessionRuntimeOwnershipAsync: async () => undefined,
}));
vi.mock("./embedded-agent-runner/model.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./embedded-agent-runner/model.js")>()),
  resolveModelAsync: async (provider: string, id: string) => ({
    model: { provider, id, api: "openai-completions", baseUrl: "" },
  }),
}));
vi.mock("./auth-profiles/session-override.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles/session-override.js")>();
  return {
    ...actual,
    resolveSessionAuthSelection: async (
      params: Parameters<typeof actual.resolveSessionAuthSelection>[0],
    ) => {
      if (useRealAuthSelection.current) {
        return await actual.resolveSessionAuthSelection(params);
      }
      authSelectionCalls.push(params);
      throw stopAfterAuthSelection;
    },
  };
});

const { resolveRuntimeModel } = await import("./session-side-fork-runtime.js");

const emptyRuntime = (agentDir: string, config: OpenClawConfig) =>
  createEmptyPreparedModelRuntimeFixture({
    agentDir,
    config,
    metadataSnapshot: createPluginMetadataSnapshot({
      config,
      manifestRegistry: { plugins: [], diagnostics: [] },
    }),
    createStores: () => {
      const authStorage = AuthStorage.inMemory();
      return {
        authStorage,
        modelRegistry: ModelRegistry.create(authStorage, "unused:models.json", {
          config,
          modelsJsonContents: null,
          includePluginCatalogs: false,
        }),
      };
    },
  });

it("reads the parent session's auth selection without handing over its store", async () => {
  const sessionKey = "agent:main:dashboard:btw-auth";
  const sessionEntry: SessionEntry = {
    sessionId: "parent",
    updatedAt: 1,
    authProfileOverride: "fixture:subscription",
    authProfileOverrideSource: "auto",
  };
  const config = {};
  const preparedModelRuntime = emptyRuntime("/tmp/btw-auth/agent", config);
  const callerSessionState = {
    sessionStore: { [sessionKey]: sessionEntry },
    storePath: "/tmp/btw-auth/sessions.sqlite",
  };

  await expect(
    resolveRuntimeModel({
      provider: "fixture",
      model: "model",
      agentId: "main",
      sessionEntry,
      sessionKey,
      isNewSession: false,
      preparedModelRuntime,
      ...callerSessionState,
    }),
  ).rejects.toBe(stopAfterAuthSelection);

  expect(authSelectionCalls).toHaveLength(1);
  expect(authSelectionCalls[0]).toMatchObject({ sessionEntry, sessionKey });
  expect(authSelectionCalls[0]).not.toHaveProperty("sessionStore");
  expect(authSelectionCalls[0]).not.toHaveProperty("storePath");
});

const resolvePinned = async (pin: string, entry: Partial<SessionEntry> = {}) => {
  useRealAuthSelection.current = true;
  try {
    return await withOpenClawTestState({ layout: "state-only" }, async (state) => {
      const config: OpenClawConfig = {
        agents: {
          defaults: { models: { "anthropic/model": { agentRuntime: { id: "claude-cli" } } } },
        },
      };
      return await resolveRuntimeModel({
        provider: "anthropic",
        model: "model",
        agentId: "main",
        sessionEntry: {
          sessionId: "parent",
          updatedAt: 1,
          authProfileOverride: pin,
          authProfileOverrideSource: "user",
          ...entry,
        },
        sessionKey: "agent:main:main",
        isNewSession: false,
        preparedModelRuntime: emptyRuntime(state.agentDir(), config),
      });
    });
  } finally {
    useRealAuthSelection.current = false;
  }
};

it("accepts a pin on the Claude CLI native login without a stored credential", async () => {
  await expect(resolvePinned("anthropic:claude-cli")).resolves.toMatchObject({
    authProfileId: "anthropic:claude-cli",
    authProfileIdSource: "user",
  });
});

it.each([
  { name: "a missing pin", pin: "anthropic:missing", entry: {} },
  {
    name: "a native pin after the chat moved to the direct API",
    pin: "anthropic:claude-cli",
    entry: { agentRuntimeOverride: "openclaw" },
  },
])("still refuses $name", async ({ pin, entry }) => {
  await expect(resolvePinned(pin, entry)).rejects.toMatchObject({
    code: "selected_auth_profile_unavailable",
  });
});
