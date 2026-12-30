import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LegacyConfigRule } from "../../config/legacy.shared.js";
import { createPluginDoctorConfigContractsFixture } from "../../plugins/doctor-contract-registry.test-fixtures.js";

const {
  loadBundledChannelDoctorContractApiMock,
  getBootstrapChannelPluginMock,
  legacyConfigRulesMock,
} = vi.hoisted(() => ({
  loadBundledChannelDoctorContractApiMock: vi.fn(),
  getBootstrapChannelPluginMock: vi.fn(),
  legacyConfigRulesMock: vi.fn((): LegacyConfigRule[] => []),
}));

vi.mock("./doctor-contract-api.js", () => ({
  loadBundledChannelDoctorContractApi: loadBundledChannelDoctorContractApiMock,
}));

vi.mock("./bootstrap-registry.js", () => ({
  getBootstrapChannelPlugin: getBootstrapChannelPluginMock,
}));

import { collectChannelLegacyConfigRules } from "./legacy-config.js";

const legacyRule = (channel: string, leaf?: string): LegacyConfigRule => ({
  path: ["channels", channel, ...(leaf ? [leaf] : [])],
  message: `legacy ${channel === "custom-chat" ? "custom" : channel} rule`,
});
const configuredChannels = { channels: { discord: {}, telegram: {} } };
const contracts = createPluginDoctorConfigContractsFixture({
  legacyConfigRules: legacyConfigRulesMock,
});

describe("collectChannelLegacyConfigRules", () => {
  beforeEach(() => {
    loadBundledChannelDoctorContractApiMock.mockReset();
    getBootstrapChannelPluginMock.mockReset();
    legacyConfigRulesMock.mockReset();
    legacyConfigRulesMock.mockReturnValue([]);
  });

  it("falls back to bootstrap rules and only scans unresolved channels", () => {
    getBootstrapChannelPluginMock.mockImplementation((channelId: string) =>
      channelId === "slack"
        ? {
            doctor: {
              legacyConfigRules: [legacyRule("slack", "legacy")],
            },
          }
        : undefined,
    );
    legacyConfigRulesMock.mockReturnValue([legacyRule("custom-chat", "legacy")]);

    const config = { channels: { slack: {}, "custom-chat": {} } };
    const rules = collectChannelLegacyConfigRules(contracts, config);

    expect(rules).toEqual([legacyRule("slack", "legacy"), legacyRule("custom-chat", "legacy")]);
    expect(legacyConfigRulesMock).toHaveBeenCalledWith(["custom-chat"]);
  });

  it("does not rescan registry when a bundled bootstrap plugin has no legacy rules", () => {
    getBootstrapChannelPluginMock.mockImplementation((channelId: string) =>
      channelId === "imessage" ? { doctor: {} } : undefined,
    );

    const rules = collectChannelLegacyConfigRules(contracts, { channels: { imessage: {} } });

    expect(rules).toStrictEqual([]);
    expect(legacyConfigRulesMock).not.toHaveBeenCalled();
  });

  it.each([
    { name: "touched channels", touched: [["channels", "discord", "token"]], excluded: undefined },
    {
      name: "channels not covered by explicit rules",
      touched: undefined,
      excluded: new Set(["telegram"]),
    },
  ])("scopes scans to $name", ({ touched, excluded }) => {
    loadBundledChannelDoctorContractApiMock.mockImplementation((channelId: string) => ({
      legacyConfigRules: [legacyRule(channelId)],
    }));

    const rules = collectChannelLegacyConfigRules(contracts, configuredChannels, touched, excluded);

    expect(rules).toEqual([legacyRule("discord")]);
    expect(loadBundledChannelDoctorContractApiMock).toHaveBeenCalledTimes(1);
    expect(loadBundledChannelDoctorContractApiMock).toHaveBeenCalledWith("discord");
  });
});
