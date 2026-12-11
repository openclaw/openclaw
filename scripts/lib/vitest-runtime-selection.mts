import { agentVitestProjectOwners } from "../../test/vitest/vitest.agents-paths.mjs";
import { databaseWorkerCoreTestFiles } from "../../test/vitest/vitest.database-worker-core-paths.mjs";
import {
  loadPatternListFromEnv,
  matchesVitestCliSelection,
} from "../../test/vitest/vitest.pattern-file.ts";
import { boundaryTestFiles } from "../../test/vitest/vitest.unit-paths.mjs";
import {
  includesRuntimeConfig,
  resolveVitestRuntimeConfigScopes,
  type VitestRuntimeTestSelection,
} from "./vitest-build-prerequisites.mts";
import { collectVitestFileFilters } from "./vitest-cli-mode.mts";
import type { VitestWorkerPreset } from "./vitest-worker-descriptor.mts";

export const TUI_PTY_BUILT_CLI_CANARY_PATTERN =
  "launches openclaw chat as local mode through a real PTY";

// These E2E proofs need only production declarations in compiled workers.
const runtimeOnlyE2eFiles = new Set([
  "extensions/browser/src/browser/extension-install.native-host.e2e.test.ts",
  "src/agents/bash-tools.exec-gateway-approval.e2e.test.ts",
  "test/e2e/qa-lab/plugins/discord-show-widget-contextual-presenter.e2e.test.ts",
  "test/scripts/doctor-config-preflight-plugin-index.built-cli.e2e.test.ts",
  "test/scripts/sqlite-sessions-transcripts-flip-proof.built-cli.e2e.test.ts",
]);

