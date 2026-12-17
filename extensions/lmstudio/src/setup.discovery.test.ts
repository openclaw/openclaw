import {
  createNonExitingRuntimeEnv,
  createQueuedWizardPrompter,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, expect, it, vi } from "vitest";
import {
  configureLmstudioNonInteractive,
  detectAppGuidedLmstudioAvailability,
  promptAndConfigureLmstudioInteractive,
} from "./setup.js";

const baseUrl = "http://fixture.invalid/v1";
afterEach(() => vi.unstubAllGlobals());

it.each([
  ["HTML", "<html>Sign in</html>"],
  ["OpenAI list", JSON.stringify({ object: "list", data: [{ id: "x" }] })],
  ["non-object rows", JSON.stringify({ models: [null, 42] })],
  ["unusable model keys", JSON.stringify({ models: [{}, { type: "llm", key: 5 }] })],
])("setup identifies a server returning %s instead of an LM Studio list", async (_name, body) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body)),
  );
  const guidance = [
    `The server at ${baseUrl} answered, but not with an LM Studio model list.`,
    "Use the base URL of an LM Studio server that serves /api/v1/models, then re-run setup.",
  ].join("\n");
  await expect(
    configureLmstudioNonInteractive({
      authChoice: "lmstudio",
      config: {},
      baseConfig: {},
      opts: { customBaseUrl: baseUrl, customModelId: "x" },
      runtime: createNonExitingRuntimeEnv(),
      resolveApiKey: async () => null,
      toApiKeyCredential: () => null,
    }),
  ).rejects.toThrow(guidance);

  const { prompter } = createQueuedWizardPrompter({ textValues: [baseUrl, ""] });
  const note = vi.spyOn(prompter, "note");
  const confirm = vi.spyOn(prompter, "confirm");
  await expect(
    promptAndConfigureLmstudioInteractive({ config: {}, prompter, isRemote: true }),
  ).rejects.toThrow("Unexpected LM Studio model list");
  expect(note).toHaveBeenCalledWith(guidance, "LM Studio");
  expect(confirm).not.toHaveBeenCalled();
});

it.each([
  ["HTML", "<html>Sign in</html>", 200, false],
  ["OpenAI list", JSON.stringify({ data: [] }), 200, false],
  ["non-object rows", JSON.stringify({ models: [null] }), 200, false],
  ["empty LM Studio list", JSON.stringify({ models: [] }), 200, true],
  ["missing native model endpoint", "Not Found", 404, false],
  ["authentication required", "Unauthorized", 401, true],
  ["access forbidden", "Forbidden", 403, true],
  ["temporarily unavailable", "Service Unavailable", 503, true],
])("guided availability handles %s", async (_name, body, status, available) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body, { status })),
  );
  await expect(
    detectAppGuidedLmstudioAvailability({
      config: { models: { providers: { lmstudio: { baseUrl, models: [] } } } },
      env: {},
    }),
  ).resolves.toBe(available);
});

it("keeps a valid empty list distinct from an invalid model list", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ models: [] })),
  );
  await expect(
    configureLmstudioNonInteractive({
      authChoice: "lmstudio",
      config: {},
      baseConfig: {},
      opts: { customBaseUrl: baseUrl, customModelId: "x" },
      runtime: createNonExitingRuntimeEnv(),
      resolveApiKey: async () => null,
      toApiKeyCredential: () => null,
    }),
  ).rejects.toThrow(`No loaded LM Studio LLM models were found at ${baseUrl}.`);
});
