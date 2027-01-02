import path from "node:path";
import { BUNDLED_PLUGIN_ROOT_DIR } from "../../scripts/lib/bundled-plugin-paths.mjs";
import { cliProcessTestFiles } from "./vitest.cli-process-paths.mjs";
import { databaseWorkerCoreTestFiles } from "./vitest.database-worker-core-paths.mjs";
import { filterFilesByPatterns, isPlainRepoRelativePath } from "./vitest.include-patterns.ts";
import { markdownTestFiles } from "./vitest.markdown-paths.mjs";
import { isSharedVitestExcludedPath } from "./vitest.pattern-file.ts";

export const unitTestIncludePatterns = [
  "src/**/*.test.ts",
  "packages/**/*.test.ts",
  "test/**/*.test.ts",
];

export const boundaryTestFiles = [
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
];

export const e2eSourceTestFiles = [
  "extensions/telegram/src/telegram-ingress-coalescing.e2e.test.ts",
  "src/agents/agent-tools.before-tool-call.e2e.test.ts",
  "src/agents/bash-tools.exec-gateway-approval.e2e.test.ts",
  "src/agents/bash-tools.exec-run-jobs.e2e.test.ts",
  "src/agents/bash-tools.process.e2e.test.ts",
  "src/agents/cli-runner.fault-sequences.e2e.test.ts",
  "src/agents/embedded-agent-runner.run-embedded-agent.auth-profile-rotation.e2e.test.ts",
  "src/agents/embedded-agent-runner.run-embedded-agent.fault-sequences.e2e.test.ts",
  "src/agents/embedded-agent-runner.transport-refresh.e2e.test.ts",
  "src/agents/model-fallback.reply-entry.e2e.test.ts",
  "src/agents/model-fallback.returned-provider-error.e2e.test.ts",
  "src/agents/model-fallback.timeout-cooldown.e2e.test.ts",
  "src/agents/subagents/announce/subagent-announce.format.e2e.test.ts",
  "src/agents/subagents/registry/subagent-registry.archive.e2e.test.ts",
  "src/agents/subagents/registry/subagent-registry.lifecycle-retry-grace.e2e.test.ts",
  "src/agents/subagents/registry/subagent-registry.requester-wake.e2e.test.ts",
  "src/auto-reply/reply/agent-runner.runreplyagent.e2e.test.ts",
  "src/cli/program.nodes-media.e2e.test.ts",
  "src/commands/onboard-channels.e2e.test.ts",
  "src/cron/cron-delivery-outcomes.e2e.test.ts",
  "src/cron/cron-execution-diagnostics.e2e.test.ts",
  "src/cron/cron-state-contracts.e2e.test.ts",
  "src/gateway/chat-followup-waits-for-helper.e2e.test.ts",
  "src/gateway/chat-goal-created-authority.e2e.test.ts",
  "src/gateway/chat-goal-created-yield.e2e.test.ts",
  "src/gateway/chat-send-requester-mcp-oauth.e2e.test.ts",
  "src/gateway/cron-forced-after-turn.e2e.test.ts",
  "src/gateway/cron-goal-continuation.e2e.test.ts",
  "src/gateway/cron-on-exit-concurrent-run.e2e.test.ts",
  "src/gateway/cron-operator-abort.e2e.test.ts",
  "src/gateway/cron-owner-read.e2e.test.ts",
  "src/gateway/cron-session-turn-stop.e2e.test.ts",
  "src/gateway/gateway-cron-notice-context.e2e.test.ts",
  "src/gateway/gateway-cron-pause-notice-context.e2e.test.ts",
  "src/gateway/gateway-plugin-forked-turn-session-tools.e2e.test.ts",
  "src/gateway/gateway-plugin-forked-turn.e2e.test.ts",
  "src/gateway/gateway-silent-model-recovery.e2e.test.ts",
  "src/gateway/gateway-wizard.e2e.test.ts",
  "src/gateway/gateway-workshop-learning.e2e.test.ts",
  "src/gateway/gateway.background-compaction.core.e2e.test.ts",
  "src/gateway/gateway.background-compaction.idle.e2e.test.ts",
  "src/gateway/gateway.background-compaction.memory.e2e.test.ts",
  "src/gateway/gateway.background-compaction.restarts.e2e.test.ts",
  "src/gateway/gateway.background-compaction.switch.e2e.test.ts",
  "src/gateway/gateway.exec-parameter-names.e2e.test.ts",
  "src/gateway/gateway.independent-session-reports.e2e.test.ts",
  "src/gateway/gateway.long-user-messages-compaction.e2e.test.ts",
  "src/gateway/gateway.sessions-send-provenance.e2e.test.ts",
  "src/gateway/operator-approvals-client.e2e.test.ts",
  "src/gateway/sessions-create-worker-tools.e2e.test.ts",
  "src/gateway/worker-environments/destination-authority.e2e.test.ts",
  "src/infra/package-update-self-replay.e2e.test.ts",
  "src/plugins/runtime/runtime-session-notice.e2e.test.ts",
  "src/plugins/update-authority.e2e.test.ts",
  "test/e2e/cloudflare-oidc-visitors.e2e.test.ts",
  "test/e2e/gateway-transcripts-discord-capture.e2e.test.ts",
  "test/e2e/qa-lab/runtime/gateway-direct-tool-invoke.e2e.test.ts",
  "test/e2e/qa-lab/runtime/gateway-heartbeat-session-routing.e2e.test.ts",
  "test/e2e/qa-lab/runtime/gateway-plugin-reload-owner.e2e.test.ts",
  "test/e2e/qa-lab/runtime/gateway-plugin-turn-handover.e2e.test.ts",
  "test/e2e/qa-lab/runtime/system-turn-automation-read-boundaries.e2e.test.ts",
  "test/pr126853-heartbeat-visible-lane-proof.e2e.test.ts",
];

