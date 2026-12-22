import { describe, it } from "vitest";
import {
  PortalChangedEventSchema,
  PortalCloseResultSchema,
  PortalListResultSchema,
  PortalOpenResultSchema,
  PortalSummarySchema,
  validatePortalCloseParams,
  validatePortalListParams,
  validatePortalOpenParams,
  validateSessionPortalOpenParams,
  validateSessionPortalListParams,
  validateSessionPortalCloseParams,
} from "../index.js";
import { accepts, rejects, acceptsParams, rejectsParams } from "./schema.test-support.js";

const portal = {
  id: "p3000",
  title: "Development app",
  port: 3000,
  listenPort: 43123,
  tokenQuery: `openclaw_portal=${"a".repeat(64)}`,
  url: `http://127.0.0.1:43123/app?openclaw_portal=${"a".repeat(64)}`,
  publicUrl: "http://127.0.0.1:43123/app",
  exposure: { kind: "loopback-only", browserReachability: "unverified" },
  path: "/app",
  description: "Live preview",
  createdAtMs: 123,
};

describe("portal protocol schemas", () => {
  it("requires an explicit session and environment for scoped requests without accepting hosts", () => {
    const target = { sessionKey: "agent:main:preview", environmentId: "attached-worker" };
    acceptsParams(validateSessionPortalListParams, target);
    acceptsParams(validateSessionPortalOpenParams, { ...target, port: 3000 });
    acceptsParams(validateSessionPortalCloseParams, { ...target, id: "preview" });
    rejectsParams(validateSessionPortalOpenParams, { port: 3000 });
    rejectsParams(validateSessionPortalOpenParams, { ...target, port: 3000, host: "other.test" });
    rejectsParams(validateSessionPortalOpenParams, {
      ...target,
      port: 3000,
      resourceOwnerKey: "forged",
    });
    rejectsParams(validateSessionPortalListParams, { sessionKey: target.sessionKey });
  });

  it("accepts closed list, open, and close requests", () => {
    acceptsParams(validatePortalListParams, {});
    acceptsParams(validatePortalOpenParams, { port: 3000, title: "Development app", path: "/app" });
    acceptsParams(validatePortalCloseParams, { id: "p3000" });
    rejectsParams(validatePortalListParams, { extra: true });
    rejectsParams(validatePortalOpenParams, { port: 0 });
    rejectsParams(validatePortalOpenParams, { port: 65_536 });
    rejectsParams(validatePortalOpenParams, { port: 3000, path: "app" });
    rejectsParams(validatePortalOpenParams, { port: 3000, host: "example.test" });
    rejectsParams(validatePortalCloseParams, { id: "" });
  });

  it("carries exposure facts without allowing a producer to claim browser reachability", () => {
    accepts(PortalOpenResultSchema, {
      ...portal,
      exposure: { kind: "non-loopback", browserReachability: "unverified" },
    });
    rejects(PortalOpenResultSchema, {
      ...portal,
      exposure: { kind: "non-loopback", browserReachability: "reachable" },
    });
    rejects(PortalSummarySchema, {
      ...portal,
      exposure: { kind: "public", browserReachability: "unverified" },
    });
  });

  it("validates summaries, results, and full replace-set events", () => {
    accepts(PortalSummarySchema, portal);
    accepts(PortalOpenResultSchema, portal);
    accepts(PortalListResultSchema, { portals: [portal] });
    const closedPermanent = [{ name: "docs", title: "Docs", port: 3000 }];
    accepts(PortalListResultSchema, { portals: [], closedPermanent });
    rejects(PortalListResultSchema, {
      portals: [],
      closedPermanent: [{ ...closedPermanent[0], url: "https://bearer.example.test/" }],
    });
    const { tokenQuery: _tokenQuery, url: _url, ...redactedPortal } = portal;
    accepts(PortalSummarySchema, redactedPortal);
    rejects(PortalOpenResultSchema, redactedPortal);
    accepts(PortalCloseResultSchema, { closed: true });
    accepts(PortalChangedEventSchema, { portals: [portal] });
    const { publicUrl: _publicUrl, ...missingPublicUrl } = portal;
    rejects(PortalSummarySchema, missingPublicUrl);
    rejects(PortalSummarySchema, { ...portal, targetPort: 3000 });
    rejects(PortalChangedEventSchema, { portal });
  });
});
