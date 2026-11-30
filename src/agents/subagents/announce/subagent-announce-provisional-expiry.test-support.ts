// A wait expiry observes the waiter, not a failure of its child. These cases
// exercise the current delivery owner when the requester has no visible update.
import { expect, it, vi } from "vitest";
import type { callGateway as runtimeCallGateway } from "../../../gateway/call.js";
import type { sendMessage as runtimeSendMessage } from "../../../infra/outbound/message.js";
import {
  expectRecordFields,
  taskCompletionEvents,
} from "../../subagent-test-fixtures.test-helpers.js";
import {
  createSendMessageMock,
  type deliverSubagentAnnouncement,
} from "./subagent-announce-delivery.test-support.js";

type AnnouncementInput = Parameters<typeof deliverSubagentAnnouncement>[0];

export function registerProvisionalExpiryDeliveryTests(params: {
  createGatewayMock: (
    response?: Record<string, unknown> | Error,
    onCall?: () => void,
  ) => typeof runtimeCallGateway;
  deliverDiscordDirectMessageCompletion: (
    fixture: Partial<AnnouncementInput> & {
      callGateway: typeof runtimeCallGateway;
      sendMessage?: typeof runtimeSendMessage;
    },
  ) => ReturnType<typeof deliverSubagentAnnouncement>;
}) {
  const { createGatewayMock, deliverDiscordDirectMessageCompletion } = params;
  // Wait expiry observes only the waiter, not failure of its child. Exercise
  // the actual DM route after the requester supplies no delivered update.
  it.each([
    { response: "silent", disposition: "still-running", failedChild: false },
    { response: "synthesis error", disposition: "still-running", failedChild: false },
    { response: "silent", disposition: "exited", failedChild: true },
    { response: "synthesis error", disposition: "exited", failedChild: true },
    { response: "silent", disposition: "killed", failedChild: true },
    { response: "synthesis error", disposition: "killed", failedChild: true },
  ] as const)(
    "distinguishes provisional expiry from terminal failure for $response / $disposition",
    async ({ response, disposition, failedChild }) => {
      const requesterError = "requester synthesis unavailable";
      // Exact silence is published as `meta.terminalReply`; it is no longer
      // inferred from a `NO_REPLY` payload, so state the parent's silence the
      // way the runtime states it.
      const callGateway = createGatewayMock({
        status: "ok",
        result: { payloads: [], meta: { terminalReply: { disposition: "silent" } } },
      });
      if (response === "synthesis error") {
        vi.mocked(callGateway).mockRejectedValue(new Error(requesterError));
      }
      const sendMessage = createSendMessageMock();
      const childSessionKey = "agent:worker:subagent:provisional-expiry";
      const result = await deliverDiscordDirectMessageCompletion({
        callGateway,
        sendMessage,
        sourceTool: "subagent_announce",
        sourceSessionKey: childSessionKey,
        internalEvents: taskCompletionEvents({
          childSessionKey,
          childSessionId: "provisional-expiry-session",
          status: "timeout",
          statusLabel: failedChild ? "timed out" : "wait expired; child stop NOT observed",
          disposition,
          result: failedChild
            ? "(no output)"
            : "(no output observed before this wait expired; the child may still be working — re-check before acting on this)",
          noVisibleResult: true,
        }),
      });

      expect(callGateway).toHaveBeenCalledOnce();
      // Current main settles successful parent consumption even when the parent
      // intentionally stays silent. Neither a provisional event nor an empty
      // terminal event authorizes synthetic failure text on its own.
      expect(sendMessage).not.toHaveBeenCalled();
      expect(result.requesterVisibleFinalDelivered).toBeUndefined();
      if (response === "synthesis error") {
        expectRecordFields(result, { delivered: false, path: "direct" });
        expect(result.error).toContain(requesterError);
      } else {
        expectRecordFields(result, { delivered: true, path: "direct" });
        expect(result.error).toBeUndefined();
      }
    },
  );
}
