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
  exactDispatchIds?: ReadonlyMap<string, string>;
  readToolName?: string;
  codeModeActive?: boolean;
  availableTools: ReadonlySet<string>;
  visibleTools: ReadonlyMap<string, string>;
  deferredToolsDirectlyCallable?: boolean;
}) {
  const { availableTools, visibleTools } = params;
  const installedSkillRead = availableTools.has("skills_read");
  const readerId = params.exactDispatchIds?.get("read");
  const fileReader = readerId
    ? `\`${TOOL_CALL_RAW_TOOL_NAME}\` with \`{"id":${JSON.stringify(readerId)},"args":{"path":"<location>"}}\``
    : params.readToolName
      ? `\`${params.readToolName}\``
      : undefined;
  const canAccess = params.codeModeActive
    ? visibleTools.has("exec") && installedSkillRead
    : Boolean(fileReader) || installedSkillRead;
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
  const dispatchDeferredSkill = (name: "skills_read" | "skills_search") =>
    visibleTools.has(TOOL_CALL_RAW_TOOL_NAME) &&
    !visibleTools.has(name) &&
    (!params.deferredToolsDirectlyCallable || params.exactDispatchIds?.has(name));
  const readCall = dispatchDeferredSkill("skills_read")
    ? `calling \`${TOOL_CALL_RAW_TOOL_NAME}\` with \`{"id":${JSON.stringify(params.exactDispatchIds?.get("skills_read") ?? "skills_read")},"args":{"name":"<name>"}}\``
    : "using `skills_read` with its exact name";
  const searchCall = params.codeModeActive
    ? "with `skills.search(query)` inside `exec`"
    : dispatchDeferredSkill("skills_search")
      ? `by calling \`${TOOL_CALL_RAW_TOOL_NAME}\` with \`{"id":${JSON.stringify(params.exactDispatchIds?.get("skills_search") ?? "skills_search")},"args":{"query":"<query>"}}\``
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
                ? `\`<available_skills>\` lists names only; load an exact name that clearly fits by ${readCall} before acting.`
                : installedSkillRead
                  ? `Scan \`<available_skills>\` for a matching workflow; load a known name or clear match by ${readCall} before acting.`
                  : `Scan \`<available_skills>\` for a matching workflow; read exact \`<location>\` with ${fileReader} before acting.`,
          ]
        : [
            params.codeModeActive && installedSkillRead
              ? 'No skills listed here; load a known skill with `skills.read("<name>")` inside `exec`.'
              : installedSkillRead
                ? `No skills listed here; load a known skill by ${readCall}.`
                : "No skills listed here.",
          ]),
      ...(installedSkillSearch
        ? [
            `Only when the task needs workflow instructions or domain knowledge you lack, ${hasListedSkills ? "use a clearly matching listed name or search" : "search"} ${searchCall} (it matches installed skill descriptions). When the task names local files or data, read them first.`,
          ]
        : []),
      "Pick at most one up front; never invent names or paths. Batch external writes safely and honor 429/Retry-After.",
      ...(renderedSkillsPrompt ? [renderedSkillsPrompt] : []),
      "",
    ],
  };
}
