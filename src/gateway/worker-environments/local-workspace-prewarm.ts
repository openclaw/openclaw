import fs from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { listAgentIds } from "../../agents/agent-scope-config.js";
import { resolveSandboxConfigForAgent } from "../../agents/sandbox/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { localWorkspaceProjectionRoot } from "./local-workspace-paths.js";

const log = createSubsystemLogger("agents/worktrees");

type RequestedDependencyTemplate = {
  agentId: string;
  repoRoot: string;
  templateRoot: string;
  baseCommit: string;
  identityKey?: string;
  usedAt: number;
};

const requestedTemplates = new Map<string, RequestedDependencyTemplate>();

export function requestLocalWorkspaceTemplate(
  key: string,
  request: Omit<RequestedDependencyTemplate, "usedAt">,
) {
  if (requestedTemplates.has(key)) {
    return;
  }
  requestedTemplates.set(key, { ...request, usedAt: Date.now() });
  if (requestedTemplates.size > 32) {
    const oldest = requestedTemplates.keys().next();
    if (!oldest.done) {
      requestedTemplates.delete(oldest.value);
      log.debug("Sandbox dependency prewarm request limit reached");
    }
  }
}

export async function prewarmLocalWorkspaceTemplates(params: {
  getConfig: () => OpenClawConfig;
  signal: AbortSignal;
  shouldDefer?: () => Promise<boolean>;
}): Promise<void> {
  const config = params.getConfig();
  if (config.worktreeAcceleration === false || (await params.shouldDefer?.())) {
    return;
  }
  const { signal } = params;
  const commitGuard = () => {
    signal.throwIfAborted();
    if (params.getConfig() !== config) {
      throw new Error("Sandbox dependency prewarm configuration was replaced");
    }
  };
  const env = process.env;
  const { recentWorktreeTemplates, withWorktreeRunEnd } =
    await import("../../agents/worktrees/run-end-lifecycle.js");
  const { prewarmRecentManagedTemplates } =
    await import("../../agents/worktrees/template-prewarm.js");
  const managedBases = await prewarmRecentManagedTemplates({
    ...params,
    restoreRecentSources: true,
  });
  const recipes = [...recentWorktreeTemplates(env).values()].filter(
    (recipe) => recipe.request.sourceOnly,
  );
  if ((!requestedTemplates.size && !recipes.length) || signal.aborted) {
    return;
  }
  await setImmediate();
  if (await params.shouldDefer?.()) {
    return;
  }
  const templateRoot = await localWorkspaceProjectionRoot(env);
  const requested = [...requestedTemplates].filter(
    ([, request]) => request.templateRoot === templateRoot,
  );
  const [
    { withWorktreeMutationLease },
    { resolveRepository },
    { withWorktreeSources },
    { prepareLocalWorkspaceTemplate },
    { resolveSandboxDependencyTemplateIdentity },
    { isSandboxWritableWorktreeSource },
  ] = await Promise.all([
    import("../../agents/worktrees/allocation.js"),
    import("../../agents/worktrees/repository-paths.js"),
    import("../../agents/worktrees/service-preparation.js"),
    import("./local-workspace-template.js"),
    import("../../agents/sandbox/dependency-template.js"),
    import("../../agents/worktrees/checkout-policy.js"),
  ]);
  const attempted = new Map<string, boolean>();
  for (const agentId of new Set([
    ...requested.map(([, request]) => request.agentId),
    ...listAgentIds(config),
  ])) {
    const sandbox = resolveSandboxConfigForAgent(config, agentId);
    try {
      commitGuard();
      const identity = await resolveSandboxDependencyTemplateIdentity(sandbox, {
        signal,
        assertCurrent: commitGuard,
      });
      if (!identity) {
        for (const [key, request] of requested) {
          if (request.agentId === agentId) {
            requestedTemplates.delete(key);
          }
        }
        continue;
      }
      const prepare = async ({
        repoRoot,
        baseCommit,
        usedAt,
      }: Pick<RequestedDependencyTemplate, "repoRoot" | "baseCommit" | "usedAt">) => {
        const key = JSON.stringify([repoRoot, baseCommit, identity.key]);
        const previous = attempted.get(key);
        if (previous !== undefined) {
          return previous;
        }
        attempted.set(key, false);
        try {
          if (await isSandboxWritableWorktreeSource({ repoRoot }, config, env)) {
            commitGuard();
            return false;
          }
          const repository = await resolveRepository(repoRoot);
          const ready = await withWorktreeRunEnd(env, () =>
            withWorktreeMutationLease(
              { env, signal, commitGuard, id: `template-prewarm:${agentId}`, idleIoPriority: true },
              (guard) =>
                withWorktreeSources(env, async (retainRepository) => {
                  await retainRepository({ ...guard, repository });
                  guard.commitGuard();
                  await fs.mkdir(templateRoot, { recursive: true, mode: 0o700 });
                  const prepared = await prepareLocalWorkspaceTemplate({
                    source: repository.repoRoot,
                    repoRoot: repository.repoRoot,
                    baseCommit,
                    temporaryRoot: templateRoot,
                    templateRoot,
                    env,
                    sandbox,
                    identity,
                    backgroundUsedAt: usedAt,
                    buildCacheInputs: [],
                    guard: { ...guard, signal: guard.signal ?? signal },
                  });
                  await prepared?.record.release();
                  return prepared !== undefined;
                }),
            ),
          );
          attempted.set(key, ready);
          return ready;
        } catch {
          commitGuard();
          log.debug(`sandbox dependency template prewarm unavailable for repository ${repoRoot}`);
          return false;
        }
      };
      for (const [key, request] of requested) {
        if (request.agentId !== agentId) {
          continue;
        }
        if (await params.shouldDefer?.()) {
          return;
        }
        const replaced = request.identityKey !== undefined && request.identityKey !== identity.key;
        if (replaced || (await prepare(request))) {
          requestedTemplates.delete(key);
        }
      }
      for (const { request, usedAt } of recipes.toReversed()) {
        const repoRoot = request.template.repoRoot;
        const baseCommit = managedBases.get(repoRoot);
        if (baseCommit) {
          if (await params.shouldDefer?.()) {
            return;
          }
          await prepare({ repoRoot, baseCommit, usedAt });
        }
      }
    } catch {
      if (signal.aborted || params.getConfig() !== config) {
        return;
      }
      log.debug(`sandbox dependency template prewarm unavailable for agent ${agentId}`);
    }
  }
}
