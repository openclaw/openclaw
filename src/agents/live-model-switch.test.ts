import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferredCore } from "../shared/deferred.js";
import * as mod from "./live-model-switch.js";

const state = vi.hoisted(() => ({
  resolveDefaultModelForAgentMock: vi.fn(),
  resolvePersistedSelectedModelRefMock: vi.fn(),
  loadSessionStoreMock: vi.fn(),
  resolveStorePathMock: vi.fn(),
  updateSessionStoreMock: vi.fn(),
}));

vi.mock("./model-selection.js", async () => {
  const actual =
    await vi.importActual<typeof import("./model-selection.js")>("./model-selection.js");
  return {
    normalizeStoredOverrideModel: actual.normalizeStoredOverrideModel,
    resolveDefaultModelForAgent: (...args: unknown[]) =>
      state.resolveDefaultModelForAgentMock(...args),
    resolvePersistedSelectedModelRef: (...args: unknown[]) =>
      state.resolvePersistedSelectedModelRefMock(...args),
  };
});

// mock-isolation: Model-selection cases use an in-memory store without opening SQLite writers.
vi.mock("../config/sessions/session-accessor.js", () => ({
  patchSessionEntryCore: (...args: unknown[]) => state.updateSessionStoreMock(...args),
}));

// mock-isolation: These policy cases supply persisted selections without starting read workers.
vi.mock("../config/sessions/session-entry-read-runtime.js", () => ({
  readSessionEntryReadOnlyInWorker: async (scope: { sessionKey: string }) => {
    const store = state.loadSessionStoreMock(scope) as Record<string, unknown> | undefined;
    return store?.[scope.sessionKey];
  },
}));

vi.mock("../config/sessions/paths.js", () => ({
  resolveSessionStorePathCore: (...args: unknown[]) => state.resolveStorePathMock(...args),
}));

const { resolvePersistedSelectedModelRef } =
  await vi.importActual<typeof import("./model-selection.js")>("./model-selection.js");

type ShouldSwitchParams = Parameters<typeof mod.shouldSwitchToLiveModel>[0];
const defaultModel = { provider: "anthropic", model: "claude-opus-4-6" };
const completionParams = {
  cfg: { session: { store: "/tmp/custom-store.json" } },
  sessionKey: "main",
  agentId: "reply",
};

function makeShouldSwitchParams(overrides: Partial<ShouldSwitchParams> = {}): ShouldSwitchParams {
  return {
    ...completionParams,
    defaultProvider: defaultModel.provider,
    defaultModel: defaultModel.model,
    currentProvider: defaultModel.provider,
    currentModel: defaultModel.model,
    ...overrides,
  };
}

function resolvePendingSelection(
  entry: Record<string, unknown>,
  overrides: Partial<ShouldSwitchParams> = {},
) {
  state.loadSessionStoreMock.mockReturnValue({
    main: { liveModelSwitchPending: true, ...entry },
  });
  return mod.shouldSwitchToLiveModel(makeShouldSwitchParams(overrides));
}

beforeEach(() => {
  state.resolveDefaultModelForAgentMock.mockReset().mockReturnValue(defaultModel);
  state.resolvePersistedSelectedModelRefMock
    .mockReset()
    .mockImplementation((params: Parameters<typeof resolvePersistedSelectedModelRef>[0]) =>
      resolvePersistedSelectedModelRef({
        ...params,
        allowManifestNormalization: false,
        allowPluginNormalization: false,
      }),
    );
  state.loadSessionStoreMock.mockReset().mockReturnValue({});
  state.resolveStorePathMock.mockReset().mockReturnValue("/tmp/session-store.json");
  state.updateSessionStoreMock
    .mockReset()
    .mockImplementation(
      async (
        scope: { sessionKey: string },
        updater: (
          entry: Record<string, unknown>,
        ) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null,
      ) => {
        const store: Record<string, Record<string, unknown>> = state.loadSessionStoreMock(scope);
        const entry = store?.[scope.sessionKey];
        if (!entry) {
          return null;
        }
        const next = await updater(entry);
        if (!next) {
          return entry;
        }
        for (const key of Object.keys(entry)) {
          delete entry[key];
        }
        Object.assign(entry, next);
        return entry;
      },
    );
});

it("strips duplicated provider prefixes from persisted overrides", async () => {
  expect(
    await resolvePendingSelection({
      providerOverride: "openai",
      modelOverride: "openai/gpt-5.4",
    }),
  ).toEqual({
    provider: "openai",
    model: "gpt-5.4",
    authProfileId: undefined,
    authProfileIdSource: undefined,
  });
});

it("carries the committed exact profile through a model-only live switch", async () => {
  const selection = await resolvePendingSelection({
    providerOverride: "openai",
    modelOverride: "gpt-5.5",
    authProfileOverride: "openai:delegated",
    authProfileOverrideSource: "user",
    authProfileOverrideRequired: true,
  });
  expect(selection).toMatchObject({ authProfileId: "openai:delegated", authProfileRequired: true });
});

