import { shareSystemPromptPrefix } from "../../sessions/system-prompt-pool.js";
import type { buildConfiguredAgentSystemPrompt } from "../../system-prompt-config.js";

export type SystemPromptRefresh = ((
  currentSystemPrompt: string,
  separateNotice?: boolean,
) => string) & {
  freshlyRendered?: boolean;
  permissionNotice?: string;
};
type BuildAttemptSystemPromptParams = {
  isRawModelRun: boolean;
  embeddedSystemPrompt: Parameters<typeof buildConfiguredAgentSystemPrompt>[0];
  transformSystemPrompt: (systemPrompt: string) => string;
};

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
  return {
    systemPrompt: shareSystemPromptPrefix(transformedSystemPrompt),
    skillsPrompt: params.isRawModelRun ? "" : renderedSkillsPrompt,
  };
}