// These selections need no compiled test-only fixtures.
const runtimeOnlyUnitFiles = new Set([
  "extensions/google-meet/src/transports/chrome-startup.test.ts",
  "src/agents/agent-tools.delegated-authority.test.ts",
  "src/agents/provider-auth-websocket.test.ts",
  "src/agents/session-placement-computer.test.ts",
  "src/agents/session-tool-result-guard.tool-result-persist-hook.test.ts",
  "src/agents/sessions/agent-session-steering-context.test.ts",
  "src/agents/subagents/announce/subagent-announce.incognito.test.ts",
  "src/agents/subagents/registry/subagent-control.accounting.test.ts",
  ...agentVitestProjectOwners.spawnProductionBoundary.include,
  "src/agents/tools/sessions-send-communication.test.ts",
  "src/auto-reply/reply/commands-system-prompt.test.ts",
  "src/auto-reply/reply/dispatch-acp.test.ts",
  "src/auto-reply/reply/dispatch-from-config.delivery.test.ts",
  "src/auto-reply/reply/dispatch-from-config.lifecycle.test.ts",
  "src/auto-reply/reply/dispatch-from-config.test.ts",
  "src/auto-reply/reply/followup-runner.test.ts",
  "src/auto-reply/reply/groups.test.ts",
  "src/commands/agent.test.ts",
  "src/commands/doctor-config-preflight.container-upgrade.test.ts",
  "src/commands/doctor-maintenance.schema-preflight.test.ts",
  "src/commands/doctor-maintenance.stopped-systemd.test.ts",
  "src/commands/doctor-plugin-package-consent.test.ts",
  "src/commands/doctor/shared/missing-configured-plugin-install.version-drift.test.ts",
  "src/config/io.load-async.test.ts",
  "src/cron/session-run.session-model-strictness.integration.test.ts",
  "src/flows/doctor-health.managed-admission.test.ts",
  "src/flows/doctor-health.managed-approvals.test.ts",
  "src/flows/doctor-health.managed-settlement.test.ts",
  "src/flows/doctor-health.migration-refusal.test.ts",
  "src/flows/doctor-health.nocow.test.ts",
  "src/flows/doctor-health.plugin-load.test.ts",
  "src/flows/doctor-health.readonly-config.test.ts",
  "src/flows/doctor-health.readonly-filesystem.test.ts",
  "src/flows/doctor-health.update-schema.test.ts",
  "src/gateway/client-callsites.guard.test.ts",
  "src/gateway/server-close.cron.test.ts",
  "src/gateway/server-cron-completion.test.ts",
  "src/gateway/server-cron-failure-repair.final-effect.test.ts",
  "src/gateway/server-cron-lazy.shutdown.test.ts",
  "src/gateway/server-cron-lazy.test.ts",
  "src/gateway/server-cron-notice-delivery.test.ts",
  "src/gateway/server-cron-notice-repair-silence.test.ts",
  "src/gateway/server-cron-notifications.repair.test.ts",
  "src/gateway/server-cron-notifications.test.ts",
  "src/gateway/server-cron-primary-webhook.test.ts",
  "src/gateway/server-cron-reconciled.test.ts",
  "src/gateway/server-cron.drain.test.ts",
  "src/gateway/server-cron.mcp-reload.test.ts",
  "src/gateway/server-cron.session-target.test.ts",
  "src/gateway/server-cron.stream-lifecycle.test.ts",
  "src/gateway/server-cron.test.ts",
  "src/gateway/server-methods/cron-stream-approval.integration.test.ts",
  "src/gateway/server-methods/session-catalog-privacy.test.ts",
  "src/gateway/server-methods/sessions-github-read.target.test.ts",
  "src/gateway/server-methods/sessions-lifecycle-dormant.test.ts",
  "src/gateway/server-reload-hot.cron-lazy.test.ts",
  "src/gateway/server.beam-owned-view.test.ts",
  "src/gateway/server.config-patch.test.ts",
  "src/gateway/server.cron-schedule-validation.test.ts",
  "src/gateway/server.cron.test.ts",
  "src/gateway/server.plugin-reload-send-continuation.product.test.ts",
  "src/gateway/server.plugin-reload-send-revocation.product.test.ts",
  "src/gateway/server.sessions.fixture-lifecycle.test.ts",
  "src/gateway/server.setup-config-application.product.test.ts",
  "src/gateway/server.startup-fixture-lifetime.test.ts",
  "src/gateway/server.subagent-transcript-conflict.test.ts",
  "src/gateway/session-activity-summaries.freshness.test.ts",
  "src/gateway/session-row-projection.subagent-index.test.ts",
  "src/gateway/session-subagent-resume.test.ts",
  "src/gateway/session-utils.queued-collector-narrow-abort.test.ts",
  "src/gateway/talk/client-permission-parity.test.ts",
  "src/gateway/test-helpers.acquisition.test.ts",
  "src/gateway/tool-resolution.swarm-collector.test.ts",
  "src/plugins/doctor-repair-setup.test.ts",
  "src/plugins/loader.runtime-registry.test.ts",
  "src/plugins/plugin-generation-source-inspection.worker.test.ts",
  "src/plugins/plugin-generation-worker.test.ts",
  "src/plugins/update.test.ts",
  "src/state/dreaming-startup-admission.test.ts",
  "src/status/status-text.test.ts",
  "src/update/prepare-failure.test.ts",
  "test/canonical-descendant.integration.test.ts",
  "test/codex-account-usage.integration.test.ts",
  "test/codex-settled-turn-finalization.integration.test.ts",
  "test/codex-project-move.integration.test.ts",
  "test/codex-web-search-native.integration.test.ts",
  "test/codex-web-search-policy.integration.test.ts",
  "test/conversation-tools.codex.integration.test.ts",
  "test/cron-conversation-delivery.codex.integration.test.ts",
  "test/decision-tool.codex.integration.test.ts",
  "test/plugins/chat-abort-codex.gateway.test.ts",
  "test/plugins/codex-native-search.gateway.test.ts",
  "test/plugins/deep-research-routing.gateway.test.ts",
  "test/runtime-agent.codex-initialization.integration.test.ts",
  "test/scripts/ci-git-prerequisites.test.ts",
  "test/scripts/ci-node-test-plan.selection-capacity.test.ts",
  "test/scripts/ci-node-test-volume.test.ts",
  "test/scripts/ci-test-timings-tooling.test.ts",
  "test/scripts/eager-import-closure.test.ts",
  "test/scripts/lint-suppressions.test.ts",
  "test/scripts/plugin-sdk-surface-report.test.ts",
  "test/scripts/pr-worktree-provision.test.ts",
  "test/scripts/pr-wrapper-source-closure.test.ts",
  "test/scripts/runtime-process-build-graph.test.ts",
  "test/scripts/type-suppression-inventory.test.ts",
  "test/skill-usage.codex.integration.test.ts",
  "test/slack-outbound-permanent-rejection-loopback.test.ts",
  "test/vitest-projects-config.test.ts",
]);