it("treats auth-profile-source changes as no-op when no auth profile is selected", async () => {
  expect(
    await resolvePendingSelection(
      { providerOverride: "openai", modelOverride: "gpt-5.4" },
      {
        currentProvider: "openai",
        currentModel: "gpt-5.4",
        currentAuthProfileIdSource: "auto",
      },
    ),
  ).toBeUndefined();
});

it("treats auto auth profiles and default openclaw runtime as matching an unpinned model patch", async () => {
  const openClawEntry: Record<string, unknown> = {
    liveModelSwitchPending: true,
    providerOverride: "anthropic",
    modelOverride: "claude-sonnet-4-6",
  };
  state.loadSessionStoreMock.mockReturnValue({ main: openClawEntry });
  expect(
    await mod.shouldSwitchToLiveModel(
      makeShouldSwitchParams({
        currentProvider: "anthropic",
        currentModel: "claude-sonnet-4-6",
        currentAgentRuntimeOverride: "openclaw",
        currentAuthProfileId: "anthropic:auto-1",
        currentAuthProfileIdSource: "auto",
      }),
    ),
  ).toBeUndefined();
  await state.updateSessionStoreMock.mock.results[0]?.value;
  expect(openClawEntry.liveModelSwitchPending).toBeUndefined();

  const openAiEntry: Record<string, unknown> = {
    liveModelSwitchPending: true,
    providerOverride: "openai",
    modelOverride: "gpt-5.4",
  };
  state.loadSessionStoreMock.mockReturnValue({ main: openAiEntry });
  expect(
    await mod.shouldSwitchToLiveModel(
      makeShouldSwitchParams({
        currentProvider: "openai",
        currentModel: "gpt-5.4",
        currentAuthProfileId: "openai:auto-1",
        currentAuthProfileIdSource: "auto",
      }),
    ),
  ).toBeUndefined();
  await state.updateSessionStoreMock.mock.results[1]?.value;
  expect(openAiEntry.liveModelSwitchPending).toBeUndefined();
});

it("treats same-profile user-vs-auto source delta as already applied", async () => {
  expect(
    await resolvePendingSelection(
      {
        providerOverride: "openai",
        modelOverride: "gpt-5.4",
        authProfileOverride: "openai:work",
        authProfileOverrideSource: "user",
      },
      {
        currentProvider: "openai",
        currentModel: "gpt-5.4",
        currentAuthProfileId: "openai:work",
        currentAuthProfileIdSource: "auto",
      },
    ),
  ).toBeUndefined();
});

it("still switches when a user-pinned auth profile changes or a user lock is cleared", async () => {
  expect(
    await resolvePendingSelection(
      {
        providerOverride: "openai",
        modelOverride: "gpt-5.4",
        authProfileOverride: "openai:work",
        authProfileOverrideSource: "user",
      },
      {
        currentProvider: "openai",
        currentModel: "gpt-5.4",
        currentAuthProfileId: "openai:personal",
        currentAuthProfileIdSource: "auto",
      },
    ),
  ).toEqual({
    provider: "openai",
    model: "gpt-5.4",
    authProfileId: "openai:work",
    authProfileIdSource: "user",
  });

  expect(
    await resolvePendingSelection(
      {
        providerOverride: "openai",
        modelOverride: "gpt-5.4",
      },
      {
        currentProvider: "openai",
        currentModel: "gpt-5.4",
        currentAuthProfileId: "openai:work",
        currentAuthProfileIdSource: "user",
      },
    ),
  ).toEqual({
    provider: "openai",
    model: "gpt-5.4",
    authProfileId: undefined,
    authProfileIdSource: undefined,
  });
});

