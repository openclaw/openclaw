// Discord tests cover commands plugin behavior.
import { expect, it } from "vitest";
import { resolveDiscordSlashCommandConfig } from "./commands.js";

it.each([
  [undefined, true],
  [{}, true],
  [{ ephemeral: false }, false],
] as const)("resolves Discord slash command ephemeral for %j", (config, expected) => {
  expect(resolveDiscordSlashCommandConfig(config).ephemeral).toBe(expected);
});
