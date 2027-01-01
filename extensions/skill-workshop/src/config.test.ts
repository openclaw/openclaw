import fs from "node:fs";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import { resolveSkillWorkshopConfig } from "./config.js";

const workshopPluginConfig = (settings: Record<string, unknown>): OpenClawConfig => ({
  plugins: { entries: { "skill-workshop": { config: settings } } },
});

describe("resolveSkillWorkshopConfig", () => {
  it("defaults autonomous learning to auto with channel notices off", () => {
    expect(resolveSkillWorkshopConfig().autonomous).toEqual({
      mode: "auto",
      channelNotices: false,
    });
  });

  it("offers the default autonomous mode first in configure", () => {
    const { properties } = JSON.parse(
      fs.readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"),
    ).configSchema;
    expect(resolveSkillWorkshopConfig().autonomous.mode).toBe(
      properties.autonomous.properties.mode.enum[0],
    );
  });

  it.each([false, true])("reads channel notices %s", (channelNotices) => {
    expect(
      resolveSkillWorkshopConfig(workshopPluginConfig({ autonomous: { channelNotices } }))
        .autonomous.channelNotices,
    ).toBe(channelNotices);
  });

  it.each(["off", "propose", "auto"] as const)("reads autonomous mode %s", (mode) => {
    expect(
      resolveSkillWorkshopConfig(workshopPluginConfig({ autonomous: { mode } })).autonomous.mode,
    ).toBe(mode);
  });

  it("does not read the retired core key at runtime", () => {
    expect(
      resolveSkillWorkshopConfig({
        skills: { workshop: { autonomous: { mode: "off" } } },
      } as never).autonomous.mode,
    ).toBe("auto");
  });
});
