import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { setOpenClawIdLinkOriginResolver } from "./openclaw-id/claw-origin.js";
import {
  resolveUpdateNoticeDetails,
  resolveUpdateNoticeDetailsUrl,
} from "./update-run-notice-links.js";

afterEach(() => setOpenClawIdLinkOriginResolver(undefined));

describe("update notice links", () => {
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

  it("distinguishes missing address from a disabled Updates page", () => {
    expect(resolveUpdateNoticeDetails({}, "channel")).toEqual({
      detailsUrl: undefined,
      settingsAvailable: true,
    });
    expect(
      resolveUpdateNoticeDetails({ gateway: { controlUi: { enabled: false } } }, "internal"),
    ).toEqual({
      detailsUrl: undefined,
      settingsAvailable: false,
    });
  });
});
