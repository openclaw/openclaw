import type { SkillStatusEntry } from "../../api/types.ts";
import { cliDependencyRows, type PluginDependency } from "../plugins/dependencies.ts";

export function registeredSkillDependencies(skill: SkillStatusEntry): PluginDependency[] {
  const anyChoice =
    skill.missing.anyBins.find((bin) =>
      skill.install.some((option) => option.bins.includes(bin)),
    ) ?? skill.missing.anyBins[0];
  return cliDependencyRows(
    {
      binaries: [...new Set([...skill.missing.bins, ...(anyChoice ? [anyChoice] : [])])].map(
        (name) => ({ name, installed: false }),
      ),
      installers: skill.install.map((option) => ({ ...option, ready: true })),
    },
    { skillName: skill.name, skillKey: skill.skillKey },
  );
}
