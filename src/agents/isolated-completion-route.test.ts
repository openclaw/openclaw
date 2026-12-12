import { beforeEach, expect, it, vi } from "vitest";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createOAuthRefreshCredential } from "./auth-profiles/credential-fixtures.test-support.js";
import type { AgentHarness, AgentHarnessIsolatedCompletionParamsV2 } from "./harness/types.js";
import {
  isolatedAssistant,
  isolatedCompletionMocks as mocks,
  runIsolatedCompletion,
  preparedModelRuntime,
  registerIsolatedHarness,
  isolatedRequest,
  resetIsolatedCompletionTestState,
} from "./isolated-completion.test-support.js";
import type * as RuntimeAuth from "./runtime-plan/prepare-auth.js";

const nativeCatalog = vi.hoisted(() => ({ load: vi.fn() }));
// mock-isolation: Native model/list rows come from the fixture, never a Codex app-server.
vi.mock("./prepared-model-catalog.js", () => ({
  getPublishedPreparedModelCatalogOwnerSnapshot: () => ({
    loadNativeModelCatalog: nativeCatalog.load,
  }),
}));

// The shared fixture must register mocks before other runtime modules load.
const { resolveIsolatedCompletionRuntime, resolveIsolatedCompletionAuthorizationOwner } =
  await import("./isolated-completion-route.js");

beforeEach(resetIsolatedCompletionTestState);

it.each([false, true])(
  "uses the admitted subscription route regardless of catalog order (reversed=%s)",
  async (reversed) => {
    // The shared fixture installs runtime mocks before the real planner is loaded.
    const { prepareAgentRuntimeAuth } = await vi.importActual<typeof RuntimeAuth>(
      "./runtime-plan/prepare-auth.js",
    );
    const platform = {
      provider: "openai",
      id: "gpt-test",
      name: "Test",
      api: "openai-responses" as const,
      baseUrl: "https://api.openai.com/v1",
    };
    const subscription = {
      ...platform,
      api: "openai-chatgpt-responses" as const,
      baseUrl: "https://chatgpt.com/backend-api/codex",
    };
    const snapshot = {
      entries: [platform],
      routeVariants: reversed ? [subscription, platform] : [platform, subscription],
    };
    Object.assign(preparedModelRuntime, { modelCatalog: snapshot });
    mocks.resolveModelAsync
      .mockResolvedValue({ model: subscription })
      .mockResolvedValueOnce({ model: platform });
    const store = {
      version: 1 as const,
      profiles: { "openai:subscription": createOAuthRefreshCredential() },
    };
    mocks.ensureAuthProfileStore.mockReturnValue(store);
    mocks.prepareAgentRuntimeAuth.mockImplementation(prepareAgentRuntimeAuth);
    const dispatch = vi.fn(async (_params: AgentHarnessIsolatedCompletionParamsV2) => ({
      assistant: isolatedAssistant([{ type: "text", text: "Subscription result" }]),
    }));
    registerIsolatedHarness({
      authBootstrap: "harness",
      runIsolatedCompletionV2: dispatch,
      resolveIsolatedCompletionRuntime: ({ authorizationOwner }) =>
        authorizationOwner === "harness" ? "self" : "openclaw",
    });
    expect(
      await resolveIsolatedCompletionRuntime({
        ...isolatedRequest(),
        preparedAuth: {
          snapshot,
          preparedAuthStore: store,
          metadataSnapshot: createPluginMetadataSnapshotFixture(),
        },
      }),
    ).toMatchObject({ kind: "harness", id: "codex" });

    await expect(runIsolatedCompletion(isolatedRequest())).resolves.toMatchObject({
      text: "Subscription result",
      owner: { kind: "harness", id: "codex" },
    });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
      authorization: {
        owner: "harness",
        plan: {
          forwardedAuthProfileId: "openai:subscription",
          modelRoute: { authRequirement: "subscription" },
        },
      },
    });
    await expect(
      runIsolatedCompletion({ ...isolatedRequest(), authProfileId: "openai:missing" }),
    ).rejects.toThrow('Selected auth profile "openai:missing" is unavailable.');
    expect(dispatch).toHaveBeenCalledOnce();
  },
);

it("retains OAuth ownership on an API destination without converting the grant to an API key", () => {
  const plan = {
    providerForAuth: "openai",
    authProfileProviderForAuth: "openai",
    harnessAuthProvider: "openai",
    modelRoute: {
      provider: "openai",
      modelId: "gpt-test",
      api: "openai-responses" as const,
      baseUrl: "https://api.openai.com/v1",
      authRequirement: "api-key" as const,
      requestTransportOverrides: "none" as const,
    },
  };
  expect(
    resolveIsolatedCompletionAuthorizationOwner({
      ...plan,
      selectedAuthMode: "oauth",
      selectedAuthFlow: "chatgpt-token-sharing",
    }),
  ).toBe("harness");
  expect(
    resolveIsolatedCompletionAuthorizationOwner({ ...plan, selectedAuthMode: "api-key" }),
  ).toBe("host");
});

it("serves an implicit Codex completion on OpenClaw only when Codex does not list the model", async () => {
  nativeCatalog.load.mockResolvedValue({
    entries: [{ provider: "openai", id: "gpt-5.5", name: "GPT-5.5", nativeRuntime: "codex" }],
    routeVariants: [],
  });
  const harness: AgentHarness = {
    id: "codex",
    label: "Codex",
    supports: () => ({ supported: true }),
    runAttempt: vi.fn(),
    loadModelCatalog: vi.fn(),
    runIsolatedCompletionV2: vi.fn(),
  };
  mocks.resolveAgentHarnessSelectionDecision.mockImplementation(
    ({ agentHarnessRuntimeOverride }) =>
      agentHarnessRuntimeOverride === "openclaw"
        ? {
            policy: { runtime: "openclaw", runtimeSource: "model" },
            selectedHarnessId: "openclaw",
            selectedReason: "forced_openclaw",
            candidates: [],
            builtIn: true,
          }
        : {
            policy: {
              runtime: "codex",
              runtimeSource: agentHarnessRuntimeOverride ? "model" : "implicit",
            },
            selectedHarnessId: "codex",
            selectedReason: "forced_plugin",
            candidates: [],
            builtIn: false,
            harness,
            ownerPluginId: "codex",
          },
  );
  const route = (model: string, agentHarnessRuntimeOverride?: string) =>
    resolveIsolatedCompletionRuntime({
      config: {},
      provider: "openai",
      model,
      ...(agentHarnessRuntimeOverride ? { agentHarnessRuntimeOverride } : {}),
    });

  await expect(route("gpt-5.4-mini")).resolves.toEqual({ id: "openclaw", kind: "api" });
  await expect(route("gpt-5.5")).resolves.toMatchObject({ id: "codex", kind: "harness" });
  await expect(route("gpt-5.4-mini", "codex")).resolves.toMatchObject({
    id: "codex",
    kind: "harness",
  });
});
