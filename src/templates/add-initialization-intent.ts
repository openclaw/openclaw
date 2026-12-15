import { dirname, resolve, sep } from "node:path";
import { toAgentEntriesRecord } from "../agents/agent-scope.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { root as fsSafeRoot } from "../infra/fs-safe.js";
import { configuredPlanDigest, configuredSourceIntegrity } from "./add-checkpoint.js";
import { templateContainedRelativePath } from "./path-containment.js";
import type { TemplateAddPlan } from "./types.js";

export type TemplateInitializationIntent = NonNullable<
  NonNullable<SessionEntry["templateInitialization"]>["preparing"]
>;

export async function prepareTemplateInitializationIntent(
  plan: TemplateAddPlan,
  previousAdditions?: TemplateInitializationIntent["workspaceAdditions"],
): Promise<TemplateInitializationIntent> {
  const workspace = resolve(plan.agent.workspace);
  const root = await fsSafeRoot(workspace);
  const workspaceAdditions: Record<string, string | null> = {};
  for (const action of plan.actions) {
    if (action.kind !== "workspaceFile") {
      continue;
    }
    const path = templateContainedRelativePath(workspace, resolve(action.target));
    const key = path?.split(sep).join("/");
    if (
      !path ||
      !key ||
      !action.digest ||
      ((await root.exists(path)) && previousAdditions?.[key] !== action.digest)
    ) {
      throw new Error("Template instruction target changed before initialization intent");
    }
    workspaceAdditions[key] = action.digest;
    for (
      let parent = dirname(path);
      parent !== "." && !(await root.exists(parent));
      parent = dirname(parent)
    ) {
      workspaceAdditions[parent.split(sep).join("/")] = null;
    }
  }
  for (const [path, digest] of Object.entries(previousAdditions ?? {})) {
    if (digest !== null && !Object.hasOwn(workspaceAdditions, path) && (await root.exists(path))) {
      throw new Error(
        `Setup paused. Move ${JSON.stringify(path)} out of the agent’s workspace, then retry setup. You can review optional scripts in Agent Files afterward.`,
      );
    }
  }
  return {
    agentConfig: toAgentEntriesRecord([plan.agent.config])[plan.agent.finalId]!,
    planDigest: configuredPlanDigest(plan),
    sourceIntegrity: await configuredSourceIntegrity(plan),
    workspaceAdditions,
  };
}
