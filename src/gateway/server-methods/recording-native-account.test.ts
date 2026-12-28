import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { expect, it, vi } from "vitest";
import {
  nativeRuntimeRejectsAudio,
  resolveAttemptProviderInput,
} from "../../agents/model-input.js";
import { nativeModelCatalogEntry } from "../../agents/native-owned-model.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  createModelsListTestContext,
  modelAuthStore,
  requestModelsList,
} from "./models-list-result.openai-routes.test-support.js";

const work = "openai:work";
const backup = "openai:backup";
const user = "fixture-user";
const workspace = "fixture-workspace";
const route = {
  api: "openai-chatgpt-responses" as const,
  baseUrl: "https://chatgpt.com/backend-api/codex",
};
const model = {
  id: "fixture-voice",
  name: "Voice",
  provider: "openai",
  ...route,
  input: ["text" as const, "audio" as const],
};
function login(who: string, where: string) {
  const payload = Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_user_id: who, chatgpt_account_id: where },
    }),
  ).toString("base64url");
  return {
    type: "oauth" as const,
    provider: "openai",
    access: `fixture.${payload}.rotated`,
    refresh: "synthetic",
    expires: Date.now() + 3600000,
  };
}

it.each([
  ["same login under another profile", backup, user, workspace, false],
  ["different user in the same workspace", backup, "another-user", workspace, true],
  ["same user in another workspace", backup, user, "another-workspace", true],
  ["reassigned discovery profile", work, "another-user", workspace, true],
  ["missing user claim", backup, "", workspace, false],
] as const)(
  "scopes native recording restrictions: %s",
  async (_label, selected, who, where, supported) => {
    const authStore = modelAuthStore({
      [work]: login("replacement", workspace),
      [selected]: login(who, where),
    });
    const registry = createEmptyPluginRegistry();
    registry.agentHarnesses.push({
      pluginId: "codex",
      source: "test",
      harness: {
        id: "codex",
        label: "Codex",
        supports: () => ({ supported: true }),
        runAttempt: vi.fn(),
      },
    });
    const native = {
      id: model.id,
      name: model.name,
      provider: model.provider,
      nativeRuntime: "codex",
      input: ["text" as const],
      [Symbol.for("openclaw.internal.native-catalog-profile.v1")]: work,
      [Symbol.for("openclaw.internal.native-catalog-account.v1")]: sha256Hex(
        JSON.stringify([user, workspace]),
      ),
    };
    const providerOutcomes = [
      {
        provider: model.provider,
        profileId: selected,
        status: "ready" as const,
        listedModelIds: [model.id],
        modelAudioInput: { ...route, byModel: { [model.id]: true } },
      },
    ];
    const ctx = createModelsListTestContext({
      cfg: {
        auth: { order: { openai: [selected] } },
        gateway: { controlUi: { experimental: { audioRecordings: true } } },
        agents: {
          defaults: {
            model: `openai/${model.id}`,
            models: { [`openai/${model.id}`]: { agentRuntime: { id: "codex" } } },
          },
        },
      },
      catalog: [model, native],
      catalogDiagnostics: { providerOutcomes },
      catalogComplete: true,
      pluginRegistry: registry,
      preparedAuthStore: authStore,
    });
    const response = await requestModelsList(ctx, {
      agentId: "main",
      view: "configured",
      includeDetails: true,
      recordingTarget: { provider: "openai", model: model.id, agentRuntime: "codex" },
    });
    const result = response.mock.calls[0]?.[1];
    expect(result).toMatchObject({
      recording: { supported },
      models: expect.arrayContaining([
        expect.objectContaining({
          id: model.id,
          available: true,
          input: supported
            ? expect.arrayContaining(["audio"])
            : expect.not.arrayContaining(["audio"]),
        }),
      ]),
    });
    for (const attached of [false, true]) {
      const input = resolveAttemptProviderInput(
        { ...model, input: ["text"], ...(attached ? { [nativeModelCatalogEntry]: native } : {}) },
        ctx.getRuntimeConfig(),
        { entries: [model], routeVariants: attached ? [model] : [native, model], providerOutcomes },
        undefined,
        selected,
        undefined,
        "codex",
        { authStore },
      );
      expect(input?.includes("audio") ?? false).toBe(supported);
    }
  },
);

it("applies an owned key's recording restriction to its alias, not a different key", () => {
  const profile = (key: string) => ({ type: "api_key" as const, provider: "openai", key });
  const authStore = modelAuthStore({
    [work]: profile("one"),
    [backup]: profile("one"),
    "openai:other": profile("two"),
  });
  const row = {
    ...model,
    api: "openai-responses" as const,
    baseUrl: "https://api.openai.com/v1",
    nativeRuntime: "codex",
    input: ["text" as const],
    [Symbol.for("openclaw.internal.native-catalog-profile.v1")]: work,
  };
  expect(
    [work, backup, "openai:other"].map((id) =>
      nativeRuntimeRejectsAudio(row, row, id, { authStore }),
    ),
  ).toEqual([true, true, false]);
});
