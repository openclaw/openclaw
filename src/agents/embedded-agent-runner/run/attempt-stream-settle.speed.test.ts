import { describe, expect, it } from "vitest";
import type { ProviderRuntimePluginHandle } from "../../../plugins/provider-hook-runtime.js";
import { testModel } from "../../sessions/agent-session-loop-correctness.test-support.js";
import { withPreparedEmbeddedAttemptTransport } from "./attempt-stream-settle.test-support.js";

describe("embedded attempt speed fallback", () => {
  it.each([
    [["default", "priority"], true],
    [["default"], false],
    [["default", "priority", "ultrafast"], "ultrafast"],
  ])("sends Ultrafast to a route with tiers %j as %s", async (tiers, expected) => {
    const runtimeHandle: ProviderRuntimePluginHandle = {
      provider: "openai",
      plugin: { id: "openai", label: "OpenAI", auth: [] },
    };
    await withPreparedEmbeddedAttemptTransport(
      {
        label: "speed-fallback",
        model: {
          ...testModel,
          provider: "openai",
          id: "speed-fixture",
          api: "openai-responses" as const,
          baseUrl: "https://api.openai.com/v1",
          compat: { supportedServiceTiers: tiers },
        },
        runtimeHandle,
        attemptOverrides: { fastMode: "ultrafast" },
      },
      async ({ transport }) => {
        expect(transport.effectiveExtraParams.fastMode).toBe(expected);
      },
    );
  });
});
