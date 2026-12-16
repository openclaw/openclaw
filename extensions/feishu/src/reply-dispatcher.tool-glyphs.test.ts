import { projectAgentToolActivity } from "openclaw/plugin-sdk/agent-harness-runtime";
import { expect, it, vi } from "vitest";
import { createFeishuReplyDispatcher } from "./reply-dispatcher.js";
import { createCardPreview, useCardPreviewClock } from "./reply-dispatcher.test-support.js";

const message = vi.hoisted(() => ({
  create: vi.fn(async () => ({ code: 0, data: { message_id: "om_tool_glyph" } })),
  delete: vi.fn(async () => ({ code: 0 })),
}));

vi.mock("./client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client.js")>()),
  createFeishuClient: () => ({ im: { message } }),
}));

useCardPreviewClock();

it.each([
  { name: "exec", toolCallId: "exec-1", expected: "🛠️ Exec" },
  { name: "web_search", toolCallId: "search-1", expected: "🔎 Web Search" },
] as const)(
  "puts $expected on the streaming card status line",
  async ({ name, toolCallId, expected }) => {
    const { lifecycle, reply, publishedTexts, restoreRuntime } = createCardPreview(
      createFeishuReplyDispatcher,
      `owned-tool-glyph-${name}`,
      "owned-tool-glyph-card",
    );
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
