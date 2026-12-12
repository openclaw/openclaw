import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolveGeneratedImageDownloadMaxBytes,
  resolveGeneratedMediaMaxBytes,
} from "../plugin-sdk/media-generation-runtime.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import {
  formatChannelMediaLimitExceeded,
  resolveChannelMediaLimit,
  resolveOutboundMediaMaxBytes,
} from "./configured-max-bytes.js";

const MB = 1024 * 1024;

describe("outbound routed account media limits", () => {
  it.each([
    { accountId: "roomy", accounts: { Roomy: { mediaMaxMb: 2 } }, expected: 2 },
    {
      accountId: "roomy",
      accounts: { Roomy: { mediaMaxMb: 2 }, roomy: { mediaMaxMb: 3 } },
      expected: 3,
    },
    { accountId: "absent", accounts: { Roomy: { mediaMaxMb: 2 } }, expected: 1 },
    { accountId: undefined, accounts: { Roomy: { mediaMaxMb: 2 } }, expected: 1 },
  ])(
    "uses the selected $accountId account cap with exact-key precedence",
    ({ accountId, accounts, expected }) => {
      const cfg: OpenClawConfig = {
        agents: { defaults: { mediaMaxMb: 4 } },
        channels: { "qa-channel": { mediaMaxMb: 1, accounts } },
      };
      expect(resolveOutboundMediaMaxBytes({ cfg, channel: "qa-channel", accountId })).toBe(
        expected * MB,
      );
    },
  );

  it("uses Telegram's transport default after explicit limits", () => {
    expect(resolveOutboundMediaMaxBytes({ cfg: {}, channel: "telegram" })).toBe(100 * MB);
    expect(
      resolveOutboundMediaMaxBytes({
        cfg: { agents: { defaults: { mediaMaxMb: 8 } } },
        channel: "telegram",
      }),
    ).toBe(8 * MB);
    expect(resolveOutboundMediaMaxBytes({ cfg: {}, channel: "discord" })).toBe(5 * MB);
  });
});

function configWithMediaMaxMb(mediaMaxMb: number): OpenClawConfig {
  return { agents: { defaults: { mediaMaxMb } } } as OpenClawConfig;
}

describe("resolveGeneratedMediaMaxBytes", () => {
  it.each([
    { kind: "image" as const, expected: 6 * MB },
    { kind: "audio" as const, expected: 16 * MB },
    { kind: "video" as const, expected: 16 * MB },
  ])("uses the $kind default when mediaMaxMb is unset", ({ kind, expected }) => {
    expect(resolveGeneratedMediaMaxBytes(undefined, kind)).toBe(expected);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1])(
    "keeps per-kind caps and the image download bound for invalid mediaMaxMb %s",
    (mediaMaxMb) => {
      const cfg = configWithMediaMaxMb(mediaMaxMb);

      expect(resolveGeneratedMediaMaxBytes(cfg, "image")).toBe(6 * MB);
      expect(resolveGeneratedMediaMaxBytes(cfg, "audio")).toBe(16 * MB);
      expect(resolveGeneratedMediaMaxBytes(cfg, "video")).toBe(16 * MB);
      expect(resolveGeneratedImageDownloadMaxBytes(cfg)).toBe(64 * MB);
    },
  );

  it("floors fractional configured megabytes to whole bytes", () => {
    const mediaMaxMb = 1.000_001;

    expect(resolveGeneratedMediaMaxBytes(configWithMediaMaxMb(mediaMaxMb), "audio")).toBe(
      Math.floor(mediaMaxMb * MB),
    );
  });
});

describe("resolveGeneratedImageDownloadMaxBytes", () => {
  it("lets providers download images above the default media cap", () => {
    expect(resolveGeneratedImageDownloadMaxBytes(undefined)).toBe(64 * MB);
  });

  it("never drops below a larger configured media cap", () => {
    expect(resolveGeneratedImageDownloadMaxBytes(configWithMediaMaxMb(128))).toBe(128 * MB);
  });
});

describe("resolveChannelMediaLimit", () => {
  afterEach(() => {
    clearRuntimeConfigSnapshot();
    resetPluginRuntimeStateForTest();
  });

  function registerChannel(mediaMaxMb?: { inbound?: number; outbound?: number }) {
    const plugin = createChannelTestPluginBase({
      id: "roomchat",
      capabilities: { chatTypes: ["direct"], ...(mediaMaxMb ? { mediaMaxMb } : {}) },
    });
    setActivePluginRegistry(createTestRegistry([{ pluginId: "roomchat", source: "test", plugin }]));
  }

  it.each([
    {
      name: "account",
      cfg: {
        agents: { defaults: { mediaMaxMb: 4 } },
        channels: { roomchat: { mediaMaxMb: 3, accounts: { work: { mediaMaxMb: 2 } } } },
      },
      expected: { maxBytes: 2 * MB, source: "account" },
    },
    {
      name: "channel",
      cfg: { agents: { defaults: { mediaMaxMb: 4 } }, channels: { roomchat: { mediaMaxMb: 3 } } },
      expected: { maxBytes: 3 * MB, source: "channel" },
    },
    {
      name: "agent default",
      cfg: { agents: { defaults: { mediaMaxMb: 4 } } },
      expected: { maxBytes: 4 * MB, source: "agent" },
    },
    { name: "platform", cfg: {}, expected: { maxBytes: 1024 * MB, source: "platform" } },
  ])("uses the $name limit first in precedence", ({ cfg, expected }) => {
    registerChannel({ inbound: 1024 });
    expect(
      resolveChannelMediaLimit({
        cfg: cfg as OpenClawConfig,
        channel: "roomchat",
        accountId: "work",
        direction: "inbound",
      }),
    ).toMatchObject(expected);
  });

  it("falls back to the core default for a direction the channel does not declare", () => {
    registerChannel({ inbound: 1024 });
    expect(
      resolveChannelMediaLimit({ cfg: {}, channel: "roomchat", direction: "outbound" }),
    ).toEqual({ maxBytes: 5 * MB, source: "default", channel: "roomchat" });
  });

  it("reads a limit changed in the runtime config after the caller captured its config", () => {
    registerChannel({ inbound: 1024 });
    setRuntimeConfigSnapshot({ channels: { roomchat: { mediaMaxMb: 20 } } } as OpenClawConfig);
    const turnConfig = expectDefined(getRuntimeConfigSnapshot({ capture: true }), "turn config");
    setRuntimeConfigSnapshot({ channels: { roomchat: { mediaMaxMb: 250 } } } as OpenClawConfig);

    expect(
      resolveChannelMediaLimit({ cfg: turnConfig, channel: "roomchat", direction: "inbound" })
        .maxBytes,
    ).toBe(250 * MB);
  });

  it.each([
    {
      limit: { maxBytes: 20 * MB, source: "channel" as const, channel: "slack" },
      text: "larger than the 20 MB limit; raise channels.slack.mediaMaxMb to allow it",
    },
    {
      limit: {
        maxBytes: 2.5 * MB,
        source: "account" as const,
        channel: "slack",
        accountId: "work",
      },
      text: "larger than the 2.5 MB limit; raise channels.slack.accounts.work.mediaMaxMb to allow it",
    },
    {
      limit: { maxBytes: 20 * MB, source: "platform" as const, channel: "telegram" },
      text: "larger than the 20 MB file limit of telegram",
    },
  ])("names the next step for a $limit.source limit", ({ limit, text }) => {
    expect(formatChannelMediaLimitExceeded(limit)).toBe(text);
  });
});
