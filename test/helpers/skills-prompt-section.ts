import {
  applyChangedLines,
  isPartialUpdate,
  splitPromptSections,
} from "../../src/agents/embedded-agent-runner/session-prompt-delta.js";

export function skillsPromptSections(texts: readonly string[]): string[] {
  return texts.flatMap(splitPromptSections).filter((section) => section.startsWith("## Skills\n"));
}

export function currentSkillsSection(texts: readonly string[]): string {
  return skillsPromptSections(texts).reduce((known, section) => {
    if (!isPartialUpdate(section)) {
      return section;
    }
    const end = "\n(End of changes.)";
    const update = section.slice(0, section.indexOf(end) + end.length);
    const current = applyChangedLines(known, update);
    if (current === undefined) {
      throw new Error("Skills update does not apply to the catalog sent before it");
    }
    return current;
  }, "");
}