it("still switches between openclaw and codex when the effective runtime differs", async () => {
  expect(
    await resolvePendingSelection(
      {
        providerOverride: "openai",
        modelOverride: "gpt-5.4",
        agentRuntimeOverride: "openclaw",
      },
      {
        currentProvider: "openai",
        currentModel: "gpt-5.4",
        currentAgentRuntime: "codex",
      },
    ),
  ).toEqual({
    provider: "openai",
    model: "gpt-5.4",
    agentRuntimeOverride: "openclaw",
    authProfileId: undefined,
    authProfileIdSource: undefined,
  });

  expect(
    await resolvePendingSelection(
      {
        providerOverride: "anthropic",
        modelOverride: "claude-sonnet-4-6",
      },
      {
        cfg: {
          ...completionParams.cfg,
          agents: {
            defaults: {
              models: {
                "anthropic/claude-sonnet-4-6": { agentRuntime: { id: "codex" } },
              },
            },
          },
        },
        currentProvider: "anthropic",
        currentModel: "claude-sonnet-4-6",
        currentAgentRuntimeOverride: "openclaw",
      },
    ),
  ).toEqual({
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    authProfileId: undefined,
    authProfileIdSource: undefined,
  });

  expect(
    await resolvePendingSelection(
      {
        providerOverride: "openai",
        modelOverride: "gpt-5.4",
      },
      {
        cfg: {
          ...completionParams.cfg,
          agents: {
            defaults: {
              models: {
                "openai/gpt-5.4": { agentRuntime: { id: "openclaw" } },
              },
            },
          },
        },
        currentProvider: "openai",
        currentModel: "gpt-5.4",
        currentAgentRuntimeOverride: "openclaw",
      },
    ),
  ).toBeUndefined();

  expect(
    await resolvePendingSelection(
      {
        providerOverride: "openai",
        modelOverride: "gpt-5.4",
      },
      {
        cfg: {
          ...completionParams.cfg,
          agents: {
            defaults: {
              models: {
                "openai/gpt-5.4": { agentRuntime: { id: "codex" } },
              },
            },
          },
        },
        currentProvider: "openai",
        currentModel: "gpt-5.4",
        currentAgentRuntimeOverride: "openclaw",
      },
    ),
  ).toEqual({
    provider: "openai",
    model: "gpt-5.4",
    authProfileId: undefined,
    authProfileIdSource: undefined,
  });
});

it("returns undefined when sessionKey is missing", async () => {
  expect(
    await mod.shouldSwitchToLiveModel(makeShouldSwitchParams({ sessionKey: undefined })),
  ).toBeUndefined();
});
it("resolves the owning agent's default from the session key", () => {
  const reducer = mod.prepareLiveModelSwitchAfterRun({
    cfg: completionParams.cfg,
    sessionKey: "agent:owner:main",
    entry: { sessionId: "session", updatedAt: 1, liveModelSwitchPending: true },
    providerUsed: defaultModel.provider,
    modelUsed: defaultModel.model,
  });
  expect(reducer?.clearPending).toBe(true);
  expect(state.resolveDefaultModelForAgentMock).toHaveBeenCalledWith({
    cfg: completionParams.cfg,
    agentId: "owner",
  });
  expect(state.resolveStorePathMock).not.toHaveBeenCalled();
});

describe.each(["already-applied", "accepted"] as const)(
  "queued live-model clear after %s selection",
  (mode) => {
    it.each([
      { field: "provider", newer: { providerOverride: "other-provider" } },
      { field: "model", newer: { modelOverride: "gpt-5.5" } },
      { field: "runtime", newer: { agentRuntimeOverride: "codex" } },
      { field: "auth profile", newer: { authProfileOverride: "profile-b" } },
      { field: "auth source", newer: { authProfileOverrideSource: "auto" } },
    ])("preserves a newer $field request", async ({ newer }) => {
      const sessionEntry = {
        liveModelSwitchPending: true,
        providerOverride: "openai",
        modelOverride: "gpt-5.4",
        agentRuntimeOverride: "openclaw",
        authProfileOverride: "profile-a",
        authProfileOverrideSource: "user",
      };
      state.loadSessionStoreMock.mockReturnValue({ main: sessionEntry });
      const applyPatch = state.updateSessionStoreMock.getMockImplementation();
      if (!applyPatch) {
        throw new Error("Session patch fixture is unavailable");
      }
      const gate = createDeferredCore();
      state.updateSessionStoreMock.mockImplementationOnce(async (...args: unknown[]) => {
        await gate.promise;
        return applyPatch(...args);
      });
      const params = makeShouldSwitchParams({
        currentProvider: "openai",
        currentModel: mode === "accepted" ? "gpt-5.5" : "gpt-5.4",
        currentAgentRuntimeOverride: "openclaw",
        currentAuthProfileId: "profile-a",
        currentAuthProfileIdSource: "user",
      });
      let pendingClear: Promise<void> | undefined;
      try {
        const selection = await mod.shouldSwitchToLiveModel(params);
        if (mode === "accepted") {
          if (!selection) {
            throw new Error("Expected a pending live model selection");
          }
          pendingClear = mod.clearLiveModelSwitchPending({
            ...params,
            expectedSelection: selection,
          });
        } else {
          expect(selection).toBeUndefined();
        }
        expect(state.updateSessionStoreMock).toHaveBeenCalledTimes(1);
        Object.assign(sessionEntry, newer);
      } finally {
        gate.resolve();
        await (pendingClear ?? state.updateSessionStoreMock.mock.results[0]?.value);
      }
      expect(sessionEntry).toMatchObject({ liveModelSwitchPending: true, ...newer });
    });
  },
);

it("clearLiveModelSwitchPending is a no-op when sessionKey is missing", async () => {
  await mod.clearLiveModelSwitchPending({
    ...makeShouldSwitchParams(),
    sessionKey: undefined,
    expectedSelection: defaultModel,
  });
  expect(state.updateSessionStoreMock).not.toHaveBeenCalled();
});
