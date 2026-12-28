import type { AgentPromptSurfaceKind } from "../plugins/types.js";
import { decodeSkillXml } from "../skills/loading/skill-contract.js";
import { parseSkillsPromptCatalog } from "../skills/loading/skill-prompt-catalog.js";
import { TOOL_CALL_RAW_TOOL_NAME } from "./tool-catalog.js";

const CATALOG_INTRO =
  /^The following skills provide[^\n]*\n[^\n]*\nWhen a skill file references[^\n]*\n\n/mu;
const CATALOG_ENTRY =
  /^ {2}<skill>\n {4}<name>(.*)<\/name>\n(?: {4}<description>([\s\S]*?)<\/description>\n)? {4}<location>.*<\/location>\n(?: {4}<location_note>(.*)<\/location_note>\n)? {2}<\/skill>$/gmu;
const prose = (value: string) => decodeSkillXml(value).replace(/\s+/gu, " ").trim();

export function compactCatalogForSkillRead(skillsPrompt: string, withDescriptions = true): string {
  return skillsPrompt
    .replace(CATALOG_INTRO, "")
    .replace(
      CATALOG_ENTRY,
      (_match, name: string, desc?: string, note?: string) =>
        `- ${JSON.stringify(decodeSkillXml(name))}${withDescriptions && desc ? `: ${prose(desc)}` : ""}${note ? ` (${prose(note)})` : ""}`,
    );
}

export function buildSkillsSection(params: {
  skillsPrompt?: string;
  readToolName: string;
  codeModeActive?: boolean;
  promptSurface: AgentPromptSurfaceKind;
  availableTools: ReadonlySet<string>;
  visibleTools: ReadonlyMap<string, string>;
  deferredToolsDirectlyCallable?: boolean;
}) {
  const { availableTools, visibleTools } = params;
  const installedSkillRead = availableTools.has("skills_read");
  const canAccess = params.codeModeActive
    ? visibleTools.has("exec") && installedSkillRead
    : visibleTools.has("read") || installedSkillRead || params.promptSurface === "cli_backend";
  const installedSkillSearch = availableTools.has("skills_search");
  const skillsPrompt =
    canAccess && !(params.codeModeActive && installedSkillSearch)
      ? (params.skillsPrompt?.trim() ?? "")
      : "";
  const hasListedSkills = parseSkillsPromptCatalog(skillsPrompt).length > 0;
  if (!canAccess || (!hasListedSkills && !installedSkillSearch)) {
    return { skillsPrompt, section: skillsPrompt ? ["## Skills", skillsPrompt, ""] : [] };
  }
  const renderedSkillsPrompt =
    installedSkillRead && hasListedSkills
      ? compactCatalogForSkillRead(skillsPrompt, !installedSkillSearch)
      : skillsPrompt;
  const dispatchDeferredSkills =
    !params.deferredToolsDirectlyCallable && visibleTools.has(TOOL_CALL_RAW_TOOL_NAME);
  const readCall =
    dispatchDeferredSkills && !visibleTools.has("skills_read")
      ? `call \`${TOOL_CALL_RAW_TOOL_NAME}\` with \`{"id":"skills_read","args":{"name":"<name>"}}\``
      : "use `skills_read` with its exact name";
  const searchCall = params.codeModeActive
    ? "with `skills.search(query)` inside `exec`"
    : dispatchDeferredSkills && !visibleTools.has("skills_search")
      ? `by calling \`${TOOL_CALL_RAW_TOOL_NAME}\` with \`{"id":"skills_search","args":{"query":"<query>"}}\``
      : "with `skills_search`";
  return {
    skillsPrompt: renderedSkillsPrompt,
    section: [
      "## Skills",
      ...(hasListedSkills
        ? [
            params.codeModeActive && installedSkillRead
              ? 'Scan `<available_skills>` for a matching workflow; load a known name or clear match with `skills.read("<name>")` inside `exec` before acting.'
              : installedSkillRead && installedSkillSearch
                ? `\`<available_skills>\` lists names only. For a clear match, ${readCall} before acting.`
                : installedSkillRead
                  ? `Scan \`<available_skills>\` for a matching workflow. For a clear match, ${readCall} before acting.`
                  : `Scan \`<available_skills>\` for a matching workflow; read exact \`<location>\` with \`${params.readToolName}\` before acting.`,
          ]
        : [
            params.codeModeActive && installedSkillRead
              ? 'No skills listed here; load a known skill with `skills.read("<name>")` inside `exec`.'
              : installedSkillRead
                ? `No skills listed here. For a known skill, ${readCall}.`
                : "No skills listed here.",
          ]),
      ...(installedSkillSearch
        ? [
            `Only when the task needs workflow instructions or domain knowledge you lack, search ${searchCall} unless you can read a clear match directly. Use the exact name or a few workflow keywords. If a result fits, read it by its returned ${installedSkillRead ? "name" : "location"} before acting. Read named local files or data first.`,
          ]
        : []),
      "Reuse complete skill text still in context; reread if missing, truncated or changed.",
      "Read each skill the task needs, such as shared rules plus a matching procedure, general rules first; skip alternatives that add nothing; never invent names or paths. Batch external writes safely and honor 429/Retry-After.",
      ...(renderedSkillsPrompt ? [renderedSkillsPrompt] : []),
      "",
    ],
  };
}
