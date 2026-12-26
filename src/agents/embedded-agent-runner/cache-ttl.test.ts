import { beforeEach, describe, expect, it, vi } from "vitest";
import * as transcriptSnapshot from "../../config/sessions/transcript-snapshot.js";
import {
  SessionManagerCore,
  sessionManagerReleaseTranscript,
} from "../sessions/session-manager-core.js";

const providerEligibility = vi.hoisted(() => vi.fn());
const providerLifetime = vi.hoisted(() => vi.fn());

// mock-isolation: Pin provider eligibility without loading plugin registries into this policy test.
vi.mock("../../plugins/provider-runtime.js", () => ({
  resolveProviderCacheTtlEligibility: (params: { context: { provider: string } }) => {
    providerEligibility(params);
    if (params.context.provider === "moonshot") {
      return true;
    }
    if (params.context.provider === "openrouter") {
      return false;
    }
    return undefined;
  },
  resolveProviderPromptCacheLifetimeMs: (params: unknown) => providerLifetime(params),
}));

import type { Model } from "../../llm/types.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import {
  isCacheTtlEligibleProvider as isEligible,
  readLastCacheTtlTimestamp,
  resolvePromptCacheLifetimeMs,
  resolveReplayCacheLifetimeMs,
} from "./cache-ttl.js";

describe("resolvePromptCacheLifetimeMs", () => {
  const model = {
    id: "kimi-k3",
    name: "Kimi K3",
    api: "openai-completions",
    provider: "moonshot",
    baseUrl: "https://api.moonshot.ai/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 0 },
    contextWindow: 256_000,
    maxTokens: 32_000,
  } as const;
  const route = { provider: "moonshot", model: "kimi-k3" };
  const wrote = (usage: Record<string, number>) => [
    {
      type: "message",
      message: { role: "assistant", provider: "moonshot", model: "kimi-k3", usage },
    },
  ];
  const resolve = (entries: unknown[], retention?: "none" | "short" | "long") =>
    resolvePromptCacheLifetimeMs({
      model: model as never,
      route,
      readBranch: () => entries as never,
      retention,
      promptCacheTtl: undefined,
    });

  it("prefers the tier the session's responses wrote, then the provider's declared lifetime", () => {
    providerLifetime.mockReset().mockReturnValue(10 * 60_000);

    expect(resolve(wrote({ cacheWrite1h: 5 }))).toBe(60 * 60_000);
    expect(providerLifetime).not.toHaveBeenCalled();
    expect(resolve([], "long")).toBe(10 * 60_000);
    expect(providerLifetime).toHaveBeenCalledExactlyOnceWith({
      provider: "moonshot",
      context: {
        provider: "moonshot",
        modelId: "kimi-k3",
        modelApi: "openai-completions",
        baseUrl: "https://api.moonshot.ai/v1",
        cacheRetention: "long",
      },
    });
  });

  it("reads the written tier behind the copy of a message-tool reply", () => {
    providerLifetime.mockReset().mockReturnValue(undefined);
    const copy = {
      type: "message",
      message: { role: "assistant", provider: "openclaw", model: "delivery-mirror", usage: {} },
    };
    expect(resolve([...wrote({ cacheWrite5m: 5 }), copy])).toBe(5 * 60_000);
  });

  it("asks no provider when retention is disabled or nothing is declared", () => {
    providerLifetime.mockReset().mockReturnValue(undefined);
    expect(resolve([])).toBeUndefined();
    providerLifetime.mockReset().mockReturnValue(5 * 60_000);
    expect(resolve([], "none")).toBeUndefined();
    expect(resolve([...wrote({ cacheWrite5m: 5 }), ...wrote({})], "none")).toBeUndefined();
    expect(resolve([...wrote({ cacheWrite1h: 5 }), ...wrote({})], "none")).toBeUndefined();
    expect(providerLifetime).not.toHaveBeenCalled();
  });
});

