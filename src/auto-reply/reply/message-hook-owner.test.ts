import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { FinalizedMsgContext } from "../templating.js";
import { resolveInboundHookSenderIsOwner } from "./message-hook-owner.js";

function makeCtx(overrides: Partial<FinalizedMsgContext> = {}): FinalizedMsgContext {
  return {
    Provider: "telegram",
    Surface: "telegram",
    OriginatingChannel: "telegram",
    AccountId: "acct-alpha",
    SenderId: "100001",
    ...overrides,
  } as FinalizedMsgContext;
}

describe("resolveInboundHookSenderIsOwner", () => {
  it("returns undefined when commands.ownerAllowFrom is unconfigured, even if channel allowFrom lists the sender", () => {
    const cfg: OpenClawConfig = {
      channels: { telegram: { allowFrom: ["100001"] } },
    };
    expect(resolveInboundHookSenderIsOwner(makeCtx(), cfg)).toBeUndefined();
  });

  it("matches explicit commands.ownerAllowFrom and rejects wildcards or non-owner senders", () => {
    const cfg: OpenClawConfig = {
      commands: { ownerAllowFrom: ["telegram:100001", "*"] },
      channels: { telegram: { allowFrom: ["100001", "200002"] } },
    };
    expect(resolveInboundHookSenderIsOwner(makeCtx({ SenderId: "100001" }), cfg)).toBe(true);
    expect(resolveInboundHookSenderIsOwner(makeCtx({ SenderId: "200002" }), cfg)).toBe(false);
  });
});
