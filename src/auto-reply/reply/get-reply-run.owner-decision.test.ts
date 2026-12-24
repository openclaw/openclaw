import "./get-reply-run.runtime-mocks.test-support.js";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { testing as controllerTesting } from "../../sessions/session-controller.test-support.js";
import { bindCommandOwnerAuthority } from "../command-owner-authority.js";
import { buildTerminalAgentRunFailureReplyPayload } from "./agent-runner-failure-reply.js";
import { runReplyAgent } from "./agent-runner-run.js";
import { runPreparedReply } from "./get-reply-run.js";
import {
  baseParams,
  cleanupPreparedReplyFixtures,
  createPreparedReplyTurn,
} from "./get-reply-run.test-support.js";

describe("runPreparedReply owner decision", () => {
  afterEach(async () => {
    await cleanupPreparedReplyFixtures();
    controllerTesting.resetSessionControllerForTest();
  });

  it("runs a provided reply operation with the owner decision its commands used", async () => {
    const sessionId = "session-owner-decision";
    const operation = createReplyOperation({
      sessionId,
      sessionKey: "session-key",
      resetTriggered: false,
    });
    const params = baseParams({
      isNewSession: false,
      sessionId,
      opts: { replyOperation: operation } as never,
    });
    params.command = { ...params.command, senderIsOwner: true };
    bindCommandOwnerAuthority(params.ctx, { isCurrent: () => false });
    try {
      await expect(runPreparedReply(params)).resolves.toEqual({ text: "ok" });
      const call = expectDefined(vi.mocked(runReplyAgent).mock.calls.at(-1)?.[0], "run call");
      expect(call.followupRun.run.senderIsOwner).toBe(true);
    } finally {
      operation.complete();
    }
  });

  it.each([
    [
      "discord",
      "direct",
      "operator.read",
      "https://gateway.example",
      " [View logs](<https://gateway.example/control/logs>)",
    ],
    [
      "signal",
      "direct",
      "operator.admin",
      "https://gateway.example",
      " View logs: https://gateway.example/control/logs",
    ],
    ["discord", "direct", "operator.sessions.read", "https://gateway.example", ""],
    ["discord", "channel", "operator.admin", "https://gateway.example", ""],
    ["discord", "direct", "operator.read", "https://127.0.0.1", ""],
    ["discord", "direct", "operator.read", undefined, ""],
  ] as const)(
    "prepares unknown failure recovery for %s %s with %s at %s",
    async (channel, chatType, scope, publicOrigin, action) => {
      const params = baseParams({
        ...createPreparedReplyTurn("What happened?", {
          Provider: channel,
          Surface: channel,
          OriginatingChannel: channel,
          OriginatingTo: "123",
          ChatType: chatType,
        }),
        cfg: { gateway: { publicOrigin, controlUi: { basePath: "/control" } } },
        opts: {
          providerNoticeDeliveryChannel: channel,
          operatorAuthority: createTestOperatorAuthority({
            profileId: "reader",
            canonicalIdentity: { profileId: "reader" },
            scopes: [scope],
            channelRecoverySource: { reference: { version: 1, id: "linked-source" } },
          }),
        },
      });
      params.command = { ...params.command, channel, surface: channel };
      vi.mocked(runReplyAgent).mockResolvedValueOnce(
        buildTerminalAgentRunFailureReplyPayload({
          replyExpectation: "required",
          visibleReplyDelivered: false,
        }),
      );
      expect(await runPreparedReply(params)).toMatchObject({
        isError: true,
        text: "OpenClaw couldn’t finish this reply." + action,
      });
    },
  );

  it.each([
    { name: "same-chat authorized source", destination: "telegram", authorized: true },
    { name: "same-chat unauthorized source", destination: "telegram", authorized: false },
    { name: "redirected from an authorized source", destination: "signal", authorized: true },
  ])("only offers executable text commands to the $name", async ({ destination, authorized }) => {
    const params = baseParams({
      ...createPreparedReplyTurn("What happened?", {
        Provider: "telegram",
        Surface: "telegram",
        OriginatingChannel: "telegram",
        OriginatingTo: "123",
        ChatType: "direct",
        CommandAuthorized: authorized,
      }),
      opts: { providerNoticeDeliveryChannel: destination },
    });
    params.command = {
      ...params.command,
      channel: "telegram",
      surface: "telegram",
      isAuthorizedSender: authorized,
    };
    vi.mocked(runReplyAgent).mockResolvedValueOnce({
      isError: true,
      text: "Provider diagnostic fixture",
      failure: { provider: "example-provider", failoverReason: "billing" },
    });
    const result = await runPreparedReply(params);
    expect(result).toMatchObject({ isError: true });
    const text = result && !Array.isArray(result) ? result.text : undefined;
    expect(text?.startsWith("> ")).toBe(destination === "telegram");
    expect(text?.includes("Send /model to choose another model.")).toBe(
      destination === "telegram" && authorized,
    );
    expect(text).not.toMatch(/Settings|Provider diagnostic fixture/);
  });
});