describe("isCacheTtlEligibleProvider", () => {
  it("forwards only the normalized identity and bounded resolved route", () => {
    providerEligibility.mockClear();
    const route = {
      baseUrl: "https://proxy.example/v1",
      supportsPromptCacheKey: false,
      headers: { "x-test-private": "not-for-provider-hooks" },
      apiKey: "synthetic-not-for-provider-hooks",
    };
    expect(isEligible(" Moonshot ", " Kimi-K2.5 ", "openai-responses", route)).toBe(true);
    expect(providerEligibility).toHaveBeenCalledExactlyOnceWith({
      provider: "moonshot",
      context: {
        provider: "moonshot",
        modelId: "kimi-k2.5",
        modelApi: "openai-responses",
        baseUrl: "https://proxy.example/v1",
        supportsPromptCacheKey: false,
      },
    });
  });

  it.each([
    ["openai", "gpt-4o", undefined, undefined],
    ["openrouter", "model-1", "openai-responses", { supportsPromptCacheKey: true }],
    ["myproxy", "model-1", "custom-api", { supportsPromptCacheKey: true }],
  ] as const)("rejects unsupported %s/%s via %s", (provider, model, api, route) => {
    expect(isEligible(provider, model, api, route)).toBe(false);
  });

  it.each(["openai-responses", "openai-completions", "openai-chatgpt-responses"])(
    "requires explicit cache support for a custom %s provider",
    (modelApi) => {
      const eligible = (supportsPromptCacheKey?: boolean) =>
        isEligible("myproxy", "model-1", modelApi, {
          baseUrl: "https://proxy.example/v1",
          supportsPromptCacheKey,
        });
      expect([eligible(true), eligible(false), eligible()]).toEqual([true, false, false]);
    },
  );

  it("allows custom anthropic-messages providers", () => {
    expect(isEligible("litellm", "claude-sonnet-4-6", "anthropic-messages")).toBe(true);
  });
});

describe("readLastCacheTtlTimestamp", () => {
  const target = { provider: "Anthropic", modelId: "Claude-Sonnet-4-5" };
  const marker = (data: Record<string, unknown>) => ({
    type: "custom",
    customType: "openclaw.cache-ttl",
    data,
  });
  const reply = { type: "message", message: { role: "user", content: "continue", timestamp: 1 } };
  const prewarm = {
    anchorEntryId: "entry-0",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    lastPingAt: 5_000,
    pings: 1,
  };
  const sessionFrom = (
    ...entries: ((ReturnType<typeof marker> | typeof reply) & { parentId?: string })[]
  ) =>
    new SessionManagerCore(".", undefined, [
      new SessionManagerCore(".").getHeader(),
      ...entries.map((entry, index) =>
        Object.assign({}, entry, {
          id: `entry-${index}`,
          parentId: entry.parentId ?? (index ? `entry-${index - 1}` : null),
          timestamp: new Date(0).toISOString(),
        }),
      ),
    ]);
  const read = (...entries: ReturnType<typeof marker>[]) =>
    readLastCacheTtlTimestamp(sessionFrom(...entries), target);

  it("reads a hydrated tail marker without copying or visiting the older entries", () => {
    class CountedTranscript extends SessionManagerCore {
      trackReads() {
        const indexes: string[] = [];
        this.fileEntries = new Proxy(this.fileEntries, {
          get(entries, key, receiver) {
            if (typeof key === "string" && /^\d+$/.test(key)) {
              indexes.push(key);
            }
            return Reflect.get(entries, key, receiver);
          },
        });
        return indexes;
      }
    }
    const header = new SessionManagerCore(".").getHeader();
    const entries = Array.from({ length: 128 }, (_, index) => ({
      id: `tool-${index}`,
      parentId: index === 0 ? null : `tool-${index - 1}`,
      timestamp: new Date(0).toISOString(),
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: `call-${index}`,
        toolName: "read",
        content: [{ type: "text", text: "synthetic tool result" }],
        details: { files: [["synthetic.ts"]] },
        isError: false,
        timestamp: index,
      },
    }));
    const session = new CountedTranscript(
      ".",
      undefined,
      transcriptSnapshot.freezeTranscriptEvents([
        header,
        ...entries,
        {
          ...marker({ ...target, timestamp: 1_000 }),
          id: "marker",
          parentId: "tool-127",
          timestamp: new Date(0).toISOString(),
        },
      ]),
    );
    const indexes = session.trackReads();
    const clone = vi.spyOn(transcriptSnapshot, "cloneTranscriptView");
    try {
      expect(
        readLastCacheTtlTimestamp(session, target, {
          anchorEntryId: "tool-0",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          lastPingAt: 5_000,
          pings: 1,
        }),
      ).toBe(5_000);
      expect(clone.mock.calls).toHaveLength(0);
      expect(indexes).toEqual([String(entries.length + 1)]);
    } finally {
      clone.mockRestore();
    }
  });
  it("returns the latest matching timestamp while ignoring projection metadata", () => {
    expect(
      read(
        marker({ ...target, timestamp: 1_700_000_002_000 }),
        marker({
          timestamp: 1_700_000_000_000,
          provider: "anthropic",
          modelId: "claude-sonnet-4-5",
          prunedToolResults: [{ key: "tool:old:42", mode: "hard" }],
          ambiguousToolResultBaseKeys: [],
        }),
        marker({
          timestamp: 1_700_000_001_000,
          provider: "google",
          modelId: "gemini-3.1-pro-preview",
        }),
        marker({
          ...target,
          prunedToolResults: [],
          frozenToolResults: [{ key: "tool:new:43", sourceHash: "hash" }],
        }),
      ),
    ).toBe(1_700_000_000_000);
  });

  it("ignores unscoped cache-ttl entries when a context filter is requested", () => {
    expect(read(marker({ timestamp: 1_700_000_000_000 }))).toBeNull();
  });

  it.each([
    ["newer ping on the same route", {}, 5_000],
    ["older ping on the same route", { lastPingAt: 500 }, 1_000],
    ["ping on another route", { model: "other" }, 1_000],
    ["ping anchored outside this transcript", { anchorEntryId: "missing" }, 1_000],
  ])("uses the right clock for a %s", (_name, overrides, expected) => {
    const session = sessionFrom(reply, marker({ ...target, timestamp: 1_000 }), reply);
    expect(readLastCacheTtlTimestamp(session, target, { ...prewarm, ...overrides })).toBe(expected);
  });

  it("has no clock without a marker or after the transcript view is released", () => {
    expect(readLastCacheTtlTimestamp(sessionFrom(reply), target, prewarm)).toBeNull();
    const session = sessionFrom(reply, marker({ ...target, timestamp: 1_000 }));
    session[sessionManagerReleaseTranscript]();
    expect(readLastCacheTtlTimestamp(session, target, prewarm)).toBeNull();
  });

  it("finds markers and prewarm anchors on retained sibling branches", () => {
    const session = sessionFrom(
      reply,
      reply,
      { ...marker({ ...target, timestamp: 1_000 }), parentId: "entry-0" },
      { ...reply, parentId: "entry-0" },
    );
    expect(session.getBranch().map((entry) => entry.id)).toEqual(["entry-0", "entry-3"]);
    expect(
      readLastCacheTtlTimestamp(session, target, { ...prewarm, anchorEntryId: "entry-1" }),
    ).toBe(5_000);
  });
});

