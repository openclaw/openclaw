import crypto from "node:crypto";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "@openclaw/ai/internal/shared";
import { expectDefined } from "@openclaw/normalization-core";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { SessionTranscriptWriterClaimReboundError } from "../../config/sessions/transcript-write-context.js";
import type { Context } from "../../llm/types.js";
import { isSecretValueRegisteredForRedaction } from "../../logging/secret-redaction-registry.js";
import { withPluginMetadataSnapshotScope } from "../../plugins/current-plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { mintSecretSentinel, resolveSecretSentinel } from "../../secrets/sentinel.js";
import { createModelProfileCacheResolver } from "../model-profile-selection.js";
import { prepareOpenClawModelProfiles } from "../model-profile.js";
import * as providerFetch from "../provider-transport-fetch.js";
import { createQueuedAssistantStream } from "../test-helpers/assistant-event-stream.test-support.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import { prepareGooglePromptCacheStreamFn } from "./google-prompt-cache.js";
import {
  callArg,
  createCacheFetchMock,
  createCapturingStreamFn,
  createOversizedJsonResponse,
  createReadyGooglePromptCacheEntry,
  fetchInit,
  fetchUrl,
  makeGoogleModel,
  makeSessionManager,
  preparePromptCacheStream,
  type SessionCustomEntry,
  streamContext,
  streamOptions,
} from "./google-prompt-cache.test-support.js";
import { buildRuntimeContextCustomMessage } from "./run/runtime-context-prompt.js";

function invoke(
  wrapped: Awaited<ReturnType<typeof preparePromptCacheStream>>,
  context: Context = {
    systemPrompt: `Follow policy.${SYSTEM_PROMPT_CACHE_BOUNDARY}`,
    messages: [],
  },
  options: Parameters<NonNullable<typeof wrapped>>[2] = {},
) {
  return Promise.resolve(wrapped?.(makeGoogleModel(), context, options));
}

