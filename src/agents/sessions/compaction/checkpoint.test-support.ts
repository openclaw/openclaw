import { CHECKPOINT_SECTIONS } from "./checkpoint.js";

type Section = (typeof CHECKPOINT_SECTIONS)[number];

/** A structurally valid checkpoint reply; unspecified sections are `(none)`. */
export function checkpointText(sections: Partial<Record<Section, string>> = {}): string {
  return CHECKPOINT_SECTIONS.map(
    (section) => `## ${section}\n${sections[section] ?? "(none)"}`,
  ).join("\n\n");
}

/** Matches the one checkpoint instruction in a request payload. */
export const CHECKPOINT_INSTRUCTION_MARKER = "Write the context checkpoint for this session now.";
