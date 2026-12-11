// S-567 repro (Sessionanalyse 2026-12-09, K3/U1):
// message(action=send) without target in a turn whose SOURCE is a collector /
// agent session (mail_reader -> imap) resolves to the collector conversation
// instead of the owner channel (David / whatsapp).
//
// This file only CHARACTERIZES the current core behavior. It is evidence for the
// fork issue; it is not meant to be a green regression guard.
import { describe, expect, it } from "vitest";
import {
  normalizeMessageActionInput,
  resolveImplicitMessageActionTarget,
} from "../../infra/outbound/message-action-normalization.js";
import { resolveEffectiveCurrentChannelContext } from "./message-tool-discovery.js";

describe("S-567 default target resolution (source vs owner channel)", () => {
  it("A: a requester-origin toolContext (imap collector) becomes the implicit send target", () => {
    // Shape of the run tool-context when main takes a turn triggered by an
    // inter-session message from the mail_reader agent (requester origin = imap).
    const toolContext = {
      currentChannelProvider: "imap",
      currentChannelId: "INBOX:fischerd",
      currentMessagingTarget: "INBOX:fischerd",
      currentChatType: "direct" as const,
    };
    const inferred = resolveImplicitMessageActionTarget(toolContext, "send");
    const out = normalizeMessageActionInput({
      action: "send",
      args: { message: "Hinweis an David" },
      toolContext,
    });
    // eslint-disable-next-line no-console
    console.log("S567/A inferred target:", JSON.stringify(inferred));
    // eslint-disable-next-line no-console
    console.log("S567/A normalized args:", JSON.stringify(out));
    // Observed (buggy): the target-less send is addressed to the collector.
    expect(inferred).toBe("INBOX:fischerd");
    expect(out.target).toBe("INBOX:fischerd");
  });

  it("B: an internal/webchat turn running in a collector session key infers the collector route", () => {
    const ctx = resolveEffectiveCurrentChannelContext({
      currentChannelProvider: "webchat",
      currentChannelId: "agent:main:webchat:dm:david",
      agentSessionKey: "agent:main:imap:dm:INBOX",
    });
    // eslint-disable-next-line no-console
    console.log("S567/B effective context:", JSON.stringify(ctx));
    // The session-key route replaces the ambient internal context.
    expect(ctx.currentChannelProvider).toBe("imap");
    expect(typeof ctx.currentMessagingTarget).toBe("string");
    expect((ctx.currentMessagingTarget ?? "").length).toBeGreaterThan(0);
  });
});
