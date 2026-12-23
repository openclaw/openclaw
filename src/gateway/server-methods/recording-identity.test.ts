import assert from "node:assert/strict";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { recordingMatchesAttempt } from "../../agents/model-input.js";
import { makeProviderModelFixture } from "../../agents/test-helpers/provider-model-fixture.js";
import { createTestPluginApi } from "../../plugin-sdk/plugin-test-api.js";
import { createPluginRuntimeMock } from "../../plugin-sdk/plugin-test-runtime.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { readRecordingDestination } from "../../sessions/user-turn-transcript-admission.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import {
  createModelsListTestContext,
  modelAuthStore,
  requestModelsList,
} from "./models-list-result.openai-routes.test-support.js";

const profileId = "openai:chat";
const model = makeProviderModelFixture<"openai-chatgpt-responses">({
  id: "fixture-voice",
  name: "Voice",
  provider: "openai",
  api: "openai-chatgpt-responses" as const,
  baseUrl: "https://chatgpt.com/backend-api/codex",
});
function login(user: number, workspace: number, generation = 1) {
  const claims = Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": {
        chatgpt_user_id: `user-${user}`,
        chatgpt_account_id: `workspace-${workspace}`,
      },
    }),
  ).toString("base64url");
  return modelAuthStore({
    [profileId]: {
      type: "oauth",
      provider: "openai",
      access: `fixture.${claims}.${generation}`,
      refresh: `fixture-${generation}`,
      expires: Date.now() + 3600000,
    },
  });
}
async function catalog() {
  const registry = createEmptyPluginRegistry();
  const { default: codex } = await loadBundledPluginFacade<{
    default: { register(api: ReturnType<typeof createTestPluginApi>): void };
  }>({ pluginId: "codex", artifactBasename: "index.js" });
  const appServer = { transport: "websocket", url: "ws://localhost:7100" };
  codex.register(
    createTestPluginApi({
      id: "codex",
      runtime: createPluginRuntimeMock(),
      pluginConfig: { appServer },
      registerAgentHarness(harness) {
        registry.agentHarnesses.push({ pluginId: "codex", source: "test", harness });
      },
    }),
  );
  const cfg = {
    plugins: { entries: { codex: { config: { appServer } } } },
    gateway: { controlUi: { experimental: { audioRecordings: true } } },
    agents: {
      defaults: {
        model: `openai/${model.id}`,
        models: { [`openai/${model.id}`]: { agentRuntime: { id: "codex" } } },
      },
    },
  };
  return async (preparedAuthStore: ReturnType<typeof login>) => {
    const context = createModelsListTestContext({
      cfg,
      catalog: [{ ...model, input: ["text", "audio"] }],
      catalogComplete: true,
      pluginRegistry: registry,
      preparedAuthStore,
    });
    const response = await requestModelsList(context, {
      agentId: "main",
      view: "configured",
      includeDetails: true,
      recordingTarget: { provider: "openai", model: model.id, agentRuntime: "codex" },
    });
    const result = response.mock.calls[0]?.[1];
    expect(result).toMatchObject({
      models: expect.arrayContaining([
        expect.objectContaining({
          id: model.id,
          available: true,
          input: expect.arrayContaining(["audio"]),
        }),
      ]),
      recording: { supported: true, revision: expect.any(String) },
    });
    assert(
      isRecord(result) &&
        isRecord(result.recording) &&
        typeof result.recording.revision === "string",
    );
    return result.recording.revision;
  };
}

it("binds a recording to its ChatGPT user and workspace, not the access token", async () => {
  const list = await catalog();
  const revision = await list(login(1, 1));
  const recorder = createUserTurnTranscriptRecorder({
    target: () => undefined,
    message: {
      role: "user",
      content: "listen",
      timestamp: 1,
      __openclaw: { chatSendRuntime: { recordingRevision: revision } },
    },
  });
  const rotated = login(1, 1, 2);
  const replaced = login(2, 1);
  const switched = login(1, 2);
  expect(await list(rotated)).toBe(revision);
  expect.soft(await list(replaced)).not.toBe(revision);
  expect.soft(await list(switched)).not.toBe(revision);
  for (const submitted of [false, true]) {
    if (submitted) {
      recorder.markSentToProvider?.();
    }
    const recording = readRecordingDestination(recorder);
    assert(recording && recording.submitted === submitted);
    const matches = (authProfileStore: ReturnType<typeof login>) =>
      recordingMatchesAttempt(
        recording,
        {
          provider: model.provider,
          modelId: model.id,
          model,
          authProfileStore,
          authProfileId: profileId,
        },
        "main",
        "codex",
      );
    expect(await matches(rotated)).toBe(true);
    expect.soft(await matches(replaced)).toBe(false);
    expect.soft(await matches(switched)).toBe(false);
  }
});
