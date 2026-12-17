import { describe, expect, it } from "vitest";
import { setConfigValueAtPath } from "../../../config/config-paths.js";
import type { GroupToolPolicyBySenderConfig } from "../../../config/types.tools.js";
import { validateConfigObjectRaw } from "../../../config/validation-core.js";

describe("legacy toolsBySender config validation", () => {
  const opaque = { toolsBySender: { external: { template: "unchanged" } } };
  const canonical: GroupToolPolicyBySenderConfig = {
    "id:@alice:example.invalid": { deny: ["exec"] },
    "channel:matrix:@alice:example.invalid": { deny: ["write"] },
    "e164:+15550001111": { allow: ["read"] },
    "username:@alice": { allow: ["read"] },
    "name:Alice": { deny: ["exec"] },
    "*": { deny: ["exec"] },
  };
  it.each([
    {
      agents: {
        defaults: { params: opaque },
        entries: { main: { models: { "example/model": { params: opaque } } } },
      },
      plugins: { entries: { example: { config: opaque } } },
      channels: { example: { groups: { room: opaque } } },
    },
    { channels: { whatsapp: { groups: { "123@g.us": { toolsBySender: canonical } } } } },
  ])("accepts canonical and opaque sender policies: %j", (raw) => {
    const original = structuredClone(raw);
    expect(validateConfigObjectRaw(raw).ok).toBe(true);
    expect(raw).toEqual(original);
  });

  it.each([
    "tools.toolsBySender",
    "agents.entries.main.tools.toolsBySender",
    "channels.slack.accounts.work.channels.general.toolsBySender",
    "channels.discord.guilds.guild.channels.general.toolsBySender",
    "channels.msteams.teams.team.channels.general.toolsBySender",
    "channels.telegram.direct.user.toolsBySender",
  ])("rejects untyped sender keys in declared policy scope %s", (location) => {
    const raw: Record<string, unknown> = {};
    const path = location.split(".");
    setConfigValueAtPath(raw, path, { Alice: { deny: ["exec"] } });
    expect(validateConfigObjectRaw(raw)).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([
        expect.objectContaining({
          path: `${location}.Alice`,
          message: expect.stringContaining("Untyped toolsBySender"),
        }),
      ]),
    });
  });
});
