import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it } from "vitest";
import plugin from "./index.js";

it.each([
  "Input token length too long",
  '400 {"error":{"type":"invalid_request_error","message":"Input token length too long"}}',
  "INPUT TOKEN LENGTH TOO LONG",
])("recognizes the documented input context refusal: %s", async (errorMessage) => {
  const provider = await registerSingleProviderPlugin(plugin);
  expect(provider.matchesContextOverflowError?.({ provider: "moonshot", errorMessage })).toBe(true);
});

it.each([
  "Token quota is insufficient",
  "Organization-level TPM limit reached",
  "max_tokens exceeds the allowed output size",
  "Request format error, missing required parameter, or invalid parameter type",
])("leaves unrelated refusals unchanged: %s", async (errorMessage) => {
  const provider = await registerSingleProviderPlugin(plugin);
  expect(provider.matchesContextOverflowError?.({ provider: "moonshot", errorMessage })).toBe(
    false,
  );
});
