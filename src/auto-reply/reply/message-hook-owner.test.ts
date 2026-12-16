import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { decideTurnGrant } from "../../gateway/operator-admission.js";
import { resolveInboundHookSenderIsOwner } from "./message-hook-owner.js";

describe("resolveInboundHookSenderIsOwner", () => {
  it("distinguishes configured command owners from non-owners on Telegram", () => {
    const cfg: OpenClawConfig = {
      commands: { ownerAllowFrom: ["telegram:1001"] },
    };
    expect(
      resolveInboundHookSenderIsOwner(
        { Provider: "telegram", Surface: "telegram", SenderId: "1001" },
        cfg,
      ),
    ).toBe(true);
    expect(
      resolveInboundHookSenderIsOwner(
        { Provider: "telegram", Surface: "telegram", SenderId: "2002", CommandAuthorized: true },
        cfg,
      ),
    ).toBe(false);
  });

  it("returns undefined when no owners or Gateway admission inputs exist", () => {
    expect(
      resolveInboundHookSenderIsOwner(
        { Provider: "telegram", Surface: "telegram", SenderId: "1001" },
        {},
      ),
    ).toBeUndefined();
    expect(
      resolveInboundHookSenderIsOwner(
        { Provider: "webchat", Surface: "webchat", SenderId: "operator" },
        {},
      ),
    ).toBeUndefined();
  });

  it("reuses Gateway admission for operator.admin TurnGrant and GatewayClientScopes", () => {
    expect(
      resolveInboundHookSenderIsOwner(
        {
          Provider: "webchat",
          Surface: "webchat",
          TurnGrant: decideTurnGrant(["operator.admin"]),
        },
        {},
      ),
    ).toBe(true);
    expect(
      resolveInboundHookSenderIsOwner(
        {
          Provider: "webchat",
          Surface: "webchat",
          GatewayClientScopes: ["operator.admin"],
        },
        {},
      ),
    ).toBe(true);
    expect(
      resolveInboundHookSenderIsOwner(
        {
          Provider: "webchat",
          Surface: "webchat",
          GatewayClientScopes: ["operator.read"],
        },
        {},
      ),
    ).toBe(false);
  });
});
