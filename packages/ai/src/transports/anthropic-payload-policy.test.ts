import Anthropic from "@anthropic-ai/sdk";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import type { AnthropicOptions } from "../provider-options.js";
import {
  anthropicEvents,
  anthropicModel,
  context as requestContext,
  createAnthropicResponse,
  registerParityHostLifecycle,
} from "../provider-transport-parity.test-support.js";
import { streamAnthropic } from "../providers/anthropic.js";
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
import { createAnthropicMessagesTransportStreamFn } from "./anthropic-transport-stream.js";
import { modelRequestBodyState } from "./model-request-body.js";

const model = { provider: "anthropic", api: "anthropic-messages", contextWindow: 200_000 };

registerParityHostLifecycle();

it.each([
  ["provider", "cyclic metadata"],
  ["provider", "invalid messages"],
  ["provider", "provider rejection"],
  ["transport", "cyclic metadata"],
  ["transport", "invalid messages"],
  ["transport", "provider rejection"],
] as const)("guards %s post-hook preparation for %s", async (implementation, failure) => {
  const requests: Request[] = [];
  configureAiTransportHost({
    ...getAiTransportHost(),
    buildModelFetch: () => async (input, init) => {
      requests.push(new Request(input, init));
      if (failure === "provider rejection") {
        return Response.json(
          {
            type: "error",
            error: { type: "overloaded_error", message: "fixture provider unavailable" },
          },
          { status: 503 },
        );
      }
      return createAnthropicResponse(anthropicEvents);
    },
  });
  const options: AnthropicOptions = {
    apiKey: "synthetic-policy-key",
    onPayload: (payload) => {
      if (!isRecord(payload)) {
        throw new Error("expected Anthropic request object");
      }
      if (failure === "invalid messages") {
        payload.messages = null;
      } else if (failure === "cyclic metadata") {
        payload.metadata = { child: payload };
      }
    },
  };
  const failures: unknown[] = [];
  modelRequestBodyState(options).runPolicyValidation = <T>(prepare: () => T): T => {
    try {
      return prepare();
    } catch (error) {
      failures.push(error);
      throw error;
    }
  };
  const stream =
    implementation === "provider"
      ? streamAnthropic(anthropicModel, requestContext, options)
      : await createAnthropicMessagesTransportStreamFn()(anthropicModel, requestContext, options);
  const result = await stream.result();
  expect(result.stopReason).toBe("error");
  if (failure === "provider rejection") {
    expect(result.errorMessage).toContain("fixture provider unavailable");
    expect(failures).toHaveLength(0);
    expect(requests).toHaveLength(1);
  } else {
    expect(result.errorMessage).toMatch(failure === "invalid messages" ? /null/i : /circular/i);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toBeInstanceOf(TypeError);
    expect(requests).toHaveLength(0);
  }
});

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
] as const)(
  "preserves SDK JSON projection and client headers (supplied=%s, screened=%s)",
  async (suppliedClient, screened) => {
    const requests: Request[] = [];
    const fetchFixture: typeof fetch = async (input, init) => {
      requests.push(new Request(input, init));
      return createAnthropicResponse(anthropicEvents);
    };
    configureAiTransportHost({
      ...getAiTransportHost(),
      buildModelFetch: () => fetchFixture,
    });
    const client = suppliedClient
      ? new Anthropic({
          apiKey: "synthetic-supplied-key",
          baseURL: "https://supplied.example.test",
          dangerouslyAllowBrowser: true,
          maxRetries: 0,
          fetch: fetchFixture,
          defaultHeaders: {
            "x-profile-owner": "supplied",
            "content-type": "application/x-supplied-default",
            "anthropic-user-profile-id": "client-default",
            "anthropic-workspace-id": "client-workspace-default",
          },
        })
      : undefined;
    const create = client && vi.spyOn(client.messages, "create");
    let serializations = 0;
    const options: AnthropicOptions = {
      apiKey: "synthetic-policy-key",
      ...(client ? { client } : {}),
      headers: {
        "x-profile-owner": "option",
        "content-type": "application/x-option-default",
        "anthropic-user-profile-id": "option-default",
        "anthropic-workspace-id": "option-workspace-default",
      },
      onPayload: (payload) => {
        if (!isRecord(payload)) {
          throw new Error("expected Anthropic request object");
        }
        payload.user_profile_id = "payload-profile";
        payload.workspace_id = "payload-workspace";
        payload.metadata = {
          toJSON() {
            serializations++;
            if (serializations > 1) {
              throw new Error("metadata must only be serialized once");
            }
            return { user_id: "sdk-owner" };
          },
        };
      },
    };
    if (screened) {
      modelRequestBodyState(options).runPolicyValidation = (prepare) => prepare();
    }
    const result = await streamAnthropic(
      { ...anthropicModel, baseUrl: "https://anthropic.example.test" },
      requestContext,
      options,
    ).result();
    expect(result.stopReason).toBe("stop");
    expect(requests).toHaveLength(1);
    expect(serializations).toBe(1);
    const request = requests[0] ?? expect.fail("expected Anthropic SDK request");
    expect(new URL(request.url).origin).toBe(
      suppliedClient ? "https://supplied.example.test" : "https://anthropic.example.test",
    );
    expect(request.headers.get("anthropic-user-profile-id")).toBe("payload-profile");
    expect(request.headers.get("anthropic-workspace-id")).toBe("payload-workspace");
    expect(request.headers.get("x-profile-owner")).toBe(suppliedClient ? "supplied" : "option");
    expect(request.headers.get("content-type")).toBe("application/json");
    const wireBody = await request.text();
    const body: unknown = JSON.parse(wireBody);
    expect(body).not.toHaveProperty("user_profile_id");
    expect(body).not.toHaveProperty("workspace_id");
    expect(body).toHaveProperty("metadata", { user_id: "sdk-owner" });
    if (create) {
      expect(create).toHaveBeenCalledOnce();
      expect(create.mock.calls[0]?.[0]).toMatchObject({
        user_profile_id: "payload-profile",
        workspace_id: "payload-workspace",
      });
      if (screened) {
        expect(create.mock.calls[0]?.[1]?.body).toBe(wireBody);
      } else {
        expect(create.mock.calls[0]?.[1]).not.toHaveProperty("body");
      }
    }
  },
);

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
  const policy = resolveAnthropicPayloadPolicy({ ...model, cacheTtlPruning: { tools } });
  applyAnthropicPayloadPolicyToParams(payload, policy, new Set());
  expect(payload.context_management).toEqual({
    edits: [expect.objectContaining({ type: "clear_tool_uses_20250919", exclude_tools: excluded })],
  });
});
