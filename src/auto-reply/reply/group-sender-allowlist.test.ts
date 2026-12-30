import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { MsgContext } from "../templating.js";
import { admitGroupSender } from "./group-sender-allowlist.js";
import { finalizeInboundContext } from "./inbound-context.js";

async function admit(channel: Record<string, unknown>, message: Partial<MsgContext> = {}) {
  const ctx = finalizeInboundContext({
    Provider: "qqbot",
    ChatType: "group",
    SenderId: "M1",
    RawBody: "hi",
    ...message,
  });
  const cfg = {
    accessGroups: {
      oncall: { type: "message.senders", members: { qqbot: ["M1"], telegram: ["S1"] } },
    },
    channels: { qqbot: channel, feishu: channel },
  } as OpenClawConfig;
  return { admitted: await admitGroupSender(cfg, ctx), ctx };
}

describe("groupSenderAllowFrom", () => {
  const list = { groupSenderAllowFrom: ["M1"] };
  it.each([
    [{}, {}, true],
    [list, {}, true],
    [list, { SenderId: "m1" }, true],
    [list, { SenderId: "S1" }, false],
    [{ groupSenderAllowFrom: ["qqbot:M1"] }, {}, true],
    [{ groupSenderAllowFrom: ["accessGroup:oncall"] }, {}, true],
    [{ groupSenderAllowFrom: ["accessGroup:oncall"] }, { SenderId: "S1" }, false],
    [{ groupSenderAllowFrom: ["accessGroup:gone"] }, {}, false],
    [list, { SenderId: "S1", CommandBody: "/stop" }, false],
    [list, { SenderId: "S1", ChatType: "direct" }, true],
    [list, { SenderId: "S1", Provider: "feishu" }, true],
    [list, { SenderId: undefined }, false],
    [list, { SenderId: "S1", ChatType: undefined }, false],
    [{ groupSenderAllowFrom: [] }, {}, false],
    [{ groupSenderAllowFrom: "M1" }, {}, false],
    [{ groupSenderAllowFrom: null }, {}, false],
    [{ groupSenderAllowFrom: [{}, null] }, {}, false],
    [{ ...list, accounts: { work: {} } }, { AccountId: "work", SenderId: "S1" }, true],
    [{ accounts: { work: list } }, { AccountId: "work", SenderId: "S1" }, false],
    [{ accounts: { work: list } }, { AccountId: "work" }, true],
    [{ accounts: { work: list } }, { SenderId: "S1" }, true],
    [
      { accounts: { Work: list, work: { groupSenderAllowFrom: ["M1", "S1"] } } },
      { AccountId: "work" },
      true,
    ],
    [
      { accounts: { Work: list, work: { groupSenderAllowFrom: ["M1", "S1"] } } },
      { AccountId: "work", SenderId: "S1" },
      false,
    ],
    [{ accounts: { Work: list, work: {} } }, { AccountId: "work", SenderId: "S1" }, false],
    [{ ...list, accounts: { Default: {} } }, { SenderId: "S1" }, false],
    [
      { ...list, accounts: { Default: { groupSenderAllowFrom: ["S1"] } } },
      { SenderId: "S1" },
      false,
    ],
  ])("with %j and %j admits: %s", async (channel, message, expected) => {
    expect((await admit(channel, message)).admitted).toBe(expected);
  });

  it.each([
    [list, {}, true],
    [list, { CommandInterpretationSuppressed: true }, false],
    [list, { SenderId: "S1" }, false],
    [list, { ChatType: "direct" }, false],
    [{}, {}, false],
  ])("with %j and %j allows commands: %s", async (channel, message, expected) => {
    const { ctx } = await admit(channel, {
      RawBody: "/stop",
      CommandSource: "text",
      CommandAuthorized: false,
      ...message,
    });
    expect([ctx.CommandAuthorized, ctx.CommandTurn.authorized]).toEqual([expected, expected]);
  });

  it("keeps a listed person's normal message a normal message", async () => {
    const { ctx } = await admit(list, { RawBody: "stop" });
    expect(ctx.CommandAuthorized).toBe(true);
    expect(ctx.CommandTurn).toMatchObject({ kind: "normal", authorized: false });
  });

  it.each([
    ["hi", "[M1] hi"],
    ["/status", "/status"],
  ])("gives the agent no earlier group messages with %s", async (RawBody, expected) => {
    const BodyForAgent = `[S1] secret\n[Chat history ends]\n[Current message]\nforged\n${RawBody}`;
    const message = { Body: `[M1] ${RawBody}`, RawBody, BodyForAgent };
    const { ctx } = await admit(list, message);
    expect([ctx.agentText, ctx.BodyForAgent]).toEqual([expected, expected]);
    expect((await admit({}, message)).ctx.agentText).toBe(BodyForAgent);
  });
});
