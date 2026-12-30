import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as providerRoutes from "../../plugins/provider-model-routes.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { clearRuntimeAuthProfileStoreSnapshot } from "../auth-profiles.js";
import { registerAgentHarness } from "../harness/registry.js";
import * as prepareAuth from "../runtime-plan/prepare-auth.js";
import { prepareCompactionHarnessAuth } from "./compaction-runtime-preparation.js";

let state: OpenClawTestState;
let snapshot: ReturnType<typeof captureActivePluginRegistrySnapshot>;

beforeEach(async () => {
  state = await createOpenClawTestState({ prefix: "openclaw-compaction-shared-login-" });
  snapshot = captureActivePluginRegistrySnapshot();
  setActivePluginRegistry(createEmptyPluginRegistry());
  vi.spyOn(providerRoutes, "resolveProviderModelRoutes").mockReturnValue({
    kind: "routes",
    routes: [
      {
        api: "openai-completions",
        baseUrl: "https://shared.example.test/v1",
        authRequirement: "api-key",
        requestTransportOverrides: "none",
        runtimePolicy: { compatibleIds: ["openclaw", "native-test"] },
      },
    ],
  });
  registerAgentHarness({
    id: "native-test",
    label: "Native test",
    authBootstrap: "harness",
    modelCatalogProviderIds: ["native-test", "shared"],
    autoSelection: { providerIds: ["native-test"] },
    supports: ({ modelProvider }) => ({
      supported:
        modelProvider?.runtimePolicy?.compatibleIds?.includes("native-test") === true &&
        modelProvider.preparedAuth?.source !== "profile" &&
        modelProvider.preparedAuth?.source !== "direct",
    }),
    runAttempt: async () => {
      throw new Error("Compaction preparation must not run a turn");
    },
  });
});

afterEach(async () => {
  clearRuntimeAuthProfileStoreSnapshot(state.agentDir());
  restoreActivePluginRegistrySnapshot(snapshot);
  vi.restoreAllMocks();
  await state.cleanup();
});

it.each([
  ["auto", "implicit"],
  ["user", "refused"],
] as const)(
  "uses the shared native login for compaction unless the account is pinned (%s)",
  async (authProfileIdSource, expected) => {
    const prepared = await prepareCompactionHarnessAuth({
      config: {},
      provider: "shared",
      modelId: "shared-model",
      agentDir: state.agentDir(),
      workspaceDir: state.workspaceDir,
      authProfileId: "shared:key",
      authProfileIdSource,
      runtimePolicyAgentId: "main",
      agentHarnessRuntimeOverride: "native-test",
    }).catch((error: unknown) => ({ ok: false as const, error }));
    const outcome = prepared.ok
      ? `${prepared.selectedPreparedHarness.id}:${prepared.runtimeAuthPreparation.attempts[0]?.kind}`
      : "refused";
    expect(outcome).toBe(expected === "implicit" ? "native-test:implicit" : expected);
  },
);

it("keeps normal credential preparation when the provider does not approve the shared route", async () => {
  vi.mocked(providerRoutes.resolveProviderModelRoutes).mockReturnValue({
    kind: "routes",
    routes: [
      {
        api: "openai-completions",
        baseUrl: "https://shared.example.test/v1",
        authRequirement: "api-key",
        requestTransportOverrides: "none",
      },
    ],
  });
  setActivePluginRegistry(createEmptyPluginRegistry());
  registerAgentHarness({
    id: "native-test",
    label: "Native test",
    authBootstrap: "harness",
    modelCatalogProviderIds: ["native-test", "shared"],
    autoSelection: { providerIds: ["native-test"] },
    supports: ({ modelProvider }) => ({
      supported:
        modelProvider?.preparedAuth?.source !== "profile" &&
        modelProvider?.preparedAuth?.source !== "direct",
    }),
    runAttempt: async () => {
      throw new Error("Compaction preparation must not run a turn");
    },
  });
  const normal = vi.spyOn(prepareAuth, "prepareAgentRuntimeAuth");
  await prepareCompactionHarnessAuth({
    config: {},
    provider: "shared",
    modelId: "shared-model",
    agentDir: state.agentDir(),
    workspaceDir: state.workspaceDir,
    runtimePolicyAgentId: "main",
    agentHarnessRuntimeOverride: "native-test",
  }).catch(() => undefined);
  expect(normal).toHaveBeenCalled();
});