// These selections need only source tooling and compiled harness entries.
const toolingOnlyUnitFiles = new Set([
  "test/scripts/changed-lanes.test.ts",
  "test/scripts/check-runtime-process-lifecycle.test.ts",
  "test/scripts/ci-git-owner.test.ts",
  "test/scripts/ci-linux-git.test.ts",
  "src/infra/boundary-path.test.ts",
  "src/infra/git-root.test.ts",
  "src/infra/home-dir.test.ts",
  "src/infra/openclaw-exec-env.test.ts",
  "src/infra/openclaw-root.test.ts",
  "src/infra/package-json.test.ts",
  "src/infra/path-env.test.ts",
  "src/infra/stable-node-path.test.ts",
  "test/control-ui-import-boundary.test.ts",
  "test/extension-test-boundary.test.ts",
  "test/plugin-extension-import-boundary.test.ts",
  "test/vitest-pr-exempt-retention.test.ts",
  "test/scripts/vitest-prebuilt-ai.test.ts",
  "test/scripts/check-database-worker-ratchet.test.ts",
  "test/scripts/ci-changed-build-selection.test.ts",
  "test/scripts/ci-changed-node-test-plan.config-fallback.test.ts",
  "test/scripts/ci-changed-node-test-plan.dependency-hubs.test.ts",
  "test/scripts/ci-changed-node-test-plan.integration.test.ts",
  "test/scripts/ci-failed-tests.test.ts",
  "test/scripts/ci-workflow-cost.test.ts",
  "test/scripts/ci-workflow-complete.test.ts",
  "test/scripts/ci-test-runtime-trial.test.ts",
  "test/scripts/ci-test-timings.test.ts",
  "test/scripts/ci-ui-e2e-selection.test.ts",
  "test/scripts/database-worker-compat.test.ts",
  "test/scripts/eager-import-closure.test.ts",
  "test/scripts/personal-credential-writer-guard.test.ts",
  "test/scripts/pr-wrapper-source-closure.test.ts",
  "test/scripts/runtime-process-build-graph.test.ts",
  "test/scripts/update-restart-module-outcome.test.ts",
  "test/scripts/vitest-isolated.test.ts",
  "test/scripts/vitest-runtime-worker-selection.test.ts",
  "test/scripts/vitest-worker-artifacts.batch.test.ts",
  "test/scripts/run-vitest-progress.test.ts",
  "test/scripts/run-vitest.test.ts",
  "test/scripts/extension-test-plan.test.ts",
  "test/scripts/test-extension.test.ts",
  "test/scripts/test-projects.test.ts",
  "test/scripts/test-projects-routing.test.ts",
  "test/scripts/native-glob-coordinates.test.ts",
  "test/scripts/plugin-sdk-surface-report.test.ts",
]);

/** A selection supported by both narrow graphs must retain its parent's graph. */
export function selectVitestWorkerPreset(
  runtimeOnly: boolean,
  toolingOnly: boolean,
  parent?: VitestWorkerPreset,
): VitestWorkerPreset {
  if (parent === "runtime" && runtimeOnly) {
    return "runtime";
  }
  return toolingOnly ? "tooling" : runtimeOnly ? "runtime" : "full";
}

