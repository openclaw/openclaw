import { expect, it } from "vitest";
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
