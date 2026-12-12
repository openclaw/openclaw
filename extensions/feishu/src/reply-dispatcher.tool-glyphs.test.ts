import { projectAgentToolActivity } from "openclaw/plugin-sdk/agent-harness-runtime";
import * as ssrfRuntime from "openclaw/plugin-sdk/ssrf-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFeishuReplyDispatcher } from "./reply-dispatcher.js";
import { installReplyRuntime } from "./reply-dispatcher.test-support.js";

const message = vi.hoisted(() => ({
  create: vi.fn(async () => ({ code: 0, data: { message_id: "om_tool_glyph" } })),
  delete: vi.fn(async () => ({ code: 0 })),
}));

vi.mock("./client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client.js")>()),
  createFeishuClient: () => ({ im: { message } }),
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([
  { name: "exec", toolCallId: "exec-1", expected: "🛠️ Exec" },
  { name: "web_search", toolCallId: "search-1", expected: "🔎 Web Search" },
] as const)(
  "puts $expected on the streaming card status line",
  async ({ name, toolCallId, expected }) => {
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
        : { data: { card_id: "owned-tool-glyph-card" } };
      return {
        response: Response.json({ code: 0, ...data }),
        finalUrl: url,
        release: async () => {},
      };
    });
    const restoreRuntime = installReplyRuntime();
    const { dispatcherOptions: lifecycle, replyOptions: reply } = createFeishuReplyDispatcher({
      cfg: {
        channels: {
          feishu: {
            appId: `owned-tool-glyph-${name}`,
            appSecret: "owned-fixture-secret",
            typingIndicator: false,
            renderMode: "card",
            streaming: { mode: "partial" },
          },
        },
      },
      agentId: "main",
      chatId: "oc_owned_chat",
      sendTarget: "oc_owned_chat",
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    });
    try {
      await lifecycle.onReplyStart?.();
      await reply.onItemEvent?.(projectAgentToolActivity({ name, toolCallId, phase: "start" }));
      await vi.advanceTimersByTimeAsync(160);
      expect(publishedTexts.at(-1)).toContain(expected);
    } finally {
      await lifecycle.onIdle?.();
      lifecycle.onCleanup?.();
      restoreRuntime();
    }
  },
);
