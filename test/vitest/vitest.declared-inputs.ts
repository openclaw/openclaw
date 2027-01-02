import path from "node:path";
import type { Plugin } from "vitest/config";

const agentV24Tests = [
  "src/commands/doctor-agent-deletion-journal-restore.test.ts",
  "src/commands/doctor-historical-imports.process.test.ts",
  "src/commands/doctor-migration-preservation.test.ts",
  "src/commands/doctor-schema-migrations.test.ts",
  "src/commands/doctor-systemd-activation.test.ts",
  "src/commands/doctor-update-schema-guard.test.ts",
  "src/flows/doctor-health.update-schema.test.ts",
  "src/infra/database-engine/port-command.test.ts",
  "src/infra/state-migrations.media-persistence.historical.test.ts",
  "src/state/openclaw-agent-canonical-validation-schema.test.ts",
  "src/state/openclaw-agent-json-predicate-schema.test.ts",
  "src/state/openclaw-agent-session-snapshots-migration.test.ts",
];

const stateCorpusTests = ["test/state-upgrade.e2e.test.ts"];

const historicalFixtureInputs = [
  [
    "test/fixtures/sqlite/telegram-home-bindings-pre-218155.sqlite.gz.base64",
    ["src/sessions/confirmed-visible-message.integration.test.ts"],
  ],
  [
    "test/fixtures/sqlite/telegram-home-bindings-v2026.12.7.sqlite.gz.base64",
    ["src/sessions/confirmed-visible-message.integration.test.ts"],
  ],
  [
    "test/fixtures/sqlite/openclaw-agent-schema-v21.sql",
    [
      ...agentV24Tests,
      "src/commands/doctor-config-preflight.container-upgrade.test.ts",
      "src/flows/doctor-health.dangling-workshop-index.test.ts",
      "src/state/openclaw-agent-db.storage-migration.test.ts",
      "src/state/openclaw-agent-participants-migration.test.ts",
    ],
  ],
  [
    "test/fixtures/sqlite/openclaw-agent-schema-v26.sql",
    [
      ...agentV24Tests,
      "src/cli/gateway-cli/run.option-collisions.test.ts",
      "src/commands/doctor-session-sqlite.targets.test.ts",
      "src/infra/database-engine/agent-port-descriptor.test.ts",
      "src/infra/database-engine/memory-path-migration.conformance.test.ts",
      "src/infra/state-migrations.cold-navigation.test.ts",
      "src/infra/state-migrations.media-persistence.bounded.test.ts",
      "src/infra/update-candidate-rehearsal.resources.test.ts",
      "src/snapshot/local-repository.test.ts",
      "src/state/openclaw-agent-active-event-facts-migration.test.ts",
      "src/state/openclaw-agent-cache-projection.test.ts",
      "src/state/openclaw-agent-cold-archive-chunks-migration.test.ts",
      "src/state/openclaw-agent-cold-navigation-migration.test.ts",
      "src/state/openclaw-agent-creation-operations-migration.test.ts",
      "src/state/openclaw-agent-index-retirement-migration.test.ts",
      "src/state/openclaw-agent-member-access-migration.test.ts",
      "src/state/openclaw-agent-memory-revision-migration.test.ts",
      "src/state/openclaw-agent-tool-usage-migration.test.ts",
      "src/state/openclaw-agent-trajectory-storage-migration.test.ts",
      "src/state/openclaw-agent-vector-decoder-migration.test.ts",
      "src/state/openclaw-agent-write-layout-migration.test.ts",
      "test/doctor-guest-session-upgrade.e2e.test.ts",
      "test/scripts/upgrade-survivor-migration-chain.test.ts",
    ],
  ],
  [
    "test/fixtures/sqlite/openclaw-state-schema-v35.sql",
    [
      "src/commands/doctor-historical-imports.process.test.ts",
      "src/commands/startup-client-credentials.test.ts",
      "src/state/openclaw-state-db-head-layout-migration.test.ts",
      "src/state/openclaw-state-db-historical-imports.test.ts",
      "src/state/openclaw-state-db-image-snapshot-migration.test.ts",
      "src/state/openclaw-state-db-write-index-migration.test.ts",
    ],
  ],
  ["test/fixtures/state-corpus-populated/2026.7.1/manifest.json", stateCorpusTests],
  ["test/fixtures/state-corpus-populated/2026.8.35/manifest.json", stateCorpusTests],
  ["test/fixtures/state-corpus-populated/2026.9.37/manifest.json", stateCorpusTests],
  ["test/fixtures/state-corpus-populated/2026.10.10/manifest.json", stateCorpusTests],
] as const;

