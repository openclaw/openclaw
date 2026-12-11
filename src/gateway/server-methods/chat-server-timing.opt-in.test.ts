import { afterEach, expect, it, vi } from "vitest";
import { createOperatorChatSendServerTiming } from "./chat-server-timing.js";

afterEach(() => vi.unstubAllEnvs());

it.each([undefined, "1"])("only emits operator send timing with trace %s", (flag) => {
  vi.stubEnv("OPENCLAW_GATEWAY_CHAT_SEND_TIMING_TRACE", flag);
  const broadcastToConnIds = vi.fn();
  const timing = createOperatorChatSendServerTiming({
    context: { broadcastToConnIds },
    client: {
      connId: "conn-test",
      connect: { client: { id: "openclaw-control-ui", mode: "webchat" } },
    } as NonNullable<Parameters<typeof createOperatorChatSendServerTiming>[0]["client"]>,
    request: { chatSendReceivedAtMs: 0 },
    session: {
      clientRunId: "run",
      sessionKey: "agent:main:main",
      agentId: "main",
      sessionLoadMs: 0,
    },
    timing: { chatSendAckedAtMs: 0 },
  });
  timing.emit("dispatch-started");
  timing.emitFirstAssistant();
  expect(broadcastToConnIds).toHaveBeenCalledTimes(flag ? 2 : 0);
});
