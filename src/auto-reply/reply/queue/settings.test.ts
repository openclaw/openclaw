import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { resolveQueueSettingsCore } from "./settings.js";
import { DEFAULT_QUEUE_DEBOUNCE_MS } from "./state.js";

describe("resolveQueueSettingsCore", () => {
  it.each([
    { name: "inbound defaults", params: { cfg: {} }, mode: "steer" },
    {
      name: "Slack direct messages default to a separate turn",
      params: { cfg: {}, channel: "slack", chatType: "direct" },
      mode: "followup",
    },
    {
      name: "Slack channels keep implicit steering",
      params: { cfg: {}, channel: "slack", chatType: "channel" },
      mode: "steer",
    },
    {
      name: "explicit global steering applies to Slack DMs",
      params: {
        cfg: { messages: { queue: { mode: "steer" } } },
        channel: "slack",
        chatType: "direct",
      },
      mode: "steer",
    },
    {
      name: "an explicit per-message mode applies to Slack DMs",
      params: { cfg: {}, channel: "slack", chatType: "direct", inlineMode: "steer" },
      mode: "steer",
    },
    {
      name: "global collect",
      params: { cfg: { messages: { queue: { mode: "collect" } } } },
      mode: "collect",
    },
    {
      name: "channel override before global mode",
      params: {
        cfg: { messages: { queue: { mode: "followup", byChannel: { discord: "collect" } } } },
        channel: "discord",
      },
      mode: "collect",
    },
  ] as const)("resolves $name with the built-in batching defaults", ({ params, mode }) => {
    expect(resolveQueueSettingsCore(params)).toEqual({
      mode,
      debounceMs: 500,
      cap: 20,
      dropPolicy: "summarize",
    });
  });

  it.each([
    ["constructor", "followup", DEFAULT_QUEUE_DEBOUNCE_MS],
    ["__proto__", "followup", DEFAULT_QUEUE_DEBOUNCE_MS],
    ["toString", "followup", DEFAULT_QUEUE_DEBOUNCE_MS],
    ["discord", "collect", 750],
  ] as const)("uses only configured channel overrides for %s", (channel, mode, debounceMs) => {
    const queue = {
      mode: "followup",
      byChannel: { discord: "collect" },
      debounceMsByChannel: { discord: 750 },
    } as const;
    const settings = resolveQueueSettingsCore({ cfg: { messages: { queue } }, channel });
    expect(settings).toMatchObject({ mode, debounceMs });
    expect(Number.isFinite(settings.debounceMs)).toBe(true);
  });

  it("maps retired persisted session queue modes to compatible modes", () => {
    expect(
      resolveQueueSettingsCore({
        cfg: {} as OpenClawConfig,
        sessionEntry: { sessionId: "test-session", updatedAt: 0, queueMode: "queue" as never },
      }).mode,
    ).toBe("steer");
    expect(
      resolveQueueSettingsCore({
        cfg: {} as OpenClawConfig,
        sessionEntry: {
          sessionId: "test-session",
          updatedAt: 0,
          queueMode: "steer-backlog" as never,
        },
      }).mode,
    ).toBe("followup");
    expect(
      resolveQueueSettingsCore({
        cfg: {} as OpenClawConfig,
        sessionEntry: {
          sessionId: "test-session",
          updatedAt: 0,
          queueMode: "steer+backlog" as never,
        },
      }).mode,
    ).toBe("followup");
  });
});
