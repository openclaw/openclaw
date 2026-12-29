import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { beforeAll, describe, expect, it } from "vitest";
import openrouterPlugin from "./index.js";

let provider: Awaited<ReturnType<typeof registerSingleProviderPlugin>>;

beforeAll(async () => {
  provider = await registerSingleProviderPlugin(openrouterPlugin);
});

function classifyOpenRouterFailure(errorMessage: string, providerId?: string, status?: number) {
  return provider.classifyFailoverReason?.({ provider: providerId, errorMessage, status });
}

describe("OpenRouter failover classification", () => {
  it.each([
    ["Key limit exceeded", "billing"],
    ["HTTP 401: 401 Key limit reached (monthly limit)", "billing"],
    ["Key limit hit", "billing"],
    [
      "HTTP 403: 403 API key budget limit exceeded (monthly limit). Contact your org admin.",
      "billing",
    ],
    ["API key budget limit reached", "billing"],
    ["API key budget limit hit", "billing"],
    ["Provider returned error", "timeout"],
    [
      "404 No endpoints found matching your data policy (Free model publication). Configure: https://openrouter.ai/settings/privacy",
      "route_unavailable",
    ],
    ["404 No endpoints found for example/missing.", undefined],
  ] as const)("maps %s to %s", (errorMessage, expected) => {
    expect(classifyOpenRouterFailure(errorMessage, "openrouter")).toBe(expected);
  });

  it("recognizes documented spending budgets without treating other 403s as billing", () => {
    for (const limitSource of [
      "openrouter_guardrail_budget",
      "openrouter_workspace_budget",
      "openrouter_key_limit",
    ]) {
      const error = {
        code: 403,
        message: "Request rejected",
        metadata: { limit_source: limitSource },
      };
      for (const body of [error, { error }]) {
        const text = JSON.stringify(body);
        expect(classifyOpenRouterFailure(text, "openrouter", 403)).toBe("billing");
        for (const status of [401, 402, 408, 410, 429, undefined]) {
          expect(classifyOpenRouterFailure(text, "openrouter", status)).toBeUndefined();
        }
        expect(classifyOpenRouterFailure(text, "custom-openrouter", 403)).toBeUndefined();
      }
    }
    for (const message of [
      "Budget limit exceeded (daily limit). Contact your org admin.",
      "403 Org member budget limit exceeded (weekly limit). Contact your org admin. $52.00 of $50.00 used; resets 2026-10-12T00:00:00.000Z.",
      "Workspace monthly budget of $500.00 exceeded. Contact your org admin.",
      "Workspace lifetime budget of $500.00 exceeded. Contact your org admin.",
    ]) {
      expect(classifyOpenRouterFailure(message, "openrouter", 403)).toBe("billing");
    }
    for (const message of [
      "Invalid API key",
      "Request blocked: prompt injection patterns detected",
      "The token budget is exceeded",
      '{"error":{"metadata":{"limit_source":"openrouter_workspace_budget"}',
      JSON.stringify({
        error: {
          message: "Forbidden",
          metadata: {
            limit_source: "openrouter_in_flight_budget",
            remedy_hint: "Budget limit exceeded (daily limit).",
          },
        },
      }),
      JSON.stringify({
        message: "Permission denied",
        detail: "Workspace monthly budget of $500.00 exceeded.",
      }),
    ]) {
      expect(classifyOpenRouterFailure(message, "openrouter", 403)).toBeUndefined();
    }
  });

  it("classifies a content filter block without treating key failures the same way", () => {
    const blocked = "Request blocked by content filter: [BLOCKED]";
    const copy = (errorMessage: string, providerId = "openrouter", status = 403) =>
      provider.formatUserFacingError?.({ provider: providerId, errorMessage, status });
    for (const errorMessage of [
      `403 ${blocked}`,
      JSON.stringify({ code: 403, message: blocked, metadata: { provider_name: null } }),
      JSON.stringify({ error: { code: 403, message: blocked } }),
      `403: ${JSON.stringify({ error: { code: 403, message: blocked } })}`,
    ]) {
      expect(classifyOpenRouterFailure(errorMessage, "openrouter", 403)).toBe("format");
      expect(classifyOpenRouterFailure(errorMessage, "openrouter", 401)).toBeUndefined();
      expect(classifyOpenRouterFailure(errorMessage, "custom-openrouter", 403)).toBeUndefined();
      expect(copy(errorMessage)).toMatch(/content filter blocked text.*\/new/);
    }
    const budget = {
      code: 403,
      message: blocked,
      metadata: { limit_source: "openrouter_key_limit" },
    };
    for (const errorMessage of [
      JSON.stringify(budget),
      `403: ${JSON.stringify({ error: budget })}`,
    ]) {
      expect(classifyOpenRouterFailure(errorMessage, "openrouter", 403)).toBe("billing");
      expect(copy(errorMessage)).toBeUndefined();
    }
    expect(copy(`403 ${blocked}`, "custom-openrouter")).toBeUndefined();
    expect(copy(`401 ${blocked}`, "openrouter", 401)).toBeUndefined();
    for (const errorMessage of [
      "403 Invalid API key",
      `403: ${JSON.stringify({ error: { code: 403, message: "Invalid API key" } })}`,
      `403 User not found. ${blocked}`,
    ]) {
      expect(classifyOpenRouterFailure(errorMessage, "openrouter", 403)).toBeUndefined();
      expect(copy(errorMessage)).toBeUndefined();
    }
  });

  it.each([undefined, "anthropic", "custom-openrouter"])(
    "does not apply OpenRouter policy to provider %s",
    (providerId) => {
      expect(classifyOpenRouterFailure("Key limit exceeded", providerId)).toBeUndefined();
      expect(classifyOpenRouterFailure("Provider returned error", providerId)).toBeUndefined();
    },
  );
});
