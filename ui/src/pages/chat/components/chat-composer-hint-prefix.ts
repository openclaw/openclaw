import type { IconName } from "../../../components/icon-data.ts";
import type { SlashCommandDef } from "../../../lib/chat/commands.ts";
import { readComposerSkillReferences } from "../../../lib/chat/skill-references.ts";

export type ComposerHintPrefix =
  | { kind: "text"; text: string }
  | {
      kind: "chip";
      name: string;
      label: string;
      icon: IconName | undefined;
      /** Raw draft text the editor renders after the pill widget. */
      rest: string;
    };

/** Mirrors the editor's leading pill for the slash args-hint spacer: the pill
 * widget renders wider than the raw text it replaces (icon and padding), so a
 * spacer sized to the raw draft would slide the hint under the pill. */
export function readComposerHintPrefix(
  draft: string,
  commands?: readonly SlashCommandDef[],
): ComposerHintPrefix {
  const reference = readComposerSkillReferences(draft, undefined, commands).find(
    (candidate) => candidate.invocation !== undefined,
  );
  if (!reference) {
    return { kind: "text", text: draft };
  }
  return {
    kind: "chip",
    name: reference.name,
    label: reference.label,
    icon: reference.icon,
    rest: draft.slice(reference.end),
  };
}
