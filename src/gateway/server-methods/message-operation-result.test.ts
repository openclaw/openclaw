import { beforeEach, expect, it, vi } from "vitest";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { createMessageActionRuntimeAuthority } from "./message-action-context.js";
import {
  createGatewayInflightFailure,
  scheduleDeliveredSourceReplyTranscriptMirror,
} from "./message-operation-result.js";
import { makeContext } from "./send.test-support.js";
import type { GatewayRequestContext } from "./types.js";

const sourceReplyMirrorMock = vi.hoisted(() => vi.fn());
vi.mock("../../infra/outbound/source-reply-mirror.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../infra/outbound/source-reply-mirror.js")>();
  return {
    ...actual,
    mirrorDeliveredSourceReplyToTranscript: sourceReplyMirrorMock,
  };
});

beforeEach(() => {
  sourceReplyMirrorMock.mockReset();
});

it.each(["handoff", "authorization"] as const)(
  "preserves the structured channel refusal from %s",
  (source) => {
    const refusal = errorShape(
      ErrorCodes.FORBIDDEN,
      "Channel access was removed. Review the channel access settings.",
      { details: { reason: "CHANNEL_ACCESS_REMOVED" } },
    );
    const cause = new SessionMutationAuthorizationChangedError(refusal);
    const authority = createMessageActionRuntimeAuthority({
      client: null,
      request: { action: "send", params: {} },
      sessionMutationCommitGuard: () => {
        throw cause;
      },
    });
    const result = createGatewayInflightFailure(
      {
        context: makeContext(),
        dedupeKey: undefined,
        channel: "discord",
        err: source === "handoff" ? cause : new Error("Delivery preparation failed"),
      },
      () => authority.authorize(),
    );
    expect(result).toMatchObject({ ok: false, error: refusal });
  },
);

const sourceReplyMirrorParams = {
  action: "send",
  channel: "telegram",
  actionParams: { target: "chat-456", message: "status update" },
  cfg: {},
  sessionKey: "agent:main:telegram:direct:chat-123",
  sourceReplyFinal: true,
  toolContext: { currentChannelProvider: "telegram", currentChannelId: "chat-123" },
} satisfies Parameters<typeof scheduleDeliveredSourceReplyTranscriptMirror>[0]["mirror"];

function mirrorTestContext(): { context: GatewayRequestContext; warn: ReturnType<typeof vi.fn> } {
  const warn = vi.fn();
  return {
    context: { ...makeContext(), logGateway: { warn } } as unknown as GatewayRequestContext,
    warn,
  };
}

it("stays quiet when a source reply mirror is intentionally skipped", async () => {
  sourceReplyMirrorMock.mockResolvedValueOnce({ mirrored: false, reason: "target-mismatch" });
  const { context, warn } = mirrorTestContext();

  await scheduleDeliveredSourceReplyTranscriptMirror({
    context,
    mirror: sourceReplyMirrorParams,
  });

  expect(warn).not.toHaveBeenCalled();
});

it("warns with the transcript rejection reason", async () => {
  sourceReplyMirrorMock.mockResolvedValueOnce({
    mirrored: false,
    reason: "transcript-rejected",
    detail: "blocked by policy",
    code: "blocked",
  });
  const { context, warn } = mirrorTestContext();

  await scheduleDeliveredSourceReplyTranscriptMirror({
    context,
    mirror: sourceReplyMirrorParams,
  });

  expect(warn).toHaveBeenCalledWith(
    "Final source reply was delivered but could not be mirrored to the chat history.",
    expect.objectContaining({
      reason: "blocked by policy",
      code: "blocked",
      channel: "telegram",
      sessionKey: sourceReplyMirrorParams.sessionKey,
    }),
  );
});
