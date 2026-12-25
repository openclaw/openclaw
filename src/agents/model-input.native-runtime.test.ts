import { expect, it } from "vitest";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import { resolveAttemptProviderInput } from "./model-input.js";

const route = {
  api: "openai-chatgpt-responses" as const,
  baseUrl: "https://chatgpt.com/backend-api/codex",
};
const model = {
  id: "fixture-audio",
  provider: "openai",
  ...route,
  input: ["text" as const, "image" as const],
};

function resolve(input: ModelCatalogEntry["input"], accountAudio?: boolean) {
  const native: ModelCatalogEntry = {
    id: model.id,
    name: model.id,
    provider: "openai",
    nativeRuntime: "codex",
    input,
  };
  const snapshot: ModelCatalogSnapshot = {
    entries: [native],
    routeVariants: [native],
    ...(accountAudio === undefined
      ? {}
      : {
          providerOutcomes: [
            {
              provider: "openai",
              profileId: "openai:test",
              status: "ready" as const,
              modelAudioInput: { ...route, byModel: { [model.id]: accountAudio } },
            },
          ],
        }),
  };
  return resolveAttemptProviderInput(
    model,
    {},
    snapshot,
    undefined,
    "openai:test",
    undefined,
    "codex",
  )?.includes("audio");
}

it("uses audio support listed by the native runtime when the account catalog has no answer", () => {
  expect(resolve(["text", "image", "audio"])).toBe(true);
  expect(resolve(["text", "image"])).not.toBe(true);
});

it("keeps an account's explicit audio denial over the native listing", () => {
  expect(resolve(["text", "image", "audio"], false)).not.toBe(true);
});
