import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveControlUiWebPushUrl, resolveNotificationLinkUrl } from "./control-ui-shared.js";
import { setOpenClawIdLinkOriginResolver } from "./openclaw-id/claw-origin.js";

const PATHS = [
  "chat/research/thread%2E1",
  "ask/q1",
  "approve/exec%3Aa1",
  "automations?job=nightly&run=r1",
  "?openclawId=approve-browser",
  "?openclawId=move-keys",
  "plugin?plugin=openclaw-id-access&id=access",
];
const publicOrigin = { gateway: { publicOrigin: "https://gateway.tailnet.example" } };

afterEach(() => setOpenClawIdLinkOriginResolver(undefined));

describe("notification link origin", () => {
  it.each(PATHS)("uses the claw's OpenClaw ID origin while remote access serves it: %s", (path) => {
    setOpenClawIdLinkOriginResolver(() => "https://studio-k7x2q.claws.example");
    expect(resolveNotificationLinkUrl(publicOrigin as OpenClawConfig, path)).toBe(
      `https://studio-k7x2q.claws.example/${path}`,
    );
  });

  it("keeps the Gateway's Control UI base path, which the loader forwards unchanged", () => {
    setOpenClawIdLinkOriginResolver(() => "https://studio-k7x2q.claws.example");
    const cfg = { gateway: { controlUi: { basePath: "/operator/" } } } as OpenClawConfig;
    expect(resolveNotificationLinkUrl(cfg, "ask/q1")).toBe(
      "https://studio-k7x2q.claws.example/operator/ask/q1",
    );
  });

  it.each(PATHS)(
    "falls back to gateway.publicOrigin when remote access is not serving: %s",
    (path) => {
      setOpenClawIdLinkOriginResolver(() => undefined);
      expect(resolveNotificationLinkUrl(publicOrigin as OpenClawConfig, path)).toBe(
        `https://gateway.tailnet.example/${path}`,
      );
    },
  );

  it("has no link without either origin", () => {
    expect(resolveNotificationLinkUrl({} as OpenClawConfig, "ask/q1")).toBeUndefined();
  });

  it("opens Web Push in the subscribing browser; loader browsers get no Gateway handoff", () => {
    const cfg = publicOrigin as OpenClawConfig;
    expect(resolveControlUiWebPushUrl(cfg, "ask/q1")).toBe(
      "ask/q1#gatewayUrl=wss%3A%2F%2Fgateway.tailnet.example",
    );
    expect(resolveControlUiWebPushUrl(cfg, "ask/q1", true)).toBe("ask/q1");
  });
});