describe("google prompt cache", () => {
  it("caches the full pinned prompt without rewriting carriers and reuses it after reload", async () => {
    const entries: SessionCustomEntry[] = [];
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            name: `cachedContents/stable-${fetchMock.mock.calls.length}`,
            expireTime: new Date(4_600_000).toISOString(),
          }),
        ),
    );
    const { streamFn, getCapturedPayload } = createCapturingStreamFn();
    const prepare = (sessionEntries = entries) =>
      preparePromptCacheStream({
        fetchMock,
        now: 1_000_000,
        sessionManager: makeSessionManager(sessionEntries),
        streamFn,
      });
    const wrapped = expectDefined(await prepare(), "cache wrapper");
    const carrier = expectDefined(buildRuntimeContextCustomMessage("Current facts"), "carrier");
    const messages: Context["messages"] = [
      { role: "user", content: "Question", timestamp: 1 },
      {
        role: "user",
        content: `OpenClaw runtime context:\n${carrier.content}`,
        timestamp: 2,
        runtimeContext: {},
      },
    ];
    const tools = [{ name: "lookup", description: "Lookup", parameters: Type.Object({}) }];
    const systemPrompt =
      "Stable policy\n\nStatic suffix\n<!-- OPENCLAW-RELOCATABLE-BOUNDARY -->\nRuntime: session=alpha\n<!-- /OPENCLAW-RELOCATABLE-BOUNDARY -->";
    for (let turn = 0; turn < 3; turn++) {
      await wrapped(makeGoogleModel(), { systemPrompt, messages, tools }, {});
      expect(getCapturedPayload()?.cachedContent).toBe("cachedContents/stable-1");
      expect(streamFn.mock.lastCall?.[1].messages).toBe(messages);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = fetchInit(fetchMock).body;
    if (typeof body !== "string") {
      throw new Error("Expected a JSON cache request body");
    }
    expect(JSON.parse(body).systemInstruction).toEqual({
      parts: [{ text: "Stable policy\n\nStatic suffix\nRuntime: session=alpha" }],
    });
    expect(messages[1]?.content).toBe(`OpenClaw runtime context:\n${carrier.content}`);
    const restarted = expectDefined(await prepare(structuredClone(entries)), "reloaded wrapper");
    const nextContext = {
      systemPrompt,
      messages,
      tools,
    };
    await restarted(makeGoogleModel(), nextContext, {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getCapturedPayload()?.cachedContent).toBe("cachedContents/stable-1");
    await restarted(
      makeGoogleModel(),
      { ...nextContext, tools: [{ ...tools[0]!, description: "New lookup" }] },
      {},
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getCapturedPayload()?.cachedContent).toBe("cachedContents/stable-2");
  });

  it("keeps the full inline prompt during cache failure backoff", async () => {
    const fetchMock = vi.fn(async () => new Response("unavailable", { status: 503 }));
    const { streamFn, getCapturedPayload } = createCapturingStreamFn();
    const wrapped = expectDefined(
      await preparePromptCacheStream({
        fetchMock,
        now: 1_000_000,
        sessionManager: makeSessionManager(),
        streamFn,
      }),
      "cache wrapper",
    );
    for (let request = 0; request < 2; request++) {
      const context = {
        systemPrompt: `Stable${SYSTEM_PROMPT_CACHE_BOUNDARY}Static suffix`,
        messages: [],
      };
      await wrapped(makeGoogleModel(), context, {});
      expect(streamFn.mock.lastCall?.[1]).toBe(context);
      expect(getCapturedPayload()).not.toHaveProperty("cachedContent");
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["api-key", "header", "project", "request-header"] as const)(
    "rebuilds cached content when the effective %s scope changes",
    async (scope) => {
      const sessionManager = makeSessionManager();
      const fetchMock = vi.fn(async () =>
        Response.json({
          name: `cachedContents/scope-${fetchMock.mock.calls.length}`,
          expireTime: new Date(4_600_000).toISOString(),
        }),
      );
      const { streamFn, getCapturedPayload } = createCapturingStreamFn();
      for (const [index, value] of ["first", "second"].entries()) {
        const model = makeGoogleModel();
        const headers: Record<string, string> =
          scope === "header" || scope === "request-header"
            ? { "x-goog-api-key": value }
            : scope === "project"
              ? { "x-goog-user-project": value }
              : {};
        const wrapped = await preparePromptCacheStream({
          apiKey: scope === "api-key" ? value : "same-key",
          fetchMock,
          now: 1_000_000,
          sessionManager,
          streamFn,
          model: {
            ...model,
            headers: scope === "request-header" ? model.headers : { ...model.headers, ...headers },
          },
        });
        await invoke(wrapped, undefined, scope === "request-header" ? { headers } : {});
        expect(getCapturedPayload()?.cachedContent).toBe(`cachedContents/scope-${index + 1}`);
      }
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(streamOptions(streamFn, 1).headers).toMatchObject({
        "x-goog-api-key": scope === "project" ? "same-key" : "second",
        ...(scope === "project" ? { "x-goog-user-project": "second" } : {}),
      });
    },
  );

  it("rebuilds the cache when the final prompt changes and reuses it after restart", async () => {
    const entries: SessionCustomEntry[] = [];
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            name: `cachedContents/final-${fetchMock.mock.calls.length}`,
            expireTime: new Date(4_600_000).toISOString(),
          }),
        ),
    );
    const { streamFn, getCapturedPayload } = createCapturingStreamFn();
    const prepare = () =>
      preparePromptCacheStream({
        fetchMock,
        now: 1_000_000,
        sessionManager: makeSessionManager(entries),
        streamFn,
      });
    const wrapped = expectDefined(await prepare(), "managed cache wrapper");
    const tool = {
      name: "lookup",
      description: "Look up a value",
      parameters: Type.Object({}),
    };
    const context = {
      systemPrompt: `hook-before\nbase\nhook-after${SYSTEM_PROMPT_CACHE_BOUNDARY}`,
      messages: [],
      tools: [tool],
    };
    await wrapped(makeGoogleModel(), context, {});
    expect(getCapturedPayload()?.cachedContent).toBe("cachedContents/final-1");

    const changedContext = {
      ...context,
      systemPrompt: `new-hook-instruction\n${context.systemPrompt}`,
    };
    await wrapped(makeGoogleModel(), changedContext, {});
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getCapturedPayload()?.cachedContent).toBe("cachedContents/final-2");

    const restarted = expectDefined(await prepare(), "restarted managed cache wrapper");
    await restarted(makeGoogleModel(), changedContext, {});
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getCapturedPayload()?.cachedContent).toBe("cachedContents/final-2");
  });
  it("parses sentinel-backed OAuth JSON before guarded cache egress", async () => {
    const fetchMock = createCacheFetchMock({
      name: "cachedContents/oauth-cache",
      expireTime: new Date(2_000_000).toISOString(),
    });
    const { streamFn } = createCapturingStreamFn();
    const oauthJson = JSON.stringify({ token: "google-oauth-token", projectId: "demo" });
    const sentinel = mintSecretSentinel(oauthJson, { label: "model-auth:google" });
    const sessionManager = makeSessionManager();
    const wrapped = await preparePromptCacheStream({
      apiKey: sentinel,
      fetchMock,
      now: 1_000_000,
      sessionManager,
      streamFn,
    });

    await invoke(wrapped);

    const headers = fetchInit(fetchMock).headers as Record<string, string>;
    expect(
      resolveSecretSentinel(
        expectDefined(headers.Authorization, "headers.Authorization test invariant"),
      ),
    ).toBe("Bearer google-oauth-token");
    expect(headers["x-goog-api-key"]).toBeUndefined();
    expect(headers["Content-Type"]).toBe("application/json");
    const restarted = await preparePromptCacheStream({
      apiKey: mintSecretSentinel(oauthJson, { label: "model-auth:google-reloaded" }),
      fetchMock,
      now: 1_000_000,
      sessionManager,
      streamFn,
    });
    await invoke(restarted);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(sessionManager.getEntries())).not.toContain("google-oauth-token");
    expect(JSON.stringify(sessionManager.getEntries())).not.toContain("oc-sent-v2.");
  });

  it("registers parsed OAuth headers when sentinels are disabled", async () => {
    vi.stubEnv("OPENCLAW_SECRET_SENTINELS", "off");
    const fetchMock = createCacheFetchMock({
      name: "cachedContents/oauth-cache",
      expireTime: new Date(2_000_000).toISOString(),
    });
    const { streamFn } = createCapturingStreamFn();
    const oauthJson = JSON.stringify({ token: "google-kill-switch-token", projectId: "demo" });
    const apiKey = mintSecretSentinel(oauthJson, { label: "model-auth:google" });

    try {
      const wrapped = await preparePromptCacheStream({
        apiKey,
        fetchMock,
        now: 1_000_000,
        sessionManager: makeSessionManager([]),
        streamFn,
      });
      await invoke(wrapped);

      const headers = fetchInit(fetchMock).headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer google-kill-switch-token");
      expect(
        isSecretValueRegisteredForRedaction(
          expectDefined(headers.Authorization, "headers.Authorization test invariant"),
        ),
      ).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("creates cached content from the system prompt and strips that prompt from live requests", async () => {
    const now = 1_000_000;
    const expireTime = new Date(now + 3_600_000).toISOString();
    const systemPromptDigest = crypto.createHash("sha256").update("Follow policy.\n").digest("hex");
    const entries: SessionCustomEntry[] = [];
    const sessionManager = makeSessionManager(entries);
    const fetchMock = createCacheFetchMock({
      name: "cachedContents/system-cache-1",
      expireTime,
    });
    const { streamFn: innerStreamFn, getCapturedPayload } = createCapturingStreamFn("stream", {
      tools: [{ functionDeclarations: [{ name: "lookup" }] }],
      toolConfig: { functionCallingConfig: { mode: "AUTO" } },
    });
    const providerMetadata = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "google",
          providers: ["google"],
          providerEndpoints: [
            {
              endpointClass: "google-generative-ai",
              hosts: ["generativelanguage.googleapis.com"],
            },
          ],
        },
      ],
    });

    const wrapped = await preparePromptCacheStream({
      fetchMock,
      now,
      sessionManager,
      streamFn: innerStreamFn,
    });

    expect(wrapped).toBeTypeOf("function");
    expect(fetchMock).not.toHaveBeenCalled();
    await withPluginMetadataSnapshotScope(providerMetadata, () =>
      wrapped?.(
        makeGoogleModel(),
        {
          systemPrompt: `Follow policy.${SYSTEM_PROMPT_CACHE_BOUNDARY}`,
          messages: [],
          tools: [
            {
              name: "lookup",
              description: "Look up a value",
              parameters: {
                type: "object",
                properties: { from: { type: "string" } },
                required: ["from"],
              },
            },
          ],
        } as never,
        { temperature: 0.2, toolChoice: "auto" } as never,
      ),
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(callArg(fetchMock, 0, 0)).toBe(
      "https://generativelanguage.googleapis.com/v1beta/cachedContents",
    );
    const createInit = fetchInit(fetchMock);
    expect(createInit.method).toBe("POST");
    const createHeaders = createInit.headers as Record<string, string>;
    expect(createHeaders["x-goog-api-key"]).toBe("gemini-api-key");
    expect(createHeaders["x-goog-api-client"]).toMatch(/^openclaw\//u);
    expect(createHeaders["X-Provider"]).toBe("google");
    expect(typeof createInit.body).toBe("string");
    const createBody = JSON.parse(createInit.body as string) as Record<string, unknown>;
    expect(createBody).toEqual({
      model: "models/gemini-3.1-pro-preview",
      ttl: "3600s",
      systemInstruction: {
        parts: [{ text: "Follow policy.\n" }],
      },
      tools: [
        {
          functionDeclarations: [
            {
              name: "lookup",
              description: "Look up a value",
              parametersJsonSchema: {
                type: "object",
                properties: { from_: { type: "string" } },
                required: ["from_"],
              },
            },
          ],
        },
      ],
      toolConfig: {
        functionCallingConfig: {
          mode: "AUTO",
        },
      },
    });
    expect(innerStreamFn).toHaveBeenCalledTimes(1);
    expect(streamContext(innerStreamFn).systemPrompt).toBeUndefined();
    expect(streamContext(innerStreamFn).tools).toMatchObject([
      { name: "lookup", parameters: { properties: { from: { type: "string" } } } },
    ]);
    expect(getCapturedPayload()).not.toHaveProperty("tools");
    expect(getCapturedPayload()).not.toHaveProperty("toolConfig");
    expect(streamOptions(innerStreamFn).temperature).toBe(0.2);
    expect(streamOptions(innerStreamFn).toolChoice).toBe("auto");
    expect(getCapturedPayload()?.cachedContent).toBe("cachedContents/system-cache-1");
    expect(entries).toEqual([
      {
        type: "custom",
        id: "entry-1",
        parentId: null,
        timestamp: new Date(1_000).toISOString(),
        customType: "openclaw.google-prompt-cache",
        data: {
          status: "ready",
          timestamp: now,
          provider: "google",
          modelId: "gemini-3.1-pro-preview",
          modelApi: "google-generative-ai",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          systemPromptDigest,
          cacheConfigDigest: expect.any(String),
          cacheRetention: "long",
          cachedContent: "cachedContents/system-cache-1",
          expireTime,
        },
      },
    ]);
  });

  it("reuses managed cached content when tool discovery order changes", async () => {
    const now = 1_000_000;
    const entries: SessionCustomEntry[] = [];
    const sessionManager = makeSessionManager(entries);
    const fetchMock = createCacheFetchMock({
      name: "cachedContents/stable-tool-order",
      expireTime: new Date(now + 3_600_000).toISOString(),
    });
    const { streamFn, getCapturedPayload } = createCapturingStreamFn();
    const wrapped = await preparePromptCacheStream({
      fetchMock,
      now,
      sessionManager,
      streamFn,
    });
    const tools = [
      {
        name: "zeta_lookup",
        description: "Look up the last value",
        parameters: { type: "object", properties: { value: { type: "string" } } },
      },
      {
        name: "alpha_lookup",
        description: "Look up the first value",
        parameters: { type: "object", properties: { query: { type: "string" } } },
      },
    ];

    for (const orderedTools of [tools, tools.toReversed()]) {
      await Promise.resolve(
        wrapped?.(
          makeGoogleModel(),
          {
            systemPrompt: `Follow policy.${SYSTEM_PROMPT_CACHE_BOUNDARY}`,
            messages: [],
            tools: orderedTools,
          } as never,
          { toolChoice: "auto" } as never,
        ),
      );
      expect(getCapturedPayload()?.cachedContent).toBe("cachedContents/stable-tool-order");
    }

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(entries).toHaveLength(1);
    const createBody = JSON.parse(fetchInit(fetchMock).body as string) as {
      tools: Array<{ functionDeclarations: Array<{ name: string }> }>;
    };
    expect(createBody.tools[0]?.functionDeclarations.map((tool) => tool.name)).toEqual([
      "alpha_lookup",
      "zeta_lookup",
    ]);
  });

  it("cancels failed cache creation response bodies", async () => {
    const now = 1_500_000;
    const response = new Response("permission denied", { status: 403 });
    const cancel = vi.spyOn(response.body!, "cancel").mockResolvedValue(undefined);
    const fetchMock = vi.fn(async () => response);
    const entries: SessionCustomEntry[] = [];
    const sessionManager = makeSessionManager(entries);
    const innerStreamFn = vi.fn(() => "stream" as never);

    const wrapped = await preparePromptCacheStream({
      fetchMock,
      now,
      sessionManager,
      streamFn: innerStreamFn,
    });

    await invoke(wrapped);

    expect(cancel).toHaveBeenCalledOnce();
    expect(innerStreamFn).toHaveBeenCalledTimes(1);
    expect(streamContext(innerStreamFn).systemPrompt).toBe(
      `Follow policy.${SYSTEM_PROMPT_CACHE_BOUNDARY}`,
    );
    expect(entries[0]?.data).toMatchObject({
      status: "failed",
      provider: "google",
      modelId: "gemini-3.1-pro-preview",
    });
  });

  it("propagates writer-claim rebound from cache entry persistence", async () => {
    const now = 2_500_000;
    const takeoverError = new SessionTranscriptWriterClaimReboundError();
    const sessionManager = {
      appendCustomEntryAsync: vi.fn(async () => {
        throw takeoverError;
      }),
      getEntries: vi.fn(() => []),
    };
    const fetchMock = createCacheFetchMock({
      name: "cachedContents/system-cache-takeover",
      expireTime: new Date(now + 3_600_000).toISOString(),
    });
    const innerStreamFn = vi.fn(() => "stream" as never);

    const wrapped = await preparePromptCacheStream({
      fetchMock,
      now,
      sessionManager,
      streamFn: innerStreamFn,
    });

    await expect(invoke(wrapped)).rejects.toBe(takeoverError);
    expect(innerStreamFn).not.toHaveBeenCalled();
  });

  function replayStableGeminiCache(tier: "short" | "long" = "long") {
    vi.spyOn(Date, "now").mockReturnValue(3_000_000);
    const v20261227Entry: SessionCustomEntry = {
      type: "custom",
      id: "entry-1",
      parentId: null,
      timestamp: "1970-01-01T00:00:01.000Z",
      customType: "openclaw.google-prompt-cache",
      data: {
        status: "ready",
        timestamp: 3000000,
        provider: "google",
        modelId: "gemini-3.1-pro-preview",
        modelApi: "google-generative-ai",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        systemPromptDigest: "3f0242432d703ae5246520ec2aecaeaaea16c9e200bca5d2c470eb33ab71b158",
        cacheConfigDigest: "9e2f8a953da4b9db4c7ba9c53fa4ee4540348e1e02f4c2135a2eee3a3474b68d",
        cacheRetention: tier,
        cachedContent: "cachedContents/existing",
        expireTime: tier === "short" ? "1970-01-01T00:50:20.000Z" : "1970-01-01T01:50:00.000Z",
      },
    };
    return makeSessionManager([v20261227Entry]);
  }

  it.each([
    { tier: "long", created: true },
    { tier: "long", created: false },
    { tier: "short", created: true },
    { tier: "short", created: false },
  ] as const)(
    "recreates a missing Gemini handle on $tier to short refresh (creation succeeds: $created)",
    async ({ tier, created }) => {
      const now = 3_000_000;
      const model = makeGoogleModel();
      const sessionManager = replayStableGeminiCache(tier);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(
          created
            ? Response.json({
                name: "cachedContents/replacement",
                expireTime: new Date(now + 300_000).toISOString(),
              })
            : new Response(null, { status: 503 }),
        );
      vi.spyOn(providerFetch, "buildGuardedModelFetch").mockReturnValue(fetchMock);
      const { streamFn, getCapturedPayload } = createCapturingStreamFn();
      const wrapped = expectDefined(
        await prepareGooglePromptCacheStreamFn({
          apiKey: "gemini-api-key",
          model,
          modelId: model.id,
          provider: model.provider,
          sessionManager,
          streamFn,
          resolveCachePreference: () => ({ retention: "short" }),
        }),
        "short profile wrapper",
      );
      await invoke(wrapped);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchInit(fetchMock).method).toBe("PATCH");
      expect(fetchInit(fetchMock, 1).method).toBe("POST");
      expect(getCapturedPayload()?.cachedContent).toBe(
        created ? "cachedContents/replacement" : undefined,
      );
      if (!created) {
        expect(streamContext(streamFn).systemPrompt).toBe(
          `Follow policy.${SYSTEM_PROMPT_CACHE_BOUNDARY}`,
        );
      }
      const body = fetchInit(fetchMock, 1).body;
      if (typeof body !== "string") {
        throw new Error("Expected a JSON cache request body");
      }
      expect(JSON.parse(body)).toMatchObject({
        ttl: "300s",
        systemInstruction: { parts: [{ text: "Follow policy.\n" }] },
      });
      expect(sessionManager.getEntries().at(-1)?.data).toMatchObject({
        status: created ? "ready" : "failed",
        cacheRetention: "short",
      });
      await invoke(wrapped);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(getCapturedPayload()?.cachedContent).toBe(
        created ? "cachedContents/replacement" : undefined,
      );
    },
  );

  it.each(["PATCH", "POST"])(
    "backs off after a failed Gemini tier refresh, then recovers via %s",
    async (method) => {
      const model = makeGoogleModel();
      const sessionManager = replayStableGeminiCache();
      const retryAt = method === "PATCH" ? 3_600_001 : 6_600_001;
      const name = method === "PATCH" ? "cachedContents/existing" : "cachedContents/new";
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(
          Response.json({ name, expireTime: new Date(retryAt + 300_000).toISOString() }),
        );
      vi.spyOn(providerFetch, "buildGuardedModelFetch").mockReturnValue(fetchMock);
      const { streamFn, getCapturedPayload } = createCapturingStreamFn();
      const wrapped = expectDefined(
        await prepareGooglePromptCacheStreamFn({
          apiKey: "gemini-api-key",
          model,
          modelId: model.id,
          provider: model.provider,
          sessionManager,
          streamFn,
          resolveCachePreference: () => ({ retention: "short" }),
        }),
        "short profile wrapper",
      );
      await invoke(wrapped);
      expect(getCapturedPayload()?.cachedContent).toBeUndefined();
      await invoke(wrapped);
      expect(getCapturedPayload()?.cachedContent).toBeUndefined();
      expect(streamFn).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchInit(fetchMock).method).toBe("PATCH");
      expect(sessionManager.getEntries().at(-1)?.data).toMatchObject({
        status: "failed",
        cacheRetention: "short",
      });
      vi.mocked(Date.now).mockReturnValue(retryAt);
      await invoke(wrapped);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchInit(fetchMock, 1).method).toBe(method);
      if (method === "PATCH") {
        expect(fetchUrl(fetchMock, 1)).toBe(fetchUrl(fetchMock));
        expect(fetchInit(fetchMock, 1).body).toBe(JSON.stringify({ ttl: "300s" }));
      }
      expect(getCapturedPayload()?.cachedContent).toBe(name);
      expect(sessionManager.getEntries().at(-1)?.data).toMatchObject({
        status: "ready",
        cachedContent: name,
        cacheRetention: "short",
      });
    },
  );

  it.each(["profile", "explicit"])(
    "shortens an existing long cache before reuse for a short %s setting",
    async (source) => {
      const now = 3_000_000;
      const model = makeGoogleModel();
      const sessionManager = replayStableGeminiCache();
      const fetchMock = createCacheFetchMock({
        name: "cachedContents/existing",
        expireTime: new Date(now + 300_000).toISOString(),
      });
      vi.spyOn(providerFetch, "buildGuardedModelFetch").mockReturnValue(fetchMock);
      const { streamFn, getCapturedPayload } = createCapturingStreamFn();
      const wrapped = expectDefined(
        await prepareGooglePromptCacheStreamFn({
          apiKey: "gemini-api-key",
          model,
          modelId: model.id,
          provider: model.provider,
          sessionManager,
          streamFn,
          extraParams: source === "explicit" ? { cacheRetention: "short" } : undefined,
          resolveCachePreference: () => ({ retention: source === "explicit" ? "long" : "short" }),
        }),
        "short profile wrapper",
      );
      await invoke(wrapped);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchUrl(fetchMock)).toBe(
        "https://generativelanguage.googleapis.com/v1beta/cachedContents/existing?updateMask=ttl",
      );
      expect(fetchInit(fetchMock)).toMatchObject({
        method: "PATCH",
        body: JSON.stringify({ ttl: "300s" }),
      });
      expect(getCapturedPayload()?.cachedContent).toBe("cachedContents/existing");
      expect(sessionManager.getEntries().at(-1)).toMatchObject({
        data: { status: "ready", cacheRetention: "short" },
      });
      await invoke(wrapped);
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it("refreshes an about-to-expire cache entry instead of creating a new one", async () => {
    const now = 3_000_000;
    const expireSoon = new Date(now + 60_000).toISOString();
    const sessionManager = makeSessionManager([
      await createReadyGooglePromptCacheEntry({
        now,
        cachedContent: "cachedContents/system-cache-3",
        expireTime: expireSoon,
      }),
    ]);
    const fetchMock = createCacheFetchMock({
      name: "cachedContents/system-cache-3",
      expireTime: new Date(now + 3_600_000).toISOString(),
    });
    const { streamFn: innerStreamFn, getCapturedPayload } = createCapturingStreamFn();

    const wrapped = await preparePromptCacheStream({
      fetchMock,
      now,
      sessionManager,
      streamFn: innerStreamFn,
    });

    await invoke(wrapped);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchUrl(fetchMock)).toBe(
      "https://generativelanguage.googleapis.com/v1beta/cachedContents/system-cache-3?updateMask=ttl",
    );
    expect(fetchInit(fetchMock).method).toBe("PATCH");
    expect(innerStreamFn).toHaveBeenCalledTimes(1);
    expect(streamContext(innerStreamFn).systemPrompt).toBeUndefined();
    expect(typeof streamOptions(innerStreamFn)).toBe("object");
    expect(getCapturedPayload()?.cachedContent).toBe("cachedContents/system-cache-3");
  });

  it("cancels failed cache refresh response bodies", async () => {
    const now = 3_500_000;
    const expireSoon = new Date(now + 60_000).toISOString();
    const entries: SessionCustomEntry[] = [
      await createReadyGooglePromptCacheEntry({
        now,
        cachedContent: "cachedContents/system-cache-4",
        expireTime: expireSoon,
      }),
    ];
    const response = new Response("refresh denied", { status: 403 });
    const cancel = vi.spyOn(response.body!, "cancel").mockResolvedValue(undefined);
    const fetchMock = vi.fn(async () => response);
    const sessionManager = makeSessionManager(entries);
    const { streamFn: innerStreamFn, getCapturedPayload } = createCapturingStreamFn();

    const wrapped = await preparePromptCacheStream({
      fetchMock,
      now,
      sessionManager,
      streamFn: innerStreamFn,
    });

    await invoke(wrapped);

    expect(cancel).toHaveBeenCalledOnce();
    expect(entries).toHaveLength(1);
    expect(getCapturedPayload()?.cachedContent).toBe("cachedContents/system-cache-4");
  });

  it("skips cache requests when the process clock is invalid", async () => {
    const sessionManager = makeSessionManager();
    const fetchMock = createCacheFetchMock({
      name: "cachedContents/system-cache-invalid-clock",
      expireTime: "2030-01-01T00:00:00.000Z",
    });
    const innerStreamFn = vi.fn(() => "stream" as never);

    const wrapped = await preparePromptCacheStream({
      fetchMock,
      now: Number.NaN,
      sessionManager,
      streamFn: innerStreamFn,
    });

    await invoke(wrapped);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(innerStreamFn).toHaveBeenCalledTimes(1);
  });

  it.each([
    "missing",
    "opened",
    "text_delta",
    "thinking_start",
    "toolcall_start",
    "unrelated",
    "retry-failed",
  ] as const)("only retries a rejected managed handle before output (%s)", async (scenario) => {
    const model = makeGoogleModel();
    const sessionManager = makeSessionManager();
    const fetchMock = createCacheFetchMock({
      name: "cachedContents/fresh",
      expireTime: new Date(Date.now() + 60_000).toISOString(),
    });
    vi.spyOn(providerFetch, "buildGuardedModelFetch").mockReturnValue(fetchMock);
    const requests: Record<string, unknown>[] = [];
    const tools = [{ name: "lookup", description: "Lookup", parameters: Type.Object({}) }];
    const context = { systemPrompt: "Follow policy.", messages: [], tools };
    const streamFn: StreamFn = async (target, input, options) => {
      const payload = { tools: input.tools, systemInstruction: input.systemPrompt };
      await options?.onPayload?.(payload, target);
      requests.push(payload);
      return createQueuedAssistantStream((push) => {
        if (requests.length === 1 || scenario === "retry-failed") {
          const error = makeAssistantMessageFixture({
            content: [],
            errorMessage: scenario === "unrelated" ? "Model not found" : "CachedContent not found",
          });
          if (scenario !== "missing") {
            push({ type: "start", partial: error });
          }
          if (scenario === "text_delta") {
            push({ type: scenario, contentIndex: 0, delta: "Partial", partial: error });
          } else if (scenario === "thinking_start" || scenario === "toolcall_start") {
            push({ type: scenario, contentIndex: 0, partial: error });
          }
          push({ type: "error", reason: "error", error });
        } else {
          const message = makeAssistantMessageFixture({ stopReason: "stop", content: [] });
          push({ type: "start", partial: message });
          push({ type: "done", reason: "stop", message });
        }
      });
    };
    const wrapped = expectDefined(
      await prepareGooglePromptCacheStreamFn({
        streamFn,
        model,
        provider: model.provider,
        modelId: model.id,
        sessionManager,
        apiKey: "gemini-api-key",
        resolveCachePreference: () => ({ retention: "short" }),
      }),
      "cache wrapper",
    );
    const stream = await wrapped(model, context, {});
    const events = [];
    for await (const event of stream) {
      events.push(event.type);
    }
    expect(requests[0]).toMatchObject({ cachedContent: "cachedContents/fresh" });
    if (scenario !== "missing" && scenario !== "opened" && scenario !== "retry-failed") {
      expect(requests).toHaveLength(1);
      expect(events).toEqual(
        scenario === "unrelated" ? ["start", "error"] : ["start", scenario, "error"],
      );
      return;
    }
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual({ tools, systemInstruction: context.systemPrompt });
    expect(events).toEqual(["start", scenario === "retry-failed" ? "error" : "done"]);
    expect((await stream.result()).stopReason).toBe(scenario === "retry-failed" ? "error" : "stop");
    await (await wrapped(model, context, {})).result();
    expect(requests[2]).toEqual(requests[1]);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    { extraParams: {}, expected: "long" },
    { extraParams: { cacheRetention: "short" }, expected: "short" },
    { extraParams: { cachedContent: "cachedContents/operator" }, expected: undefined },
  ])("reports effective Gemini retention with $extraParams", async ({ extraParams, expected }) => {
    const { withPreparedEmbeddedAttemptTransport } =
      await import("./run/attempt-stream-settle.test-support.js");
    await withPreparedEmbeddedAttemptTransport(
      {
        label: "gemini-cache-reporting",
        model: makeGoogleModel(),
        runtimeHandle: { provider: "google", plugin: { id: "google", label: "Google", auth: [] } },
        attemptOverrides: {
          runtimePlan: {
            auth: { selectedAuthMode: "api_key" },
            transport: {
              resolveExtraParams: () => extraParams,
              resolveCachePreference: () => ({ retention: "long" }),
            },
          },
        },
      },
      async ({ transport }) => {
        expect(transport.effectivePromptCacheRetention).toBe(expected);
      },
    );
  });

  it("uses the selected profile only for matching Gemini requests without an override", async () => {
    const model = makeGoogleModel();
    const route = { model, modelId: model.id, provider: model.provider };
    const profile = prepareOpenClawModelProfiles(
      {
        schemaVersion: 2,
        profiles: [
          {
            apiVersion: "agentprofiles.io/v2",
            kind: "AgentProfile",
            metadata: { namespace: "fixture", name: "google" },
            spec: {
              common: { behavior: { chat: { defaults: { cache: { retention: "long" } } } } },
            },
          },
        ],
        bindings: [],
      },
      { fallbackProfileId: "fixture/google" },
    )({
      providerId: model.provider,
      canonicalModelId: model.id,
      runtime: "embedded",
      task: "chat",
    });
    const fetchMock = createCacheFetchMock({
      name: "cachedContents/profile",
      expireTime: new Date(Date.now() + 3_600_000).toISOString(),
    });
    vi.spyOn(providerFetch, "buildGuardedModelFetch").mockReturnValue(fetchMock);
    const { streamFn, getCapturedPayload } = createCapturingStreamFn();
    const params = {
      ...route,
      streamFn,
      apiKey: "gemini-api-key",
      sessionManager: makeSessionManager(),
      resolveCachePreference: createModelProfileCacheResolver(route, () => profile),
    };
    for (const extraParams of [
      { cacheRetention: "none" },
      { cacheRetention: "invalid" },
      { cachedContent: "cachedContents/operator" },
    ]) {
      expect(await prepareGooglePromptCacheStreamFn({ ...params, extraParams })).toBeUndefined();
    }
    const wrapped = expectDefined(
      await prepareGooglePromptCacheStreamFn(params),
      "profile wrapper",
    );
    await wrapped(makeGoogleModel("gemini-2.5-flash"), { systemPrompt: "Policy", messages: [] });
    await invoke(wrapped, undefined, { cacheRetention: "none" });
    expect(fetchMock).not.toHaveBeenCalled();
    await invoke(wrapped);
    expect(fetchMock).toHaveBeenCalledOnce();
    const body = fetchInit(fetchMock).body;
    if (typeof body !== "string") {
      throw new Error("Expected a JSON cache request body");
    }
    expect(JSON.parse(body)).toMatchObject({ ttl: "3600s" });
    expect(getCapturedPayload()?.cachedContent).toBe("cachedContents/profile");
  });

  it.each([{ cacheRetention: "short" }, { cacheControlTtl: "5m" }])(
    "does not inherit a prior short cache when retention is omitted or disabled (%j)",
    async (extraParams) => {
      const model = makeGoogleModel();
      const now = 1_000_000;
      vi.spyOn(Date, "now").mockReturnValue(now);
      const fetchMock = createCacheFetchMock({
        name: "cachedContents/short",
        expireTime: new Date(now + 300_000).toISOString(),
      });
      vi.spyOn(providerFetch, "buildGuardedModelFetch").mockReturnValue(fetchMock);
      const sessionManager = makeSessionManager();
      const { streamFn, getCapturedPayload } = createCapturingStreamFn();
      const params = {
        apiKey: "gemini-api-key",
        model,
        modelId: model.id,
        provider: "google",
        sessionManager,
        streamFn,
      };
      const wrapped = await prepareGooglePromptCacheStreamFn({
        ...params,
        extraParams,
        resolveCachePreference: () => ({ retention: "long" }),
      });
      await invoke(expectDefined(wrapped, "short cache wrapper"));
      const body = fetchInit(fetchMock).body;
      if (typeof body !== "string") {
        throw new Error("Expected a JSON cache request body");
      }
      expect(JSON.parse(body)).toMatchObject({ ttl: "300s" });
      expect(getCapturedPayload()?.cachedContent).toBe("cachedContents/short");
      expect(sessionManager.getEntries()).toMatchObject([
        { data: { status: "ready", cacheRetention: "short" } },
      ]);

      expect(await prepareGooglePromptCacheStreamFn(params)).toBeUndefined();
      expect(
        await prepareGooglePromptCacheStreamFn({
          ...params,
          extraParams: { cacheRetention: "none", cacheControlTtl: "5m" },
        }),
      ).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(sessionManager.getEntries()).toHaveLength(1);
    },
  );

  it("bypasses automatic validation for explicit cachedContent", async () => {
    const fetchMock = vi.fn();
    vi.spyOn(providerFetch, "buildGuardedModelFetch").mockReturnValue(fetchMock);
    vi.spyOn(Date, "now").mockReturnValue(0);

    const wrapped = await prepareGooglePromptCacheStreamFn({
      apiKey: "gemini-api-key",
      extraParams: {
        cacheRetention: "long",
        cachedContent: "cachedContents/operator?supplied#verbatim",
      },
      model: makeGoogleModel(),
      modelId: "gemini-3.1-pro-preview",
      provider: "google",
      sessionManager: makeSessionManager(),
      streamFn: vi.fn(() => "stream" as never),
    });

    expect(wrapped).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("bounds an oversized cache-refresh response body instead of buffering it", async () => {
    const now = 4_500_000;
    const expireSoon = new Date(now + 60_000).toISOString();
    const sessionManager = makeSessionManager([
      await createReadyGooglePromptCacheEntry({
        now,
        cachedContent: "cachedContents/system-cache-overflow",
        expireTime: expireSoon,
      }),
    ]);
    const { response, cancel } = createOversizedJsonResponse();
    const fetchMock = vi.fn(async () => response);
    const { streamFn: innerStreamFn, getCapturedPayload } = createCapturingStreamFn();

    const wrapped = await preparePromptCacheStream({
      fetchMock,
      now,
      sessionManager,
      streamFn: innerStreamFn,
    });

    await invoke(wrapped);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchUrl(fetchMock)).toBe(
      "https://generativelanguage.googleapis.com/v1beta/cachedContents/system-cache-overflow?updateMask=ttl",
    );
    expect(fetchInit(fetchMock).method).toBe("PATCH");
    expect(cancel).toHaveBeenCalledOnce();
    expect(getCapturedPayload()?.cachedContent).toBe("cachedContents/system-cache-overflow");
  });
});

