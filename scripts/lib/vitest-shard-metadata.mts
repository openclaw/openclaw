import { createHash } from "node:crypto";
import type { VitestPretestBuildMode } from "./vitest-build-prerequisites.mts";

export const COMPACT_GITHUB_GROUP_SECONDS_SCALE = 1.6;
export const COMPACT_HYBRID_GROUP_SECONDS_SCALE = 0.87;

export const VITEST_PRETEST_BUILD_SECONDS: Record<VitestPretestBuildMode, number> = {
  runtime: 60,
  "private-qa": 104,
};

export type VitestShardTimingSpec = {
  config: string;
  env?: NodeJS.ProcessEnv;
  includePatterns?: readonly string[] | null;
  timingTargets?: readonly string[];
  timingIncludePatterns?: readonly string[];
  watchMode?: boolean;
  nonRunCommand?: boolean;
};

const SHARD_NAME_ENV_KEY = "OPENCLAW_VITEST_SHARD_NAME";

function sanitizeTimingLabel(value: unknown): string {
  return String(value)
    .trim()
    .replace(/[^a-zA-Z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function hashIncludePatterns(patterns: readonly string[]): string {
  return createHash("sha1").update(JSON.stringify(patterns.toSorted())).digest("hex").slice(0, 12);
}

type CompactSplitTimingGenerationSpec = {
  configs: readonly string[];
  env?: Readonly<Record<string, string>>;
  parentShardName: string;
  stripes: readonly (readonly string[])[];
};

export type CompactSplitTimingKey = {
  expectedParts: number;
  generationKey: string;
  parentShardName: string;
  part: number;
  selectorKey: string;
};

export function parseCompactSplitTimingKey(value: string): CompactSplitTimingKey | undefined {
  const match =
    /^(.+#selector-\d+-[a-f0-9]{12})#generation-([a-f0-9]{12})#part-(\d+)-of-(\d+)#include-\d+-[a-f0-9]{12}$/u.exec(
      value,
    );
  if (!match) {
    return undefined;
  }
  const part = Number(match[3]);
  const expectedParts = Number(match[4]);
  if (part < 1 || part > expectedParts) {
    return undefined;
  }
  return {
    expectedParts,
    generationKey: `${match[1]}#generation-${match[2]}#parts-${expectedParts}`,
    parentShardName: match[1]!.slice(0, match[1]!.lastIndexOf("#selector-")),
    part,
    selectorKey: match[1]!,
  };
}

export function createCompactSplitTimingGeneration(params: CompactSplitTimingGenerationSpec): {
  selectorKey: string;
  timingKeys: string[];
} {
  const parentIncludePatterns = params.stripes.flat();
  const fileOwners = new Map<string, number>();
  for (const [index, files] of params.stripes.entries()) {
    const stripe = index + 1;
    for (const file of files) {
      const previousStripe = fileOwners.get(file);
      if (previousStripe !== undefined) {
        throw new Error(
          `duplicate test ownership for ${file} in ${params.parentShardName} ` +
            `(configs: ${params.configs.join(", ")}; stripes: ${previousStripe} and ${stripe})`,
        );
      }
      fileOwners.set(file, stripe);
    }
  }
  const selector = JSON.stringify({
    configs: [...params.configs],
    env: Object.entries(params.env ?? {}).toSorted(([left], [right]) => left.localeCompare(right)),
    includePatterns: parentIncludePatterns.toSorted(),
  });
  const selectorDigest = createHash("sha1").update(selector).digest("hex").slice(0, 12);
  const selectorKey = `${params.parentShardName}#selector-${parentIncludePatterns.length}-${selectorDigest}`;
  const generationDigest = createHash("sha1")
    .update(JSON.stringify(params.stripes.map((patterns) => patterns.toSorted())))
    .digest("hex")
    .slice(0, 12);
  return {
    selectorKey,
    timingKeys: params.stripes.map(
      (patterns, index) =>
        `${selectorKey}#generation-${generationDigest}#part-${index + 1}-of-${params.stripes.length}#include-${patterns.length}-${hashIncludePatterns(patterns)}`,
    ),
  };
}

export function resolveShardTimingKey(spec: VitestShardTimingSpec): string {
  const targets = spec.timingTargets ?? spec.includePatterns;
  if (spec.timingIncludePatterns) {
    const inherited = spec.timingIncludePatterns;
    const chunk = targets ? `#targets-${targets.length}-${hashIncludePatterns(targets)}` : "";
    return `${spec.config}#include-${inherited.length}-${hashIncludePatterns(inherited)}${chunk}`;
  }
  if (!Array.isArray(targets) || targets.length === 0) {
    return spec.config;
  }

  const shardName = sanitizeTimingLabel(spec.env?.[SHARD_NAME_ENV_KEY] ?? "");
  if (shardName && !spec.timingTargets) {
    return `${spec.config}#${shardName}`;
  }

  return `${spec.config}#include-${targets.length}-${hashIncludePatterns(targets)}`;
}

const STRIPE_FILE_SECONDS_HINTS = new Map<string, number>([
  ["src/gateway/gateway.sessions-send-settlement.product.test.ts", 676],
  ["src/agents/subagents/spawn/subagent-spawn.production-boundary.test.ts", 593],
  ["src/infra/session-cost-usage-refresh.test.ts", 183],
  ["src/cron/delivery.ambiguous-final.test.ts", 144],
  ["src/gateway/server-methods/cron-creator-transports.integration.test.ts", 105],
  ["src/gateway/session-restart-resume.test.ts", 97],
  ["src/agents/command/cli-compaction.test.ts", 52],
  ["src/config/sessions/session-cold-storage.selection.test.ts", 52],
  ["src/agents/command/session.exact-target.test.ts", 35],
  ["src/gateway/server-methods/agent.test.ts", 82],
  ["src/gateway/server-methods/chat.directive-tags.test.ts", 38],
  ["src/gateway/server-methods/sessions-rewind.test.ts", 32],
  ["src/gateway/server-methods/session-catalog-privacy.test.ts", 24],
  ["src/gateway/server-methods/chat.reset-visible-yield.test.ts", 24],
  ["src/gateway/server-methods/question.session-access.test.ts", 23],
  ["src/gateway/server-methods/board.approval.test.ts", 23],
  ["src/gateway/server-methods/sessions-reset-subagent-cleanup.test.ts", 21],
  ["src/gateway/server-methods/artifacts.request-authority.test.ts", 20],
  ["src/gateway/server-methods/sessions-create.child-custody.test.ts", 19],
  ["src/gateway/server-methods/usage.sessions-usage-owner-attribution.integration.test.ts", 19],
  ["src/gateway/server-methods/system-agent-approval.test.ts", 18],
  ["src/gateway/server-methods/sessions-mutations.catalog-queue.test.ts", 18],
  ["src/gateway/server-methods/chat-history-handler.test.ts", 17],
  ["src/gateway/server-methods/board.test.ts", 16],
  ["src/gateway/server-methods/chat-history-delta.test.ts", 15],
  ["src/gateway/server-methods/sessions-mutations.owner.test.ts", 14],
  ["src/gateway/server-methods/approval.test.ts", 14],
  ["src/gateway/server-methods/users-github.test.ts", 13],
  ["src/gateway/server-methods/chat-history-handler.cli-import.test.ts", 12],
  ["src/gateway/server-methods/board.runtime-boundaries.test.ts", 12],
  ["src/gateway/server-methods/models-auth-status.test.ts", 12],
  ["src/gateway/server-methods/question.own-run.test.ts", 12],
  ["src/gateway/server-methods/chat-send-compaction-handoff.test.ts", 11],
  ["src/gateway/server-methods/chat.abort-errors.test.ts", 11],
  ["src/gateway/server-methods/approval-shared.test.ts", 11],
  ["src/gateway/server-methods/board.plugin-capabilities.test.ts", 11],
  ["src/gateway/server-methods/plugin-approval.test.ts", 11],
  ["src/gateway/server.sessions.fixture-lifecycle.test.ts", 30],
  ["src/gateway/server.startup-fixture-lifetime.test.ts", 42],

  ["src/commands/agent.acp.test.ts", 37.2],
  ["src/commands/agent.test.ts", 30.8],
  ["src/commands/agents.roles.test.ts", 20.2],
  ["src/commands/backup-capture-privacy.test.ts", 33.1],
  ["src/commands/doctor-config-flow.billing-route.test.ts", 28.1],
  ["src/commands/doctor-config-flow.canvas-migration.test.ts", 44.5],
  ["src/commands/doctor-config-flow.legacy-composition.test.ts", 69.6],
  ["src/commands/doctor-config-flow.test.ts", 21.1],
  ["src/commands/doctor-config-flow.workspace-persistence.test.ts", 22.5],
  ["src/commands/doctor-config-preflight.admission.process.test.ts", 23.7],
  ["src/commands/doctor-config-preflight.pristine.process.test.ts", 32.1],
  ["src/commands/doctor-config-preflight.refusal.process.test.ts", 194.3],
  ["src/commands/doctor-config-preflight.state-migration-input.test.ts", 27.5],
  ["src/commands/doctor-config-preflight.test.ts", 55.4],
  ["src/commands/doctor-lint.state-isolation.test.ts", 32.5],
  ["src/commands/doctor-lint.test.ts", 26.9],
  ["src/commands/doctor-maintenance.finish-revalidation.test.ts", 23.3],
  ["src/commands/doctor-session-sqlite.deferred-plugin.test.ts", 31],
  ["src/commands/doctor-session-sqlite.memory.test.ts", 45.1],
  ["src/commands/doctor-state-migrations.test.ts", 20.4],
  ["src/commands/doctor/cron/index.test.ts", 27.7],
  ["src/commands/doctor/shared/legacy-config-migrate.validation.test.ts", 25.9],
  ["src/commands/doctor/shared/legacy-config-migrations.runtime.system-agent.test.ts", 28.3],
  ["src/commands/models/model-selection.runtime.test.ts", 21.6],
  ["test/e2e/qa-lab/runtime/gateway-support-export-runtime.test.ts", 6],
  ["test/scripts/plugin-release-git-lifecycle.test.ts", 35],
  ["test/scripts/pr-main-refresh.bootstrap.test.ts", 77],
  ["test/scripts/pr-main-refresh.checkout.test.ts", 47],
  ["test/scripts/pr-main-refresh.drift.test.ts", 51],
  ["test/scripts/pr-main-refresh.preparation.test.ts", 42],
  ["test/scripts/pr-main-refresh.recovery.test.ts", 88],
  ["test/scripts/pr-main-refresh.review.test.ts", 62],
  ["test/scripts/pr-main-refresh.supervision.test.ts", 55],
  ["test/scripts/pr-main-refresh.test.ts", 42],
  ["test/plugin-npm-package-manifest.test.ts", 26],
  ["test/scripts/run-vitest-state-cleanup.test.ts", 127],
  ["test/scripts/ci-platform-checkout.test.ts", 75],
  ["test/scripts/watch-pr-ci.test.ts", 54],
  ["src/agents/cli-runner.context-engine.test.ts", 6],
  ["src/agents/cli-runner.reliability.test.ts", 8],
  ["src/agents/cli-runner.spawn.test.ts", 45],
  ["src/cli/acp-cli-exit.process.test.ts", 6],
  ["src/cli/cli-process-child.test-helpers.test.ts", 2],
  ["src/cli/cron-output.process.test.ts", 23],
  ["src/cli/gateway-backed-exit.process.test.ts", 200],
  ["src/cli/gateway-backed-exit-health.process.test.ts", 200],
  ["src/cli/gateway-cli/run-loop.direct-stop-active-work.process.test.ts", 4],
  ["src/cli/gateway-cli/shutdown-hard-exit.process.test.ts", 1],
  ["src/cli/help-exit.process.test.ts", 27],
  ["src/cli/hooks-cli.process.test.ts", 12],
  ["src/cli/mcp-cli.import-boundary.test.ts", 4],
  ["src/cli/plugins-authoring.process.test.ts", 10],
  ["src/cli/templates-authoring-state.process.test.ts", 6],
  ["src/cli/cold-command-plugin-imports.process.test.ts", 20],
  ["src/cli/doctor-output.process.test.ts", 90],
  ["src/cli/mcp-cli.probe-exit.process.test.ts", 7],
  ["src/cli/one-shot-exit.test.ts", 25],
  ["src/cli/update-cli/update-command-lease.test.ts", 86],
  ["src/cli/update-finalization-output.process.test.ts", 25],
  ["src/auto-reply/reply/commands-export-session.test.ts", 8],
  ["src/auto-reply/reply/commands-gating.test.ts", 6],
  ["src/auto-reply/reply/commands-learn.test.ts", 8],
  ["src/auto-reply/reply/commands-plugins.install.test.ts", 6],
  ["src/auto-reply/reply/commands-status.test.ts", 12],
  ["src/auto-reply/reply/commands-system-prompt.test.ts", 8],
  ["src/agents/embedded-agent-runner/compact.hooks.test.ts", 39],
  ["src/agents/embedded-agent-runner/model.test.ts", 13],
  ["src/agents/embedded-agent-runner/run.compaction-runtime.test.ts", 53],
  ["src/agents/embedded-agent-runner/run.harness-auth-failover.test.ts", 8],
  ["src/agents/embedded-agent-runner/run.shared-integration.test.ts", 77],
  ["src/gateway/dashboard-session-title.test.ts", 23],
  ["src/gateway/server.sessions.create.accounts.test.ts", 20],
  ["src/gateway/server.sessions.create.authority.test.ts", 13],
  ["src/gateway/server.sessions.create.dispatch.test.ts", 14],
  ["src/gateway/server.sessions.create.forks.test.ts", 19],
  ["src/gateway/server.sessions.create.incognito.test.ts", 3],
  ["src/gateway/server.sessions.create.lifecycle.test.ts", 4],
  ["src/gateway/server.sessions.create.spawn.test.ts", 11],
  ["src/gateway/server.sessions.create.workspace-policy.test.ts", 24],
  ["src/gateway/server.sessions.create.worktree-selection.test.ts", 22],
  ["src/gateway/server.sessions.create.worktrees.test.ts", 23],
  ["src/gateway/server.sessions.archive-worktree-lifecycle.test.ts", 34],
  ["src/gateway/server.sessions.delete-worktree-lifecycle.test.ts", 31],
  ["src/gateway/server.chat.gateway-server-chat-b.test.ts", 37],
  ["src/gateway/server.chat.gateway-server-chat.test.ts", 22],
  ["src/gateway/server.sessions.create.projects.test.ts", 15],
  ["src/agents/worktrees/service.gc.test.ts", 41],
  ["src/agents/worktrees/service.test.ts", 43],
  ["src/agents/worktrees/service.input-files.test.ts", 21],
  ["src/agents/worktrees/service.canonical-paths.test.ts", 17],
  ["src/agents/worktrees/service.remove-lease.test.ts", 16],
  ["src/agents/sessions/agent-session-code-mode-source.test.ts", 28],
  ["src/agents/worktrees/run-lease.test.ts", 13],
  ["src/agents/cli-runner/prepare.test.ts", 42],
  ["src/agents/command/attempt-execution.cli.test.ts", 14],
  ["src/agents/harness/selection.test.ts", 10],
  ["src/agents/runtime-plan/prepare-auth.test.ts", 11],
  ["src/agents/subagents/registry/subagent-control.retirement.test.ts", 10],
  ["src/agents/subagents/spawn/subagent-spawn.authority.test.ts", 10],
  ["src/agents/worktrees/service.capacity.test.ts", 19],
  ["src/agents/worktrees/service.diagnostics.test.ts", 18],
  ["src/agents/worktrees/service.provisioned.test.ts", 24],
  ["src/infra/state-migrations.test.ts", 27],
  ["src/infra/sqlite-snapshot.test.ts", 24],
  ["src/infra/session-cost-usage.test.ts", 10],
  ["src/infra/state-migrations.audit-logs.test.ts", 7],
  ["src/cli/local-state-owner.process.test.ts", 296],
  ["src/cli/update-cli.target-schema.test.ts", 186],
  ["test/scripts/pr-worktree-provision.hooks.test.ts", 50],
  ["test/scripts/pr-worktree-provision.setup.test.ts", 84],
  ["test/scripts/pr-worktree-provision.test.ts", 41],
  ["src/gateway/managed-image-attachments.test.ts", 24],
  ["src/gateway/session-message-events.test.ts", 26],
  ["src/gateway/tool-resolution.test.ts", 43],
  ["test/scripts/test-projects-routing.test.ts", 21],
  ["ui/src/components/app-sidebar.catalog.test.ts", 4],
  ["ui/src/components/app-sidebar.interactions.test.ts", 6],
  ["ui/src/components/app-sidebar.people.test.ts", 13],
  ["ui/src/components/app-sidebar.sessions.test.ts", 10],
  ["ui/src/pages/chat/chat-responsive.browser.test.ts", 30],
  ["test/scripts/bench-sqlite-reliability.test.ts", 34],
  ["test/scripts/changed-lanes.test.ts", 5],
  ["test/scripts/ci-changed-node-test-plan.test.ts", 143],
  ["test/scripts/ci-changed-node-test-plan.source-owners.test.ts", 130],
  ["test/scripts/ci-changed-node-test-plan.policy.test.ts", 130],
  ["test/scripts/ci-changed-node-test-plan.dependency-inputs.test.ts", 148],
  ["test/scripts/ci-changed-node-test-plan.dependency-hubs.test.ts", 130],
  ["test/scripts/ci-changed-node-test-plan.config-fallback.test.ts", 130],
  ["test/scripts/ci-changed-node-test-plan.process-owners.test.ts", 143],
  ["test/scripts/ci-git-owner.test.ts", 187],
  ["test/scripts/openclaw-performance-git-lifecycle.test.ts", 136],
  ["test/scripts/ci-linux-git.test.ts", 204],
  ["test/scripts/pr-merge-outcome.test.ts", 206],
  ["test/scripts/vitest-report-owner.test.ts", 203],
  ["test/scripts/write-plugin-sdk-entry-dts.test.ts", 74],
  ["test/scripts/ci-workflow-guards.test.ts", 38],
  ["test/scripts/crabbox-wrapper.test.ts", 19],
  ["test/scripts/find-reusable-release-validation.test.ts", 8],
  ["test/scripts/install-sh.test.ts", 6],
  ["test/scripts/kitchen-sink-rpc-walk.test.ts", 5],
  ["test/scripts/managed-child-process.test.ts", 42],
  ["test/scripts/openclaw-live-updater.test.ts", 18],
  ["test/scripts/parallels-smoke-model.test.ts", 8],
  ["test/scripts/plugin-gateway-gauntlet.test.ts", 5],
  ["test/scripts/plugin-sdk-surface-report.test.ts", 6],
  ["test/scripts/pr-operation-lock.test.ts", 27],
  ["test/scripts/runtime-process-build-graph.test.ts", 30],
  ["test/scripts/test-projects.test.ts", 20],
  ["test/scripts/vitest-worker-artifacts.test.ts", 188],
  ["test/scripts/vitest-worker-artifacts.transforms.test.ts", 76],
]);
const DEFAULT_STRIPE_FILE_SECONDS = 3;
const DEFAULT_TOOLING_STRIPE_FILE_SECONDS = 2;

export function estimateVitestToolingFileSeconds(
  file: string,
  measuredSeconds?: Readonly<Record<string, number>>,
): number {
  return (
    measuredSeconds?.[file] ??
    STRIPE_FILE_SECONDS_HINTS.get(file) ??
    DEFAULT_TOOLING_STRIPE_FILE_SECONDS
  );
}

export function estimateVitestTestFileSeconds(file: string): number {
  return STRIPE_FILE_SECONDS_HINTS.get(file) ?? DEFAULT_STRIPE_FILE_SECONDS;
}
