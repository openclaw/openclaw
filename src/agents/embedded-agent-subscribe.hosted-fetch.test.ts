import { expect, it, vi } from "vitest";
import {
  createMessageUpdateContext,
  updateMessage,
} from "./embedded-agent-subscribe.handlers.messages.test-helpers.js";

it.each(["completed", "failed"] as const)(
  "projects hosted fetch as one %s UI activity without exposing its payload",
  async (status) => {
    const onAgentEvent = vi.fn();
    const ctx = createMessageUpdateContext({ onAgentEvent });
    for (const phase of ["running", status]) {
      await updateMessage(ctx, {
        message: { role: "assistant", content: [] },
        assistantMessageEvent: {
          type: "provider_tool_activity",
          toolName: "web_fetch",
          toolCallId: "srvtoolu_fetch",
          status: phase,
          input: { url: "private-query-string" },
          result: "large-document-body",
        },
      });
    }
    const events = onAgentEvent.mock.calls.map(([event]) => event);
    expect(events).toMatchObject([
      {
        stream: "item",
        data: {
          itemId: "tool:srvtoolu_fetch",
          name: "web_fetch",
          phase: "start",
          status: "running",
        },
      },
      {
        stream: "item",
        data: { itemId: "tool:srvtoolu_fetch", name: "web_fetch", phase: "end", status },
      },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/private-query-string|large-document-body/);
  },
);
