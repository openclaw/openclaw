import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolveControlUiWebPushUrl,
  resolveNotificationLinkUrl,
  resolveUpdateNoticeDetailsUrl,
} from "./control-ui-shared.js";
import { setOpenClawIdLinkOriginResolver } from "./openclaw-id/claw-origin.js";

const PATHS = [
  "chat/research/thread%2E1",
  "ask/q1",
  "approve/exec%3Aa1",
  "automations?job=nightly&run=r1",
  "?openclawId=approve-browser",
  "?openclawId=move-keys",
  "access?member=member&device=iroh%3Apeer",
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

  it("uses the deployed app path and only shares a usable external address", () => {
    const cfg: OpenClawConfig = {
      gateway: { publicOrigin: "https://gateway.example", controlUi: { basePath: "/operator/" } },
    };
    expect(resolveUpdateNoticeDetailsUrl(cfg, "internal")).toBe("/operator/settings/updates");
    expect(resolveUpdateNoticeDetailsUrl(cfg, "channel")).toBe(
      "https://gateway.example/operator/settings/updates",
    );
    expect(resolveUpdateNoticeDetailsUrl({}, "channel")).toBeUndefined();
    for (const unavailableOrigin of [
      "http://127.0.0.1:18789",
      "https://[::1]",
      "https://localhost",
    ]) {
      expect(
        resolveUpdateNoticeDetailsUrl({ gateway: { publicOrigin: unavailableOrigin } }, "channel"),
      ).toBeUndefined();
    }
    setOpenClawIdLinkOriginResolver(() => "https://studio.claws.example");
    expect(resolveUpdateNoticeDetailsUrl(cfg, "channel")).toBe(
      "https://studio.claws.example/operator/settings/updates",
    );
    const disabled = { gateway: { controlUi: { enabled: false } } };
    expect(resolveUpdateNoticeDetailsUrl(disabled, "internal")).toBeUndefined();
    expect(resolveUpdateNoticeDetailsUrl(disabled, "channel")).toBeUndefined();
  });

  it("opens Web Push in the subscribing browser; loader browsers get no Gateway handoff", () => {
    const cfg = publicOrigin as OpenClawConfig;
    expect(resolveControlUiWebPushUrl(cfg, "ask/q1")).toBe(
      "ask/q1#gatewayUrl=wss%3A%2F%2Fgateway.tailnet.example",
    );
    expect(resolveControlUiWebPushUrl(cfg, "ask/q1", true)).toBe("ask/q1");
  });
});
