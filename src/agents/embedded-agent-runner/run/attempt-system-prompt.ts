import { shareSystemPromptPrefix } from "../../sessions/system-prompt-pool.js";
import type { buildConfiguredAgentSystemPromptParts } from "../../system-prompt-config.js";

export type SystemPromptRefresh = ((currentSystemPrompt: string) => string) & {
  freshlyRendered?: boolean;
  permissionNotice?: string;
};
type BuildAttemptSystemPromptParams = {
  isRawModelRun: boolean;
  embeddedSystemPrompt: Parameters<typeof buildConfiguredAgentSystemPromptParts>[0];
  transformSystemPrompt: (systemPrompt: string) => string;
};

export async function buildAttemptSystemPrompt(params: BuildAttemptSystemPromptParams) {
  const { buildConfiguredAgentSystemPromptParts } = await import("../../system-prompt-config.js");
  let renderedSkillsPrompt = "";
  const rendered = await buildConfiguredAgentSystemPromptParts({
    ...params.embeddedSystemPrompt,
    onRenderedSkillsPrompt: (skillsPrompt) => {
      renderedSkillsPrompt = skillsPrompt;
      params.embeddedSystemPrompt.onRenderedSkillsPrompt?.(skillsPrompt);
    },
  });
  if (params.isRawModelRun) {
    return {
      systemPrompt: shareSystemPromptPrefix(""),
      skillsPrompt: "",
      turnEnvironment: undefined,
    };
  }
  return {
    systemPrompt: shareSystemPromptPrefix(params.transformSystemPrompt(rendered.systemPrompt)),
    skillsPrompt: renderedSkillsPrompt,
    turnEnvironment: rendered.turnEnvironment,
  };
}
