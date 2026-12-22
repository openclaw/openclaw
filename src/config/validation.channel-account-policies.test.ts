import { describe, expect, it } from "vitest";
import { getBundledChannelPluginAsync } from "../channels/plugins/contracts/test-helpers/bundled-channel-plugin-loader.js";
import { mergeAccountConfig } from "./channel-account-config.js";
import { validateConfigObjectWithPlugins } from "./validation.js";

it.each([
  { channel: "irc", dm: true, group: true },
  { channel: "line", dm: true, group: true },
  { channel: "nextcloud-talk", dm: true, group: true },
  { channel: "sms", dm: true, group: false },
  { channel: "zalouser", dm: false, group: true },
] as const)(
  "$channel materializes policy defaults only at the channel root",
  ({ channel, dm, group }) => {
    const rootDefaults = {
      ...(dm ? { dmPolicy: "pairing" } : {}),
      ...(group ? { groupPolicy: "allowlist" } : {}),
    };
    const rootOverrides = {
      dmPolicy: "allowlist",
      ...(group ? { groupPolicy: "disabled" } : {}),
    };
    const accountOverrides = {
      dmPolicy: "pairing",
      ...(group ? { groupPolicy: "allowlist" } : {}),
    };

    for (const root of [{}, rootOverrides]) {
      const result = validateConfigObjectWithPlugins({
        channels: { [channel]: { ...root, accounts: { work: {}, override: accountOverrides } } },
      });
      expect(result.ok).toBe(true);
      if (!result.ok) {
        throw new Error(JSON.stringify(result.issues));
      }
      const config = result.config.channels?.[channel];
      const work = config?.accounts?.work;
      expect(work).toBeDefined();
      expect(work).not.toHaveProperty("dmPolicy");
      expect(work).not.toHaveProperty("groupPolicy");
      const inherited = { ...rootDefaults, ...root };
      expect(config).toMatchObject(inherited);
      expect(mergeAccountConfig({ channelConfig: config, accountConfig: work })).toMatchObject(
        inherited,
      );
      expect(
        mergeAccountConfig({ channelConfig: config, accountConfig: config?.accounts?.override }),
      ).toMatchObject(accountOverrides);
    }
  },
);

describe.each(["irc", "line", "nextcloud-talk", "sms"])("%s open DM policy", (channel) => {
  it.each([
    {
      name: "accepts an account that inherits the root wildcard",
      config: { allowFrom: ["*"], accounts: { work: { dmPolicy: "open" } } },
      issuePath: null,
    },
    {
      name: "flags an account that narrows the wildcard under an open root",
      config: {
        dmPolicy: "open",
        allowFrom: ["*"],
        accounts: { work: { allowFrom: ["operator"] } },
      },
      issuePath: ["accounts", "work", "allowFrom"],
    },
    {
      name: "accepts an account with its own wildcard",
      config: { accounts: { work: { dmPolicy: "open", allowFrom: ["*"] } } },
      issuePath: null,
    },
    {
      name: "flags an open root without a wildcard",
      config: { dmPolicy: "open", allowFrom: ["operator"] },
      issuePath: ["allowFrom"],
    },
  ])("$name", async ({ config, issuePath }) => {
    const parser = (await getBundledChannelPluginAsync(channel))?.configSchema?.runtime;
    if (!parser) {
      throw new Error("Missing channel config parser for " + channel);
    }
    const parsed = parser.safeParse(config);
    expect(parsed.success).toBe(issuePath === null);
    expect(parsed.success ? [] : parsed.issues.map(({ path }) => path)).toEqual(
      issuePath ? [issuePath] : [],
    );

    const loaded = validateConfigObjectWithPlugins({ channels: { [channel]: config } });
    expect(loaded.ok).toBe(true);
    const prefix = "channels." + channel + ".";
    const warningPaths = loaded.warnings
      .filter(({ path }) => path.startsWith(prefix))
      .map(({ path }) => path);
    expect(warningPaths).toEqual(issuePath ? [prefix + issuePath.join(".")] : []);
  });
});
