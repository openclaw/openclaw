import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type {
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { buildSkillWorkshopPromptSection, SKILL_WORKSHOP_TOOL_NAME } from "./prompt.js";
import { readWorkshopRuntimeConfig } from "./runtime.js";
import {
  resolveSkillWorkshopToolConstructionBlock,
  resolveSkillWorkshopWriteSessionBlock,
} from "./tool-availability.js";
import { createSkillWorkshopTool } from "./tool.js";

const WORKSHOP_PLUGIN_ID = "skill-workshop";

function createConfiguredSkillWorkshopTool(ctx: OpenClawPluginToolContext<2>) {
  if (resolveSkillWorkshopToolConstructionBlock({ sandboxed: ctx.sandboxed })) {
    return null;
  }
  const reviewOf =
    ctx.backgroundRun?.ownerPluginId === WORKSHOP_PLUGIN_ID
      ? ctx.backgroundRun.sourceSessionKey
      : undefined;
  const config: OpenClawConfig =
    ctx.config ?? ctx.getRuntimeConfig?.() ?? ctx.runtimeConfig ?? readWorkshopRuntimeConfig();
  const sessionKey = ctx.sessionKey?.trim();
  const runId = ctx.runId?.trim();
  const writeBlockedReason = reviewOf
    ? undefined
    : resolveSkillWorkshopWriteSessionBlock({
        sessionKey,
        runTrigger: ctx.runTrigger,
        scheduledRun: ctx.scheduledRun,
      });
  return createSkillWorkshopTool({
    config,
    agentId: ctx.agentId ?? "main",
    ...(sessionKey ? { sessionKey } : {}),
    ...(runId ? { runId } : {}),
    ...(reviewOf ? { reviewOf } : {}),
    ...(writeBlockedReason ? { writeBlockedReason } : {}),
    assertInvocationCurrent: ctx.assertInvocationCurrent,
    readOnly: ctx.fsPolicy?.readOnly === true,
  });
}

export function registerSkillWorkshopTool(api: OpenClawPluginApi): void {
  api.registerTool(
    { contextVersion: 2, create: (ctx) => createConfiguredSkillWorkshopTool(ctx) },
    {
      name: SKILL_WORKSHOP_TOOL_NAME,
      promptGuidance: buildSkillWorkshopPromptSection().join("\n").trim(),
    },
  );
}