describe("resolveReplayCacheLifetimeMs", () => {
  const model = {
    id: "claude-opus",
    provider: "anthropic",
    api: "anthropic-messages",
  } as Model;
  const route = { provider: "anthropic", model: "claude-opus" };
  const replyWriting = (usage: { cacheWrite5m?: number; cacheWrite1h?: number }) => {
    const message = makeAssistantMessageFixture({
      provider: "anthropic",
      model: "claude-opus",
    });
    return { ...message, usage: { ...message.usage, ...usage } };
  };
  const resolve = (
    history: ReturnType<typeof replyWriting>[],
    retention: "none" | "short" | "long" | undefined,
  ) =>
    resolveReplayCacheLifetimeMs({ model, route, history, retention, promptCacheTtl: undefined });

  beforeEach(() => {
    providerLifetime.mockReset().mockReturnValue(undefined);
  });

  it("has no lifetime when the route's cache retention is none", () => {
    expect(resolve([replyWriting({ cacheWrite1h: 100 })], "none")).toBeUndefined();
  });

  it("uses the shorter tier when a reply wrote both, and the newest written tier", () => {
    expect(resolve([replyWriting({ cacheWrite5m: 10, cacheWrite1h: 100 })], "long")).toBe(
      5 * 60_000,
    );
    expect(resolve([replyWriting({ cacheWrite1h: 100 }), replyWriting({})], "long")).toBe(
      60 * 60_000,
    );
    expect(resolve([replyWriting({})], "short")).toBeUndefined();
    const copy = { ...replyWriting({}), provider: "openclaw", model: "delivery-mirror" };
    expect(resolve([replyWriting({ cacheWrite5m: 10 }), copy], "short")).toBe(5 * 60_000);
  });

  it("falls back to the provider's declared lifetime only after a reply this route served", () => {
    providerLifetime.mockReturnValue(5 * 60_000);
    const elsewhere = { ...replyWriting({}), provider: "openai", model: "gpt-5.6" };

    expect(resolve([replyWriting({})], "short")).toBe(5 * 60_000);
    expect(resolve([elsewhere, replyWriting({})], "short")).toBe(5 * 60_000);
    expect(resolve([replyWriting({}), elsewhere], "short")).toBeUndefined();
    expect(resolve([], "short")).toBeUndefined();
    expect(resolve([replyWriting({ cacheWrite1h: 100 })], "short")).toBe(60 * 60_000);
  });
});
