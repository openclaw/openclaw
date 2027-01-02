import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { canPrepareOrdinaryTemplate } from "./checkout-policy-key.js";
import { isSandboxWritableWorktreeSource } from "./checkout-policy.js";
import { requireGit } from "./git.js";
import { withWorktreePreparationTiming } from "./preparation-timing.js";
import {
  MAX_RECENT_TEMPLATES,
  RECENT_TEMPLATE_MAX_AGE_MS,
  recentWorktreeTemplates,
} from "./run-end-lifecycle.js";
import { listTemplatesAsync } from "./template-registry-async.js";
import {
  managedWorktreeTemplateCacheKey,
  type RecentWorktreeTemplate,
} from "./template-registry.js";

const log = createSubsystemLogger("agents/worktrees");
const restoredSourceTemplates = new WeakSet<ReturnType<typeof recentWorktreeTemplates>>();

async function restoreRecentSourceTemplates(
  recipes: ReturnType<typeof recentWorktreeTemplates>,
  commitGuard: () => void,
) {
  if (restoredSourceTemplates.has(recipes)) {
    return;
  }
  const records = await listTemplatesAsync(process.env, commitGuard);
  commitGuard();
  if (restoredSourceTemplates.has(recipes)) {
    return;
  }
  restoredSourceTemplates.add(recipes);
  const expiresBefore = Date.now() - RECENT_TEMPLATE_MAX_AGE_MS;
  const restored = records
    .filter(
      (record) =>
        record.status === "ready" &&
        record.lastUsedAt > expiresBefore &&
        !recipes.has(record.cacheKey) &&
        record.cacheKey === managedWorktreeTemplateCacheKey({ ...record, sourceOnly: true }),
    )
    .toSorted((a, b) => b.lastUsedAt - a.lastUsedAt)
    .slice(0, MAX_RECENT_TEMPLATES - recipes.size);
  if (restored.length === 0) {
    return;
  }
  const active = [...recipes];
  for (const record of restored.toReversed()) {
    const discovery = recipes.discoveryFor(record.repoRoot);
    recipes.set(record.cacheKey, {
      request: { template: record, sourceOnly: true },
      usedAt: record.lastUsedAt,
      discovery,
      targetCommit: record.sourceCommit,
      preparedCommit: record.sourceCommit,
    });
  }
  // Keep active templates more recent than the ones we just restored.
  for (const [key, recipe] of active) {
    recipes.delete(key);
    recipes.set(key, recipe);
  }
}

function suspendRepositoryDiscovery(
  recipes: ReturnType<typeof recentWorktreeTemplates>,
  failed: RecentWorktreeTemplate,
  pin: RecentWorktreeTemplate["discovery"]["pin"],
  reason: unknown,
) {
  if (failed.discovery.pin !== pin) {
    return;
  }
  const { repoRoot } = failed.request.template;
  if (pin) {
    pin.retryAt = Date.now() + RECENT_TEMPLATE_MAX_AGE_MS;
  }
  for (const [key, recipe] of recipes) {
    if (recipe.request.template.repoRoot === repoRoot) {
      recipes.delete(key);
    }
  }
  const scope = pin
    ? "for repeated checkouts of the same commit"
    : "until another successful create";
  log.warn(
    `managed template background discovery suspended for ${repoRoot} ${scope}: ${String(reason)}`,
  );
}

// The idle pass runs it for every recent repository, and maintenance runs it for one after a
// create, because a host that is never idle would otherwise leave templates behind origin.
export async function prewarmRecentManagedTemplates(params: {
  getConfig: () => OpenClawConfig;
  signal: AbortSignal;
  shouldDefer?: () => Promise<boolean>;
  repoRoot?: string;
  restoreRecentSources?: boolean;
}): Promise<Map<string, string>> {
  const config = params.getConfig();
  const observed = new Map<string, string>();
  if (config.worktreeAcceleration === false) {
    return observed;
  }
  const recipes = recentWorktreeTemplates(process.env);
  const commitGuard = () => {
    params.signal.throwIfAborted();
    if (params.getConfig() !== config) {
      throw new Error("Managed template prewarm configuration changed");
    }
  };
  if (params.restoreRecentSources) {
    await restoreRecentSourceTemplates(recipes, commitGuard);
  }
  if (!recipes.size) {
    return observed;
  }
  const [{ observeWorktreeBase, resolveWorktreeBase }, { managedWorktrees }] = await Promise.all([
    import("./base-ref.js"),
    import("./service.js"),
  ]);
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
    const { pin } = recipe.discovery;
    let discovering = false;
    try {
      const now = Date.now();
      if (
        recipe.preparedCommit &&
        now >= recipe.discovery.nextFetchAt &&
        now >= (pin?.retryAt ?? 0)
      ) {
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
            recipe,
            pin,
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
        } else if (base.noOrigin && recipe.request.sourceOnly) {
          recipe.targetCommit = base.commit;
        }
      }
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
          break;
        }
        recipe.preparedCommit = targetCommit;
        log.info(
          `managed template background refresh targetCommit=${targetCommit} durationMs=${Math.round(performance.now() - started)}`,
        );
      }
      if (recipe.request.sourceOnly && recipe.preparedCommit === recipe.targetCommit) {
        observed.set(repoRoot, recipe.targetCommit);
      }
    } catch (error) {
      commitGuard();
      if (discovering) {
        suspendRepositoryDiscovery(recipes, recipe, pin, error);
      } else {
        log.debug(`managed template background refresh unavailable: ${String(error)}`);
      }
    }
  }
  return observed;
}
