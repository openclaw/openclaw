import { describe, expect, it, vi } from "vitest";
import { setReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import { createChatSendReplyFinalizationAuthority } from "./chat-send-delivery-authority.js";
import type { GatewayRequestContext } from "./types.js";

describe("settled WebChat reply delivery authority", () => {
  it("withholds a reply whose writer was replaced and logs the run, session and new writer", async () => {
    const warn = vi.fn<GatewayRequestContext["logGateway"]["warn"]>();
    const unauthorized = vi.fn();
    const payload = setReplyPayloadMetadata(
      { text: "The tool run finished." },
      {
        sessionWriterDeliveryAuthority: {
          expectedSessionId: "session-1",
          expectedWriterRunId: "run-1",
          sessionKey: "main",
          readCurrentSession: () => ({ sessionId: "session-1", activeWriterRunId: "run-2" }),
        },
      },
    );
    const authority = await createChatSendReplyFinalizationAuthority(
      {
        accountId: undefined,
        context: { logGateway: { warn } } as unknown as GatewayRequestContext,
        terminalEntry: undefined,
        emitFirstAssistantServerTiming: () => {},
        session: {
          agentId: "main",
          backingSessionId: "session-1",
          cfg: {},
          clientRunId: "run-1",
          sessionKey: "main",
          sessionLoadOptions: {},
        },
      },
      [payload],
      unauthorized,
    );

    expect(authority.authorizeDelivery("broadcast")).toBe(false);
    expect(unauthorized).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "webchat settled final reply skipped: session writer changed before broadcast",
      { runId: "run-1", sessionId: "session-1", activeWriterRunId: "run-2" },
    );
    authority.release();
  });
});