/** Share the exact group decision between CI's archive hint and worker owner. */
export function resolveCiVitestWorkerPreset(
  plans: {
    target?: string;
    configs?: string[];
    includePatterns?: readonly string[] | null;
    requiresDist?: boolean;
    pretestBuildMode?: string;
    env?: NodeJS.ProcessEnv;
  }[],
  hasExtraArgs = false,
): VitestWorkerPreset {
  const supports = (
    files: typeof areRuntimeOnlyVitestUnitFiles,
    selection: typeof shouldUseRuntimeOnlyVitestWorkers,
    allowRuntimeBuild = false,
  ) =>
    !hasExtraArgs &&
    plans.length > 0 &&
    plans.every((plan) =>
      plan.target !== undefined
        ? files([plan.target])
        : plan.configs?.length === 1 &&
          (Boolean(plan.includePatterns?.length) ||
            (plan.includePatterns == null &&
              plan.configs[0] === "test/vitest/vitest.boundary.config.ts")) &&
          !plan.requiresDist &&
          (plan.pretestBuildMode === undefined ||
            (allowRuntimeBuild && plan.pretestBuildMode === "runtime")) &&
          selection(
            plan.configs[0]!,
            [],
            // Group include metadata replaces the parent's include file at launch.
            { ...plan.env, OPENCLAW_VITEST_INCLUDE_FILE: undefined },
            undefined,
            plan.includePatterns ?? undefined,
          ),
    );
  return selectVitestWorkerPreset(
    supports(
      (files) =>
        files.length > 0 &&
        files.every((file) => runtimeOnlyUnitFiles.has(file) || runtimeOnlyE2eFiles.has(file)),
      shouldUseRuntimeOnlyVitestWorkers,
      true,
    ),
    supports(areToolingOnlyVitestUnitFiles, shouldUseToolingOnlyVitestWorkers),
  );
}

function areToolingOnlyVitestUnitFiles(files: readonly string[]): boolean {
  return files.length > 0 && files.every((file) => toolingOnlyUnitFiles.has(file));
}

