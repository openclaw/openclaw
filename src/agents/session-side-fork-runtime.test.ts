import { expect, it, vi } from "vitest";
import { createPluginMetadataSnapshot } from "../config/plugin-auto-enable.test-helpers.js";
import type { SessionEntry } from "../config/sessions.js";
import { createEmptyPreparedModelRuntimeFixture } from "./embedded-agent-runner/model.fixture.test-support.js";
import { AuthStorage } from "./sessions/auth-storage.js";
import { ModelRegistry } from "./sessions/model-registry.js";

const authSelectionCalls = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const stopAfterAuthSelection = vi.hoisted(() => new Error("stop after auth selection"));

vi.mock("./harness/session-runtime-ownership.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness/session-runtime-ownership.js")>()),
  readSessionRuntimeOwnershipAsync: async () => undefined,
}));
vi.mock("./embedded-agent-runner/model.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./embedded-agent-runner/model.js")>()),
  resolveModelAsync: async () => ({
    model: { provider: "fixture", id: "model", api: "openai-completions", baseUrl: "" },
  }),
}));
vi.mock("./auth-profiles/session-override.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/session-override.js")>()),
  resolveSessionAuthSelection: async (params: Record<string, unknown>) => {
    authSelectionCalls.push(params);
    throw stopAfterAuthSelection;
  },
}));

const { resolveRuntimeModel } = await import("./session-side-fork-runtime.js");

it("reads the parent session's auth selection without handing over its store", async () => {
  const sessionKey = "agent:main:dashboard:btw-auth";
  const sessionEntry: SessionEntry = {
    sessionId: "parent",
    updatedAt: 1,
    authProfileOverride: "fixture:subscription",
    authProfileOverrideSource: "auto",
  };
  const config = {};
  const preparedModelRuntime = createEmptyPreparedModelRuntimeFixture({
    agentDir: "/tmp/btw-auth/agent",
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
