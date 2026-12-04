import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { finalizeInboundContext } from "./inbound-context.js";
import { resolveVisibleRepliesPolicy } from "./dispatch-from-config.harness-defaults.js";

describe("resolveVisibleRepliesPolicy", () => {
  const cfg = {
    agents: {
      defaults: {
        model: {
          primary: "openai-codex/gpt-5.4",
        },
      },
    },
  } as OpenClawConfig;

  const ctx = finalizeInboundContext({
    Body: "halo",
    From: "telegram:245083925",
    To: "telegram:245083925",
    Provider: "telegram",
    Surface: "telegram",
    ChatType: "direct",
  });

  it("skips harness visibleReplies defaults for ACP sessions", async () => {
    const policy = await resolveVisibleRepliesPolicy({
      cfg,
      chatType: "direct",
      ctx,
      sessionAgentId: "main",
      sessionKey: "agent:main:acp:82632b12-006a-42c2-a7f1-b636bbe6ca4c",
    });

    expect(policy.configuredVisibleReplies).toBeUndefined();
    expect(policy.harnessDefaultVisibleReplies).toBeUndefined();
  });

  it("still respects explicit messages.visibleReplies for ACP sessions", async () => {
    const policy = await resolveVisibleRepliesPolicy({
      cfg: {
        ...cfg,
        messages: { visibleReplies: "message_tool" },
      },
      chatType: "direct",
      ctx,
      sessionAgentId: "main",
      sessionKey: "agent:main:acp:82632b12-006a-42c2-a7f1-b636bbe6ca4c",
    });

    expect(policy.configuredVisibleReplies).toBe("message_tool");
    expect(policy.harnessDefaultVisibleReplies).toBeUndefined();
  });
});