it("propagates the caller abort reason without persisting failure or streaming", async () => {
  const reason = new Error("caller cancelled");
  const controller = new AbortController();
  controller.abort(reason);
  const entries: SessionCustomEntry[] = [];
  const innerStreamFn = vi.fn();
  const wrapped = await preparePromptCacheStream({
    fetchMock: vi.fn(async () => {
      throw new DOMException("fetch aborted", "AbortError");
    }),
    now: 1_000_000,
    sessionManager: makeSessionManager(entries),
    signal: controller.signal,
    streamFn: innerStreamFn,
  });

  await expect(invoke(wrapped)).rejects.toBe(reason);
  expect(entries).toHaveLength(0);
  expect(innerStreamFn).not.toHaveBeenCalled();
});
it.each(["api-key", "header"])(
  "keeps unregistered %s sentinel failures outside optional cache handling",
  async (scope) => {
    const unknownSentinel = "oc-sent-v2.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.end";
    const innerStreamFn = vi.fn();
    const fetchMock = vi.fn();
    const model = makeGoogleModel();
    const headers = { ...model.headers, Authorization: `Bearer ${unknownSentinel}` };
    const wrapped = await preparePromptCacheStream({
      apiKey: scope === "api-key" ? unknownSentinel : "gemini-api-key",
      model: scope === "header" ? { ...model, headers } : model,
      fetchMock,
      now: 1_000_000,
      sessionManager: makeSessionManager(),
      streamFn: innerStreamFn,
    });

    await expect(
      Promise.resolve().then(() =>
        wrapped?.(
          scope === "header" ? { ...model, headers } : model,
          { systemPrompt: `Follow policy.${SYSTEM_PROMPT_CACHE_BOUNDARY}`, messages: [] },
          {},
        ),
      ),
    ).rejects.toThrow("is not registered in this process");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(innerStreamFn).not.toHaveBeenCalled();
  },
);
it("propagates writer-claim rebound while recording cache failure", async () => {
  const rebound = new SessionTranscriptWriterClaimReboundError();
  const innerStreamFn = vi.fn();
  const wrapped = await preparePromptCacheStream({
    fetchMock: vi.fn(async () => new Response("denied", { status: 403 })),
    now: 1_000_000,
    sessionManager: {
      appendCustomEntryAsync: vi.fn(async () => {
        throw rebound;
      }),
      getEntries: () => [],
    },
    streamFn: innerStreamFn,
  });

  await expect(invoke(wrapped)).rejects.toBe(rebound);
  expect(innerStreamFn).not.toHaveBeenCalled();
});
it("does not swallow primary stream failures after cache degradation", async () => {
  const primaryFailure = new Error("primary stream failed");
  const innerStreamFn = vi.fn(async () => {
    throw primaryFailure;
  }) as unknown as StreamFn;
  const wrapped = await preparePromptCacheStream({
    fetchMock: vi.fn(async () => new Response("denied", { status: 403 })),
    now: 1_000_000,
    sessionManager: makeSessionManager(),
    streamFn: innerStreamFn,
  });

  await expect(invoke(wrapped)).rejects.toBe(primaryFailure);
});
