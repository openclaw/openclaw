import { expect, it, vi } from "vitest";
import {
  anthropicModel,
  registerParityHostLifecycle,
} from "../provider-transport-parity.test-support.js";
import * as unicode from "../utils/sanitize-unicode.js";
import {
  prepareSystemPrompt,
  SYSTEM_PROMPT_CACHE_BOUNDARY,
} from "../utils/system-prompt-cache-boundary.js";
import { buildAnthropicRequest, prepareAnthropicRequest } from "./anthropic-messages.js";
import {
  applyAnthropicPayloadPolicyToParams,
  isAnthropicServerToolClearingEnabled,
  resolveAnthropicPayloadPolicy,
  resolveAnthropicEphemeralCacheControl,
} from "./anthropic-payload-policy.js";

const model = { provider: "anthropic", api: "anthropic-messages", contextWindow: 200_000 };

registerParityHostLifecycle();

it.each([false, true, undefined])(
  "respects temperature support after payload replacement (%s)",
  async (supportsTemperature) => {
    const custom = {
      ...anthropicModel,
      id: "custom-chat",
      provider: "fixture",
      compat: { supportsTemperature },
    };
    const { params } = await prepareAnthropicRequest(
      { model: custom.id, max_tokens: 64, messages: [], stream: true },
      custom,
      {
        onPayload: () => ({
          model: custom.id,
          max_tokens: 64,
          messages: [],
          stream: true,
          temperature: 0.2,
          top_p: 0.7,
        }),
      },
      undefined,
    );
    expect(params.top_p).toBe(0.7);
    if (supportsTemperature === false) {
      expect(params).not.toHaveProperty("temperature");
    } else {
      expect(params.temperature).toBe(0.2);
    }
  },
);

it("normalizes each live system revision and cache policy once without sharing editable blocks", async () => {
  const revisions = ["First 🦞", "Second"].map((prefix) =>
    prepareSystemPrompt(`${prefix}\ud800${SYSTEM_PROMPT_CACHE_BOUNDARY}Dynamic`),
  );
  const sanitize = vi.spyOn(unicode, "sanitizeSurrogates");
  for (const round of [0, 1]) {
    for (const [index, revision] of revisions.entries()) {
      for (const cacheRetention of ["short", "long", "none"] as const) {
        const cache_control = {
          type: "ephemeral" as const,
          ...(cacheRetention === "long" ? { ttl: "1h" as const } : {}),
        };
        const prefix = index === 0 ? "First 🦞" : "Second";
        const expected =
          cacheRetention === "none"
            ? [{ type: "text", text: `${prefix}\nDynamic` }]
            : [
                { type: "text", text: prefix, cache_control },
                { type: "text", text: "\nDynamic" },
              ];
        const { params } = await buildAnthropicRequest(
          anthropicModel,
          { systemPrompt: revision.text, preparedSystemPrompt: revision, messages: [] },
          { cacheRetention },
          "transport",
          true,
          false,
          `test-version-${round}`,
        );
        expect(JSON.stringify(params.system)).toBe(
          JSON.stringify([
            {
              type: "text",
              text: `x-anthropic-billing-header: cc_version=test-version-${round}; cc_entrypoint=sdk-cli;`,
            },
            { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
            ...expected,
          ]),
        );
        if (!Array.isArray(params.system)) {
          throw new Error("Expected editable system blocks");
        }
        const editableBlock = params.system[2];
        if (!editableBlock) {
          throw new Error("Expected the application system block");
        }
        editableBlock.text = "Payload hook edit";
        if (editableBlock.cache_control) {
          editableBlock.cache_control.ttl = "5m";
        }
        params.system.push({ type: "text", text: "Hook addition" });
      }
    }
  }
  expect(
    sanitize.mock.calls.filter(([text]) => revisions.some((revision) => revision.text === text)),
  ).toHaveLength(6);
  const { params } = await buildAnthropicRequest(
    anthropicModel,
    { systemPrompt: "Changed by wrapper", preparedSystemPrompt: revisions[0], messages: [] },
    { cacheRetention: "none" },
    "transport",
    false,
    false,
  );
  expect(params.system).toEqual([{ type: "text", text: "Changed by wrapper" }]);
});

it.each([
  ["https://us-east5-aiplatform.googleapis.com", { type: "ephemeral", ttl: "1h" }],
  ["https://proxy.example.test/vertex", { type: "ephemeral" }],
] as const)("gates env-configured long retention for %s", (baseUrl, expected) => {
  vi.stubEnv("OPENCLAW_CACHE_RETENTION", "long");
  expect(resolveAnthropicEphemeralCacheControl(baseUrl, undefined)).toEqual(expected);
});
it("requires resolved authentication before disabling client pruning", () => {
  expect(isAnthropicServerToolClearingEnabled(model, "  ")).toBe(false);
});

it.each([
  {
    tools: { allow: ["look*"], deny: ["exec*"] },
    excluded: ["exec_retired", "other_retired", "search"],
  },
  { tools: { deny: ["exec*"] }, excluded: ["exec_retired"] },
])("applies pruning filters to exposed and historical tools: $tools", ({ tools, excluded }) => {
  const payload: Record<string, unknown> = {
    tools: [{ name: "lookup" }, { name: "search" }],
    messages: [
      {
        role: "assistant",
        content: ["exec", "other", "lookup"].map((name) => ({
          type: "tool_use",
          id: `old_${name}`,
          name: `${name}_retired`,
          input: {},
        })),
      },
    ],
  };
  const policy = resolveAnthropicPayloadPolicy({
    ...model,
    cacheRetention: "none",
    cacheTtlPruning: { tools },
  });
  applyAnthropicPayloadPolicyToParams(payload, policy, new Set());
  expect(payload.context_management).toEqual({
    edits: [expect.objectContaining({ type: "clear_tool_uses_20250919", exclude_tools: excluded })],
  });
});
