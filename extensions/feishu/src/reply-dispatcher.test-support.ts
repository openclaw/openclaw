import { resolveMarkdownTableMode } from "openclaw/plugin-sdk/markdown-table-runtime";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  chunkMarkdownTextWithMode,
  chunkTextWithMode,
  resolveChunkMode,
  resolveTextChunkLimit,
} from "openclaw/plugin-sdk/reply-chunking";
import { createPluginRuntimeStore, type PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import * as ssrfRuntime from "openclaw/plugin-sdk/ssrf-runtime";
import { convertMarkdownTables } from "openclaw/plugin-sdk/text-chunking";
import { afterEach, beforeEach, vi } from "vitest";
import { FeishuConfigSchema } from "./config-schema.js";
import type { FeishuConfig } from "./types.js";

export function createReplyAccount(
  renderMode: "auto" | "card",
  streamingMode: "off" | "partial",
  domain: "feishu" | "lark",
  overrides: Partial<FeishuConfig> = {},
) {
  return {
    accountId: "main",
    appId: "app_id",
    appSecret: "app_secret",
    domain,
    config: FeishuConfigSchema.parse({
      renderMode,
      streaming: { mode: streamingMode },
      ...overrides,
    }),
  };
}

export function installReplyRuntime(fullChunking = false) {
  const store = createPluginRuntimeStore<PluginRuntime>({
    pluginId: "feishu",
    errorMessage: "Feishu runtime not initialized",
  });
  const previous = store.tryGetRuntime();
  const runtime = createPluginRuntimeMock();
  Object.assign(runtime.channel.text, {
    resolveTextChunkLimit,
    resolveChunkMode,
    chunkMarkdownTextWithMode,
    convertMarkdownTables,
    resolveMarkdownTableMode: () => "preserve",
    ...(fullChunking ? { chunkTextWithMode, resolveMarkdownTableMode } : {}),
  });
  store.setRuntime(runtime);
  return () => {
    if (previous) {
      store.setRuntime(previous);
    } else {
      store.clearRuntime();
    }
  };
}

export function useCardPreviewClock() {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
}

type CreateDispatcher = typeof import("./reply-dispatcher.js").createFeishuReplyDispatcher;

export function createCardPreview(createPlan: CreateDispatcher, appId: string, cardId: string) {
  const publishedTexts: unknown[] = [];
  vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockImplementation(async ({ url, init }) => {
    const path = new URL(url).pathname;
    if (typeof init?.body !== "string") {
      throw new Error("Expected a serialized Feishu request body");
    }
    const body: Record<string, unknown> = JSON.parse(init.body);
    if (path.endsWith("/elements/content/content")) {
      publishedTexts.push(body.content);
    }
    const data = path.includes("/auth/")
      ? { tenant_access_token: "owned-fixture-token", expire: 7200 }
      : { data: { card_id: cardId } };
    return {
      response: Response.json({ code: 0, ...data }),
      finalUrl: url,
      release: async () => {},
    };
  });
  const restoreRuntime = installReplyRuntime();
  const feishu = {
    appId,
    appSecret: "owned-fixture-secret",
    typingIndicator: false,
    renderMode: "card",
    streaming: { mode: "partial" },
  };
  const { dispatcherOptions: lifecycle, replyOptions: reply } = createPlan({
    cfg: { channels: { feishu } },
    agentId: "main",
    chatId: "oc_owned_chat",
    sendTarget: "oc_owned_chat",
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
  });
  return { lifecycle, reply, publishedTexts, restoreRuntime };
}

export function blockReplyParams(config: {
  renderMode: "auto" | "card";
  streaming: { mode: "off" | "partial"; block: { enabled: boolean } };
}): Parameters<CreateDispatcher>[0] {
  return {
    cfg: {
      channels: {
        feishu: { appId: "test-app", appSecret: "test-secret", ...config },
      },
    },
    agentId: "agent",
    chatId: "oc_chat",
    sendTarget: "oc_chat",
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
  };
}
