import { providerToolActivityObserver } from "@openclaw/ai/internal/shared";
import { createAssistantMessageEventStream } from "@openclaw/llm-core/event-stream";
import { expect, it, vi } from "vitest";
import { createSubscribedSessionHarness } from "./embedded-agent-subscribe.e2e-harness.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";

it.each(["completed", "failed"] as const)(
  "delivers %s provider activity to the host, not the public stream",
  async (status) => {
    const onAgentEvent = vi.fn();
    const { session, subscription } = createSubscribedSessionHarness({
      runId: "hosted-fetch",
      onAgentEvent,
    });
    session.agent.getApiKey = () => "fixture";
    session.agent.streamFn = (_model, _context, options) => {
      const observer = providerToolActivityObserver.get(options);
      expect(observer).toBeTypeOf("function");
      for (const phase of ["running", status] as const) {
        observer?.({
          type: "provider_tool_activity",
          toolName: "web_fetch",
          toolCallId: "srvtoolu_fetch",
          status: phase,
        });
      }
      const message = makeAgentAssistantMessage({ content: [{ type: "text", text: "Done." }] });
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: "stop", message });
      return stream;
    };
    try {
      await session.agent.prompt("Read a page");
      expect(onAgentEvent.mock.calls.map(([event]) => event)).toMatchObject([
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
    } finally {
      subscription.unsubscribe();
    }
    expect(providerToolActivityObserver.get(session.agent)).toBeUndefined();
  },
);
