import { createHash } from "node:crypto";
import { normalizeToolPolicyName } from "../agents/tool-policy.js";
import type { PluginHookToolRoute } from "./hook-agent-context.types.js";
import { mergeAgentTurnPrepare } from "./hook-prompt-context.js";
import type { ModifyingHookPolicy } from "./hook-runner-types.js";
import type {
  PluginHookAgentContext,
  PluginHookBeforePromptBuildEvent,
  PluginHookBeforePromptBuildResult,
  PluginHookRegistration,
  PluginHookToolAuthority,
} from "./hook-types.js";
import { ProjectMemoryBudget } from "./project-memory-budget.js";
import { buildPromptBuildDropResult, type PromptBuildDrop } from "./prompt-build-drop.js";
import { buildPluginToolMetadataKey } from "./tool-metadata.js";

type PromptBuildPolicy = ModifyingHookPolicy<"before_prompt_build">;

function collectPromptBuildDrops() {
  const drops: PromptBuildDrop[] = [];
  const onHandlerError: PromptBuildPolicy["onHandlerError"] = (hook, failOpen) => {
    if (failOpen) {
      drops.push({ pluginId: hook.pluginId, reason: "handler-failed" });
    }
  };
  return { onHandlerError, marker: () => buildPromptBuildDropResult(drops) };
}

export function createPromptBuildHookDispatch({
  dispatch,
  mergeBeforePromptBuild,
}: {
  dispatch: (
    event: PluginHookBeforePromptBuildEvent,
    ctx: PluginHookAgentContext,
    policy: PromptBuildPolicy,
  ) => Promise<PluginHookBeforePromptBuildResult | undefined>;
  mergeBeforePromptBuild: (
    acc: PluginHookBeforePromptBuildResult | undefined,
    next: PluginHookBeforePromptBuildResult,
    pluginId: string,
    ctx: PluginHookAgentContext,
  ) => PluginHookBeforePromptBuildResult;
}) {
  const isInitialPromptBuildHook = (registration: PluginHookRegistration<"before_prompt_build">) =>
    !registration.requiresToolAuthority;

  async function runBeforePromptBuild(
    event: PluginHookBeforePromptBuildEvent,
    ctx: PluginHookAgentContext,
    projectMemoryBudget = new ProjectMemoryBudget(),
  ): Promise<PluginHookBeforePromptBuildResult | undefined> {
    const drops = collectPromptBuildDrops();
    const result = await dispatch(event, ctx, {
      onHandlerError: drops.onHandlerError,
      mergeResults: (acc, next, hook) => mergeBeforePromptBuild(acc, next, hook.pluginId, ctx),
      includeRegistration: isInitialPromptBuildHook,
      projectMemoryBudget,
    });
    const marker = drops.marker();
    return marker ? mergeBeforePromptBuild(result, marker, "openclaw", ctx) : result;
  }

  async function runAuthorizedPromptBuild(
    event: PluginHookBeforePromptBuildEvent,
    ctx: PluginHookAgentContext,
    params: {
      toolAuthorityFingerprint: string;
      activeToolNames: readonly string[];
      pluginToolRoutes?: ReadonlyMap<string, PluginHookToolRoute>;
      assertHostActive: () => void;
      projectMemoryBudget?: ProjectMemoryBudget;
    },
  ): Promise<PluginHookBeforePromptBuildResult | undefined> {
    const sourceFingerprint = params.toolAuthorityFingerprint.trim();
    if (!sourceFingerprint) {
      return undefined;
    }
    const activeToolNameSet = new Set(
      params.activeToolNames.map(normalizeToolPolicyName).filter(Boolean),
    );
    const activeToolNames = Object.freeze([...activeToolNameSet].toSorted());
    const token = { active: true };
    const assertActive = () => {
      if (!token.active) {
        throw new Error("Prompt build ended. Start a new turn to retry.");
      }
      params.assertHostActive();
    };
    const authority: PluginHookToolAuthority = Object.freeze({
      fingerprint: createHash("sha256")
        .update(sourceFingerprint)
        .update("\0")
        .update(activeToolNames.join("\0"))
        .update(
          params.pluginToolRoutes?.size
            ? "\0" +
                JSON.stringify(
                  [...params.pluginToolRoutes].toSorted(([left], [right]) =>
                    left.localeCompare(right, "en"),
                  ),
                )
            : "",
        )
        .digest("hex"),
      allows(toolName: string): boolean {
        assertActive();
        return activeToolNameSet.has(normalizeToolPolicyName(toolName));
      },
      routeForPluginTool(pluginId: string, toolName: string) {
        assertActive();
        const name = normalizeToolPolicyName(toolName);
        const route = activeToolNameSet.has(name)
          ? params.pluginToolRoutes?.get(buildPluginToolMetadataKey(pluginId, name))
          : undefined;
        return typeof route === "object" ? Object.freeze(route) : route;
      },
      list(): readonly string[] {
        assertActive();
        return activeToolNames;
      },
      assertActive,
    });
    const drops = collectPromptBuildDrops();
    try {
      const result = await dispatch(
        event,
        { ...ctx, toolAuthority: authority },
        {
          mergeResults: mergeAgentTurnPrepare,
          onHandlerError: drops.onHandlerError,
          includeRegistration: (registration) => Boolean(registration.requiresToolAuthority),
          assertHandlerBoundaryActive: assertActive,
          projectMemoryBudget: params.projectMemoryBudget ?? new ProjectMemoryBudget(),
        },
      );
      const projectedResult = result
        ? {
            ...(result.prependContext ? { prependContext: result.prependContext } : {}),
            ...(result.appendContext ? { appendContext: result.appendContext } : {}),
          }
        : undefined;
      const marker = drops.marker();
      return marker ? mergeAgentTurnPrepare(projectedResult, marker) : projectedResult;
    } finally {
      token.active = false;
    }
  }

  return { runBeforePromptBuild, runAuthorizedPromptBuild, isInitialPromptBuildHook };
}
