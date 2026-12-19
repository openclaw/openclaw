import { CHECKPOINT_SECTIONS } from "./checkpoint.js";

type Section = (typeof CHECKPOINT_SECTIONS)[number];

export function checkpointText(sections: Partial<Record<Section, string>> = {}): string {
  return CHECKPOINT_SECTIONS.map(
    (section) => `## ${section}\n${sections[section] ?? "(none)"}`,
  ).join("\n\n");
}
