import {
  splitSystemPromptCacheBoundary,
  SYSTEM_PROMPT_CACHE_BOUNDARY,
} from "@openclaw/ai/internal/shared";
import { shareSystemPromptPrefix } from "../../sessions/system-prompt-pool.js";
import type { buildConfiguredAgentSystemPrompt } from "../../system-prompt-config.js";

export type SystemPromptRefresh = ((currentSystemPrompt: string) => string) & {
  freshlyRendered?: boolean;
};
type BuildAttemptSystemPromptParams = {
  isRawModelRun: boolean;
  embeddedSystemPrompt: Parameters<typeof buildConfiguredAgentSystemPrompt>[0];
  transformSystemPrompt: (systemPrompt: string) => string;
};

const ATTEMPT_PROMPT_SECTION =
  /<!-- openclaw:attempt:(STABLE|DYNAMIC|PERMISSION) -->[\s\S]*?<!-- \/openclaw:attempt:\1 -->/g;

function renderAttemptPromptSection(section: "STABLE" | "DYNAMIC" | "PERMISSION", text: string) {
  return `<!-- openclaw:attempt:${section} -->\n${text}\n<!-- /openclaw:attempt:${section} -->`;
}

export function extractAttemptPermissionNotice(systemPrompt: string) {
  const permission =
    /\n*<!-- openclaw:attempt:PERMISSION -->\n([\s\S]*?)\n<!-- \/openclaw:attempt:PERMISSION -->/;
  return {
    permissionNotice: systemPrompt.match(permission)?.[1],
    systemPrompt: systemPrompt.replace(permission, ""),
  };
}

export async function buildAttemptSystemPrompt(params: BuildAttemptSystemPromptParams) {
  const { buildConfiguredAgentSystemPrompt } = await import("../../system-prompt-config.js");
  let renderedSkillsPrompt = "";
  const baseSystemPrompt = await buildConfiguredAgentSystemPrompt({
    ...params.embeddedSystemPrompt,
    onRenderedSkillsPrompt: (skillsPrompt) => {
      renderedSkillsPrompt = skillsPrompt;
      params.embeddedSystemPrompt.onRenderedSkillsPrompt?.(skillsPrompt);
    },
  });
  const transformedSystemPrompt = params.isRawModelRun
    ? ""
    : params.transformSystemPrompt(baseSystemPrompt);
  const splitPrompt = splitSystemPromptCacheBoundary(transformedSystemPrompt);
  const systemPrompt = shareSystemPromptPrefix(
    params.isRawModelRun
      ? ""
      : splitPrompt
        ? `${renderAttemptPromptSection("STABLE", splitPrompt.stablePrefix)}${SYSTEM_PROMPT_CACHE_BOUNDARY}${renderAttemptPromptSection("DYNAMIC", splitPrompt.dynamicSuffix)}` // nosemgrep: security.opengrep.ghsa-2qj5-gwg2-xwc4.openclaw.prompt-unsanitized-literal-interpolation -- These are complete prompts from trusted builders/transforms; path literals are sanitized at their producers, not by flattening prompt newlines here.
        : renderAttemptPromptSection("STABLE", transformedSystemPrompt),
  );
  const sections = splitSystemPromptCacheBoundary(systemPrompt);
  const stablePrompt = sections?.stablePrefix ?? systemPrompt;
  const dynamicPrompt = sections?.dynamicSuffix ?? "";

  return {
    systemPrompt,
    skillsPrompt: params.isRawModelRun ? "" : renderedSkillsPrompt,
    refreshSystemPrompt: (currentSystemPrompt: string, permissionNotice?: string) => {
      if (params.isRawModelRun) {
        return currentSystemPrompt;
      }
      const nextNotice = permissionNotice
        ? renderAttemptPromptSection("PERMISSION", permissionNotice)
        : undefined;
      let replacedNotice = false;
      const refreshed = currentSystemPrompt.replace(
        ATTEMPT_PROMPT_SECTION,
        (_match, section: string) => {
          if (section === "PERMISSION") {
            replacedNotice = true;
            return nextNotice ?? _match;
          }
          return section === "STABLE" ? stablePrompt : dynamicPrompt;
        },
      );
      return shareSystemPromptPrefix(
        replacedNotice || !nextNotice ? refreshed : `${refreshed}\n\n${nextNotice}`,
      );
    },
  };
}