export const bundledPluginDependentUnitTestFiles = [
  "src/plugin-sdk/facade-runtime.test.ts",
  "src/plugins/loader.test.ts",
];

export const unitTestAdditionalExcludePatterns = [
  ...markdownTestFiles,
  "src/gateway/**",
  "packages/gateway-client/**",
  "packages/gateway-protocol/**",
  "src/hooks/**",
  "src/infra/**",
  `${BUNDLED_PLUGIN_ROOT_DIR}/**`,
  "src/browser/**",
  "src/line/**",
  "src/agents/**",
  "src/auto-reply/**",
  "src/channels/**",
  "src/cli/**",
  "src/commands/**",
  "src/config/**",
  "src/cron/**",
  "src/daemon/**",
  "src/media/**",
  "src/plugin-sdk/**",
  "src/plugins/**",
  "src/process/**",
  "src/secrets/**",
  "src/shared/**",
  "src/media-understanding/**",
  "src/logging/**",
  "src/tui/**",
  "src/utils/**",
  "src/wizard/**",
  "src/plugins/contracts/**",
  "src/scripts/**",
  "test/**",
  ...databaseWorkerCoreTestFiles,
  ...cliProcessTestFiles,
  "src/infra/boundary-path.test.ts",
  "src/infra/git-root.test.ts",
  "src/infra/home-dir.test.ts",
  "src/infra/openclaw-exec-env.test.ts",
  "src/infra/openclaw-root.test.ts",
  "src/infra/package-json.test.ts",
  "src/infra/path-env.test.ts",
  "src/infra/stable-node-path.test.ts",
  ...bundledPluginDependentUnitTestFiles,
  "src/config/doc-baseline.integration.test.ts",
  "src/config/schema.base.generated.test.ts",
  "src/config/schema.help.quality.test.ts",
];

const normalizeRepoPath = (value) => value.split(path.sep).join("/");

export function filterUnitConfigTestFiles(files) {
  let candidates = files.map(normalizeRepoPath);
  let exclude = unitTestAdditionalExcludePatterns;
  if (
    candidates.length > 1 &&
    (process.platform === "linux" || process.platform === "darwin") &&
    candidates.every(isPlainRepoRelativePath)
  ) {
    const literalExcludes = new Set(exclude.filter(isPlainRepoRelativePath));
    candidates = candidates.filter((file) => !literalExcludes.has(file));
    exclude = exclude.filter((pattern) => !literalExcludes.has(pattern));
  }
  const selected = new Set(
    filterFilesByPatterns(candidates, unitTestIncludePatterns, exclude, path.matchesGlob).filter(
      (file) => !isSharedVitestExcludedPath(file),
    ),
  );
  return files.filter((file) => selected.has(normalizeRepoPath(file)));
}

export function isUnitConfigTestFile(file) {
  return filterUnitConfigTestFiles([file]).length > 0;
}

export function isBundledPluginDependentUnitTestFile(file) {
  return bundledPluginDependentUnitTestFiles.includes(normalizeRepoPath(file));
}

export function isBoundaryTestFile(file) {
  return boundaryTestFiles.includes(normalizeRepoPath(file));
}
