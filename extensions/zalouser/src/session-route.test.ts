import { describe, expect, it } from "vitest";
import {
  parseZalouserOutboundTarget,
  resolveZalouserOutboundSessionRoute,
} from "./session-route.js";

describe("resolveZalouserOutboundSessionRoute", () => {
  it("does not claim store-dependent DM migration routes as exact", () => {
    const route = resolveZalouserOutboundSessionRoute({
      cfg: {},
      agentId: "main",
      target: "user:u-123",
    });

    expect(route?.recipientSessionExact).toBe(false);
  });

  it("accepts canonical group routes", () => {
    const route = resolveZalouserOutboundSessionRoute({
      cfg: {},
      agentId: "main",
      target: "group:g-123",
    });

    expect(route?.recipientSessionExact).toBe(true);
  });

  it.each([
    { target: "group:5001", threadId: "5001", isGroup: true },
    { target: "zalouser:group:5002", threadId: "5002", isGroup: true },
    { target: "user:6001", threadId: "6001", isGroup: false },
  ])("stores an address that resolves back to the same chat ($target)", ({ target, ...chat }) => {
    const route = resolveZalouserOutboundSessionRoute({ cfg: {}, agentId: "main", target });
    if (!route) {
      throw new Error("expected a route");
    }
    // Later deliveries from this session read the stored address, not the original target.
    expect(parseZalouserOutboundTarget(route.to)).toEqual(chat);
    expect(parseZalouserOutboundTarget(route.from)).toEqual(chat);
  });
});
