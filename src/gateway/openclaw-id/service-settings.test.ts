import { describe, expect, it } from "vitest";
import { resolveSettings, sameSettings } from "./service-settings.js";

describe("OpenClaw ID relay settings", () => {
  it("preserves the single-relay runtime settings", () => {
    expect(resolveSettings({ relayUrl: "https://relay.test/" }, "/tmp/claw")).toEqual({
      stateDir: "/tmp/claw",
      relayUrl: "https://relay.test/",
      forwardedProto: "http",
    });
    expect(resolveSettings({}, "/tmp/claw")).toEqual({ missing: ["relayUrl"] });
  });

  it("uses the list instead of the single URL and restarts when any entry changes", () => {
    const relayUrls = ["https://first.test/", "https://second.test/"];
    const settings = resolveSettings({ relayUrl: "https://ignored.test/", relayUrls }, "/tmp/claw");
    expect(settings).toEqual({
      stateDir: "/tmp/claw",
      relayUrl: relayUrls[0],
      relayUrls,
      forwardedProto: "http",
    });
    if ("missing" in settings) {
      throw new Error("relay list must configure the runtime");
    }
    expect(sameSettings(settings, { ...settings, relayUrls: [...relayUrls] })).toBe(true);
    expect(
      sameSettings(settings, { ...settings, relayUrls: [relayUrls[0]!, "https://third.test/"] }),
    ).toBe(false);
    expect(resolveSettings({ relayUrls }, "/tmp/claw")).toEqual(settings);
  });
});
