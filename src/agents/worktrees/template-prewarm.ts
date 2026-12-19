import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { canPrepareOrdinaryTemplate } from "./checkout-policy-key.js";
import { isSandboxWritableWorktreeSource } from "./checkout-policy.js";
import { requireGit } from "./git.js";
import { withWorktreePreparationTiming } from "./preparation-timing.js";
import { recentWorktreeTemplates } from "./run-end-lifecycle.js";

const log = createSubsystemLogger("agents/worktrees");

function suspendRepositoryDiscovery(
  recipes: ReturnType<typeof recentWorktreeTemplates>,
  repoRoot: string,
  reason: unknown,
) {
  for (const [key, recipe] of recipes) {
    if (recipe.request.template.repoRoot === repoRoot) {
      recipes.delete(key);
    }
  }
  log.warn(
    `managed template background discovery suspended for ${repoRoot} until another successful create: ${String(reason)}`,
  );
}

// The idle pass runs it for every recent repository, and maintenance runs it for one after a
// create, because a host that is never idle would otherwise leave templates behind origin.
export async function prewarmRecentManagedTemplates(params: {
  getConfig: () => OpenClawConfig;
  signal: AbortSignal;
  shouldDefer?: () => Promise<boolean>;
  repoRoot?: string;
}): Promise<Map<string, string>> {
  const config = params.getConfig();
  const observed = new Map<string, string>();
  if (config.worktreeAcceleration === false) {
    return observed;
  }
  const recipes = recentWorktreeTemplates(process.env);
  if (!recipes.size) {
    return observed;
  }
  const [{ observeWorktreeBase, resolveWorktreeBase }, { managedWorktrees }] = await Promise.all([
    import("./base-ref.js"),
    import("./service.js"),
  ]);
  const commitGuard = () => {
    params.signal.throwIfAborted();
    if (params.getConfig() !== config) {
      throw new Error("Managed template prewarm configuration changed");
    }
  };
  const observe = (repoRoot: string, commit: string) => {
    for (const recipe of recipes.values()) {
      if (recipe.request.template.repoRoot === repoRoot) {
        recipe.targetCommit = commit;
      }
    }
  };
  using _ = observeWorktreeBase(observe);
  for (const [key, recipe] of recipes) {
    commitGuard();
    const repoRoot = recipe.request.template.repoRoot;
    if (params.repoRoot !== undefined && repoRoot !== params.repoRoot) {
      continue;
    }
    if (await params.shouldDefer?.()) {
      break;
    }
    if (await isSandboxWritableWorktreeSource(recipe.request.template, config, process.env)) {
      commitGuard();
      continue;
    }
    commitGuard();
    observed.set(repoRoot, recipe.targetCommit);
    let discovering = false;
    try {
      const now = Date.now();
      if (recipe.preparedCommit && now >= recipe.discovery.nextFetchAt) {
        recipe.discovery.nextFetchAt = now + 120_000;
        discovering = true;
        const base = await resolveWorktreeBase(
          repoRoot,
          undefined,
          params.signal,
          commitGuard,
          "preserve",
          true,
        );
        discovering = false;
        if (base.fetchSucceeded === false) {
          commitGuard();
          suspendRepositoryDiscovery(
            recipes,
            repoRoot,
            base.warning ?? "default-branch fetch failed",
          );
          continue;
        }
        if (base.fetchSucceeded) {
          const tip = await requireGit(
            repoRoot,
            ["rev-parse", "--verify", `${base.gitOperand}^{commit}`],
            { signal: params.signal, beforeRun: commitGuard, idleIoPriority: true },
          );
          observe(repoRoot, tip);
        }
      }
      observed.set(repoRoot, recipe.targetCommit);
      let skipped = false;
      while (recipe.targetCommit !== recipe.preparedCommit) {
        if (await params.shouldDefer?.()) {
          return observed;
        }
        const targetCommit = recipe.targetCommit;
        if (
          !recipe.request.sourceOnly &&
          !(await canPrepareOrdinaryTemplate(
            repoRoot,
            recipe.request.template.commonDir,
            targetCommit,
            { signal: params.signal, beforeRun: commitGuard, idleIoPriority: true },
          ))
        ) {
          if (recipes.get(key) === recipe) {
            recipes.delete(key);
          }
          skipped = true;
          break;
        }
        const started = performance.now();
        const prepared = await withWorktreePreparationTiming("managed-prewarm", () =>
          managedWorktrees.prewarm(
            { ...recipe.request, targetCommit, backgroundUsedAt: recipe.usedAt },
            { signal: params.signal, commitGuard, idleIoPriority: true },
          ),
        );
        if (!prepared) {
          skipped = true;
          break;
        }
        recipe.preparedCommit = targetCommit;
        log.info(
          `managed template background refresh targetCommit=${targetCommit} durationMs=${Math.round(performance.now() - started)}`,
        );
      }
      if (skipped) {
        observed.delete(repoRoot);
        continue;
      }
      observed.set(repoRoot, recipe.targetCommit);
    } catch (error) {
      commitGuard();
      if (discovering) {
        suspendRepositoryDiscovery(recipes, repoRoot, error);
      } else {
        log.debug(`managed template background refresh unavailable: ${String(error)}`);
      }
    }
  }
  return observed;
}