function selectedFiles(
  args: string[],
  env: NodeJS.ProcessEnv,
  includePatterns?: readonly string[],
  unfilteredFiles: readonly string[] = [],
) {
  const included = includePatterns ?? loadPatternListFromEnv("OPENCLAW_VITEST_INCLUDE_FILE", env);
  const files = included ?? collectVitestFileFilters(args);
  return (included === null && files.length === 0 ? unfilteredFiles : files).map((file) =>
    file.replaceAll("\\", "/").replace(/^\.\//u, ""),
  );
}

export function shouldUseToolingOnlyVitestWorkers(
  config: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  _testNamePattern?: string | RegExp,
  includePatterns?: readonly string[],
): boolean {
  // New boundary owners stay full until their worker requirements are qualified.
  const boundary = config === "test/vitest/vitest.boundary.config.ts";
  return (
    (boundary || config === "test/vitest/vitest.tooling.config.ts") &&
    areToolingOnlyVitestUnitFiles(
      selectedFiles(args, env, includePatterns, boundary ? boundaryTestFiles : []),
    )
  );
}

function areRuntimeOnlyVitestUnitFiles(files: readonly string[]): boolean {
  return files.length > 0 && files.every((file) => runtimeOnlyUnitFiles.has(file));
}

/** Broad or mixed selections retain the complete test-fixture compiler graph. */
export function shouldUseRuntimeOnlyVitestWorkers(
  config: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  testNamePattern?: string | RegExp,
  includePatterns?: readonly string[],
): boolean {
  const files = selectedFiles(args, env, includePatterns);
  if (files.length === 0) {
    return false;
  }
  if (config === "test/vitest/vitest.e2e.config.ts") {
    return files.every((file) => runtimeOnlyE2eFiles.has(file));
  }
  if (
    (config === "test/vitest/vitest.agents-core.config.ts" ||
      config === "test/vitest/vitest.agents-support.config.ts" ||
      config === "test/vitest/vitest.agents-spawn-production-boundary.config.ts" ||
      config === "test/vitest/vitest.auto-reply.config.ts" ||
      config === "test/vitest/vitest.auto-reply-reply.config.ts" ||
      config === "test/vitest/vitest.commands.config.ts" ||
      config === "test/vitest/vitest.extensions.config.ts" ||
      config === "test/vitest/vitest.cron.config.ts" ||
      config === "test/vitest/vitest.infra.config.ts" ||
      config === "test/vitest/vitest.runtime-config.config.ts" ||
      config === "test/vitest/vitest.plugins.config.ts" ||
      config === "test/vitest/vitest.tooling.config.ts" ||
      config === "test/vitest/vitest.tooling-isolated.config.ts" ||
      config === "test/vitest/vitest.unit.config.ts" ||
      config === "test/vitest/vitest.unit-src.config.ts" ||
      config === "test/vitest/vitest.unit-fast.config.ts" ||
      config === "test/vitest/vitest.unit-fast-isolated.config.ts" ||
      config === "test/vitest/vitest.gateway-client.config.ts" ||
      config === "test/vitest/vitest.gateway.config.ts" ||
      config === "test/vitest/vitest.gateway-database-workers.config.ts" ||
      config === "test/vitest/vitest.gateway-methods.config.ts" ||
      config === "test/vitest/vitest.gateway-server.config.ts") &&
    areRuntimeOnlyVitestUnitFiles(files)
  ) {
    return true;
  }
  const pattern = typeof testNamePattern === "string" ? testNamePattern : testNamePattern?.source;
  // Only the built CLI canaries avoid the native-owner fixture graph.
  return (
    config === "test/vitest/vitest.tui-pty.config.ts" &&
    env.OPENCLAW_TUI_PTY_USE_BUILT_CLI === "1" &&
    pattern === TUI_PTY_BUILT_CLI_CANARY_PATTERN &&
    files.every((file) => file === "src/tui/tui-pty-local.e2e.test.ts")
  );
}

/** Bind installed CLI matching without adding runtime dependencies to CI planning. */
export function resolveVitestRuntimeCliSelections(
  config: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  sourceMode = false,
): VitestRuntimeTestSelection[] {
  return resolveVitestRuntimeConfigScopes(config).map(({ file: scopedFile, configs, dir }) => ({
    configs,
    sourceMode,
    matchesFile: (file, included, includePatterns) =>
      file === scopedFile &&
      matchesVitestCliSelection(file, included ? [file] : [], args, dir, env, includePatterns),
  }));
}

/** Keep known worker compilation outside dynamically imported test cases. */
export function shouldPrepareVitestCoreWorkers(
  config: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  includePatterns?: readonly string[] | null,
): boolean {
  // Prepare broad native-declaration projects before the test watchdog starts.
  if (
    [
      "test/vitest/vitest.channels.config.ts",
      "test/vitest/vitest.gateway-methods.config.ts",
    ].includes(config) &&
    collectVitestFileFilters(args).length === 0 &&
    includePatterns == null &&
    !env.OPENCLAW_VITEST_INCLUDE_FILE?.trim()
  ) {
    return true;
  }
  const configs = [config];
  const workers = [
    ...(includesRuntimeConfig(configs, "test/vitest/vitest.tooling.config.ts")
      ? ["test/scripts/runtime-process-build-graph.test.ts"]
      : []),
    ...(includesRuntimeConfig(configs, "test/vitest/vitest.unit-fast.config.ts")
      ? ["src/agents/sessions/windows-git-bash-path.test.ts"]
      : []),
    ...(includesRuntimeConfig(configs, "test/vitest/vitest.infra.config.ts")
      ? databaseWorkerCoreTestFiles
      : []),
    ...(includesRuntimeConfig(configs, "test/vitest/vitest.contracts-plugin.config.ts")
      ? ["src/plugins/contracts/plugin-sdk-package-contract-guardrails.test.ts"]
      : []),
    ...(includesRuntimeConfig(configs, "test/vitest/vitest.e2e.config.ts")
      ? ["test/e2e/gateway-transcripts-discord-capture.e2e.test.ts"]
      : []),
  ];
  const gatewayStartupWorkers = ["src/gateway/server-runtime-config.test.ts"];
  const codeModeWorker = "src/agents/code-mode.import-boundary.test.ts";
  return (
    workers.some((file) =>
      matchesVitestCliSelection(file, [file], args, "", env, includePatterns),
    ) ||
    // These focused startup selections need native stores before their watchdog starts.
    // Match their project directory so basename filters and exclusions keep working.
    (includesRuntimeConfig(configs, "test/vitest/vitest.gateway-server.config.ts") &&
      gatewayStartupWorkers.some((file) =>
        matchesVitestCliSelection(file, [file], args, "src/gateway", env, includePatterns),
      )) ||
    ((includesRuntimeConfig(configs, agentVitestProjectOwners.core.config) ||
      includesRuntimeConfig(configs, agentVitestProjectOwners.all.config)) &&
      matchesVitestCliSelection(
        codeModeWorker,
        [codeModeWorker],
        args,
        agentVitestProjectOwners.core.dir,
        env,
        includePatterns,
      ))
  );
}