export const vitestDeclaredInputs = [
  ["test/scripts/whisper-transcribe.test.ts", "skills/openai-whisper-api/scripts/transcribe.sh"],
  ["test/scripts/tmux-find-sessions.test.ts", "skills/tmux/scripts/find-sessions.sh"],
  ["test/scripts/tmux-helpers.test.ts", "skills/tmux/scripts/find-sessions.sh"],
  ["test/scripts/tmux-helpers.test.ts", "skills/tmux/scripts/wait-for-text.sh"],
  ["src/hooks/install.test.ts", "test/fixtures/hooks-install/tar-evil-id.tar"],
  ["src/config/defaults.ollama-output-cap.test.ts", "extensions/ollama/openclaw.plugin.json"],
  ["src/agents/cli-output-jsonl.test.ts", "test/fixtures/cli/claude-2.1-thinking-progress.jsonl"],
  ["src/agents/cli-output-jsonl.test.ts", "test/fixtures/cli/claude-2.1-subagent-forwarding.jsonl"],
  [
    "src/agents/cli-output-reasoning.test.ts",
    "test/fixtures/cli/claude-2.1-thinking-progress.jsonl",
  ],
  ...[
    ".github/actions/prepare-posix-git-owner/action.yml",
    ".github/actions/prepare-posix-git-owner/owner.mts",
    ".github/actions/prepare-posix-git-owner/stage.sh",
    "test/scripts/fixtures/posix-git-owner.sh",
  ].map((input) => ["test/scripts/bounded-git-bootstrap.test.ts", input] as const),
  ["test/scripts/check-deadcode-exports.test.ts", "src/agents/agent-bundle-mcp-runtime-modules.ts"],
  ["test/scripts/check-deadcode-exports.test.ts", "src/agents/agent-bundle-mcp-runtime.ts"],
  ...[
    ".github/actions/install-security-scanners.sh",
    ".github/workflows/windows-testbox-probe.yml",
    ".pre-commit-config.yaml",
    "scripts/check-workflows.mts",
    "scripts/lib/format-command-batches.mts",
  ].map((input) => ["test/scripts/check-workflows.test.ts", input] as const),
  ["test/scripts/ci-git-owner-auth.test.ts", "test/scripts/fixtures/ci-checkout-auth.py"],
  ["test/scripts/ci-git-prerequisites.test.ts", "test/scripts/fixtures/ci-checkout-auth.py"],
  [
    "test/scripts/openshell-workflow.lifecycle.test.ts",
    "test/scripts/fixtures/openshell-workflow-lifecycle.ts",
  ],
  ["test/scripts/ci-platform-checkout.test.ts", "scripts/ios-access-restart-proof.mjs"],
  ["test/scripts/ci-platform-checkout.test.ts", "scripts/lib/direct-run.mjs"],
  [
    "test/scripts/ci-published-driver-update-plan.test.ts",
    "scripts/e2e/published-driver-update-docker.sh",
  ],
  ["test/scripts/ci-ratchet-base.test.ts", "scripts/ci-collect-checks.sh"],
  ["test/scripts/ci-ratchet-base.test.ts", "scripts/lib/shrink-ratchet.mts"],
  ...[
    ".github/actions/install-security-scanners.sh",
    ".pre-commit-config.yaml",
    "scripts/detect-private-keys.mts",
  ].map((input) => ["test/scripts/ci-security-fast-workflow.test.ts", input] as const),
  ["test/scripts/ci-workflow-guards.test.ts", ".pre-commit-config.yaml"],
  ["test/scripts/docker-e2e-observability.test.ts", "scripts/e2e/codex-npm-plugin-live-docker.sh"],
  ["test/scripts/docker-stats-resource-ceiling.test.ts", "scripts/e2e/kitchen-sink-rpc-docker.sh"],
  [
    "test/scripts/full-release-validation-nightly.test.ts",
    "test/scripts/fixtures/ci-checkout-auth.py",
  ],
  ["test/scripts/ios-lifecycle-workflow.test.ts", "scripts/ios-access-restart-proof.mjs"],
  ["test/scripts/ios-lifecycle-workflow.test.ts", "test/scripts/fixtures/ios-access-restart.mjs"],
  ["test/scripts/mac-elevation-host.test.ts", "scripts/codesign-mac-app.sh"],
  ["test/scripts/model-usage.test.ts", "skills/model-usage/scripts/model_usage.mjs"],
  ["test/scripts/model-usage.test.ts", "skills/model-usage/SKILL.md"],
  ["test/scripts/model-usage.test.ts", "scripts/prepare-skill-helpers.mjs"],
  [
    "test/scripts/openai-chat-tools-readiness.test.ts",
    "scripts/e2e/lib/openai-chat-tools/scenario.sh",
  ],
  ["test/scripts/package-mac-app.test.ts", "scripts/apple-release-source-check.sh"],
  ["test/scripts/plugin-clawhub-new-workflow.test.ts", ".github/actions/git-owner/owner.py"],
  ["test/scripts/plugin-clawhub-new-workflow.test.ts", "scripts/lib/materialize-pinned-cli.sh"],
  [
    "test/scripts/plugin-clawhub-new-workflow.test.ts",
    "scripts/plugin-release-branch-admission.py",
  ],
  ["test/scripts/pr-crabbox-gate-publisher.test.ts", "scripts/crabbox-untrusted-bootstrap.sh"],
  ["test/scripts/release-approval-workflows.test.ts", "scripts/openclaw-npm-publish.sh"],
  [
    "test/scripts/release-approval-workflows.test.ts",
    "scripts/validate-release-publish-approval.mjs",
  ],
  ["test/scripts/release-candidate-dispatch.test.ts", "scripts/release-candidate-checklist.mts"],
  ...[
    "scripts/perf/publication-ref-completeness-fixture.mjs",
    "scripts/perf/fixture-git.mts",
    "scripts/perf/fixture-path.mts",
  ].map((input) => ["test/scripts/publication-ref-completeness-fixture.test.ts", input] as const),
  ...["scripts/perf/sandbox-projection-fetch-fixture.mjs", "scripts/perf/fixture-git.mts"].map(
    (input) => ["test/scripts/sandbox-projection-fetch-fixture.test.ts", input] as const,
  ),
  ...[
    "scripts/perf/checkout-diff-index-measure.mjs",
    "scripts/perf/fixture-path.mts",
    "scripts/perf/fixture-random.mts",
  ].map((input) => ["test/scripts/checkout-diff-index-measure.test.ts", input] as const),
  ["test/scripts/transcript-facts-fixture.test.ts", "scripts/perf/fixture-random.mts"],
  ...[
    "scripts/perf/projection-write-cost/campaign.mjs",
    "scripts/perf/projection-write-cost/wait-for-deletions.c",
    "scripts/perf/sandbox-measure-samples.mts",
  ].map((input) => ["test/scripts/projection-write-cost.test.ts", input] as const),
  ...[
    "scripts/perf/sandbox-container-burst-measure.mjs",
    "scripts/perf/sandbox-podman-measure.mjs",
    "test/scripts/sandbox-container-burst-pty.mjs",
  ].map((input) => ["test/scripts/sandbox-container-burst-measure.test.ts", input] as const),
  ...[
    "scripts/perf/sandbox-template-git-refresh-measure.mjs",
    "scripts/perf/sandbox-template-git-checkout.c",
    "scripts/perf/fixture-path.mts",
    "scripts/perf/sandbox-podman-measure.mjs",
    "src/process/supervisor/linux-child-subreaper.ts",
  ].map((input) => ["test/scripts/sandbox-template-git-refresh-measure.test.ts", input] as const),
  ...[
    "scripts/perf/local-workspace-checkpoint-settlement.mjs",
    "scripts/perf/local-workspace-checkpoint-subreaper.mjs",
    "scripts/perf/local-workspace-snapshot-writeback.mjs",
    "scripts/perf/local-workspace-syncfs.mjs",
    "scripts/perf/local-workspace-syncfs.c",
    "src/process/supervisor/linux-child-subreaper.ts",
    "scripts/perf/sandbox-podman-measure.mjs",
  ].map((input) => ["test/scripts/local-workspace-btrfs-probes.test.ts", input] as const),
  ...[
    "scripts/perf/sandbox-pnpm-home-measure.mjs",
    "scripts/perf/fixture-path.mts",
    "scripts/perf/sandbox-measure-samples.mts",
  ].map((input) => ["test/scripts/sandbox-pnpm-home-measure.test.ts", input] as const),
  ...[
    "scripts/perf/sandbox-tmpfs-retention-measure.mjs",
    "scripts/perf/fixture-path.mts",
    "scripts/perf/sandbox-podman-measure.mjs",
  ].map((input) => ["test/scripts/sandbox-tmpfs-retention-measure.test.ts", input] as const),
  ...[
    "scripts/perf/schema-crossing-series.mjs",
    "scripts/perf/schema-crossing-child-observer.cjs",
    "scripts/perf/fixture-path.mts",
    "scripts/lib/managed-child-process.mts",
  ].map((input) => ["test/scripts/schema-crossing-series.test.ts", input] as const),
  [
    "test/scripts/upgrade-survivor-candidate-identity.test.ts",
    "scripts/e2e/lib/upgrade-survivor/run.sh",
  ],
  [
    "test/scripts/upgrade-survivor-cron-owner.test.ts",
    "scripts/e2e/lib/upgrade-survivor/cron-owner-doctor.mjs",
  ],
  ["test/scripts/upgrade-survivor-cron-owner.test.ts", "scripts/e2e/lib/upgrade-survivor/run.sh"],
  [
    "test/scripts/upgrade-survivor-doctor-budget.test.ts",
    "scripts/e2e/lib/upgrade-survivor/run.sh",
  ],
  [
    "test/scripts/upgrade-survivor-doctor-overlap.test.ts",
    "scripts/e2e/lib/upgrade-survivor/formerly-bundled-plugin-doctor.mjs",
  ],
  [
    "test/scripts/upgrade-survivor-doctor-overlap.test.ts",
    "scripts/e2e/lib/upgrade-survivor/run.sh",
  ],
  [
    "test/scripts/upgrade-survivor-extended-stable-selector.test.ts",
    "scripts/e2e/lib/upgrade-survivor/run.sh",
  ],
  [
    "test/scripts/upgrade-survivor-frozen-recipe.test.ts",
    "scripts/e2e/lib/upgrade-survivor/assertions.mjs",
  ],
  [
    "test/scripts/upgrade-survivor-frozen-recipe.test.ts",
    "scripts/e2e/lib/upgrade-survivor/config-recipe/tools-tool-search.json",
  ],
  ["test/scripts/upgrade-survivor-frozen-recipe.test.ts", "scripts/e2e/upgrade-survivor-docker.sh"],
  [
    "test/scripts/upgrade-survivor-git-baseline.test.ts",
    "scripts/e2e/lib/upgrade-survivor/git-release.sh",
  ],
  ["test/scripts/upgrade-survivor-git-baseline.test.ts", "scripts/e2e/upgrade-survivor-docker.sh"],
  [
    "test/scripts/upgrade-survivor-membership-compat.test.ts",
    "scripts/e2e/lib/upgrade-survivor/run.sh",
  ],
  [
    "test/scripts/upgrade-survivor-membership-compat.test.ts",
    "scripts/e2e/upgrade-survivor-docker.sh",
  ],
  [
    "test/scripts/upgrade-survivor-project-worktree-startup.test.ts",
    "scripts/e2e/lib/upgrade-survivor/run.sh",
  ],
  [
    "test/scripts/upgrade-survivor-recovery-phase.test.ts",
    "scripts/e2e/lib/upgrade-survivor/run.sh",
  ],
  [
    "test/scripts/upgrade-survivor-restart-fixture.test.ts",
    "scripts/e2e/lib/plugins/npm-registry-server.mjs",
  ],
  [
    "test/scripts/upgrade-survivor-restart-fixture.test.ts",
    "scripts/e2e/lib/update-first-hop-package-fixtures.mjs",
  ],
  [
    "test/scripts/upgrade-survivor-restart-fixture.test.ts",
    "scripts/e2e/lib/upgrade-survivor/plugin-registry-redirect.mjs",
  ],
  [
    "test/scripts/upgrade-survivor-restart-fixture.test.ts",
    "scripts/e2e/lib/upgrade-survivor/run.sh",
  ],
  [
    "test/scripts/upgrade-survivor-schema-expectation.test.ts",
    "scripts/e2e/lib/upgrade-survivor/assertions.mjs",
  ],
  [
    "test/scripts/upgrade-survivor-schema-expectation.test.ts",
    "scripts/e2e/lib/upgrade-survivor/run.sh",
  ],
  ["test/scripts/upgrade-survivor-start-budget.test.ts", "scripts/e2e/lib/upgrade-survivor/run.sh"],
  ["test/scripts/upgrade-survivor-update-noop.test.ts", "scripts/e2e/lib/upgrade-survivor/run.sh"],
  [
    "test/scripts/upgrade-survivor-update-result.test.ts",
    "scripts/e2e/lib/upgrade-survivor/run.sh",
  ],
  [
    "test/scripts/upgrade-survivor-update-result.test.ts",
    "scripts/e2e/lib/upgrade-survivor/first-hop-activation.mjs",
  ],
  ...historicalFixtureInputs.flatMap(([input, tests]) =>
    tests.map((test) => [test, input] as const),
  ),
  ...[
    "extensions/llama-cpp/doctor-contract-api.ts",
    "extensions/llama-cpp/openclaw.plugin.json",
    "extensions/llama-cpp/src/embedding-config.ts",
    "extensions/llama-cpp/src/embedding-provider.ts",
    "extensions/llama-cpp/src/embedding-provider.runtime.ts",
    "extensions/llama-cpp/src/managed-server.ts",
    "extensions/memory-core/src/memory/manager-provider-lifecycle.ts",
    "extensions/openai/embedding-provider.ts",
    "extensions/openai/memory-embedding-adapter.ts",
    "extensions/openai/openclaw.plugin.json",
    "test/fixtures/llama-cpp-upgrade/index-v2026.12.2.sqlite.gz",
    "test/fixtures/llama-cpp-upgrade/offline.mjs",
    "test/fixtures/llama-cpp-upgrade/server.mjs",
  ].map((input) => ["src/entry.memory-json.test.ts", input] as const),
] as const;

export function createVitestDeclaredInputsPlugin(root: string): Plugin {
  const inputs = new Map<string, string[]>();
  for (const [test, input] of vitestDeclaredInputs) {
    const file = path.resolve(root, test);
    const paths = inputs.get(file) ?? [];
    paths.push(path.resolve(root, input));
    inputs.set(file, paths);
  }
  return {
    name: "openclaw:declared-test-inputs",
    enforce: "pre",
    transform(_source, id) {
      for (const input of inputs.get(path.resolve(id.split("?")[0]!)) ?? []) {
        this.addWatchFile(input);
      }
      return null;
    },
  };
}
