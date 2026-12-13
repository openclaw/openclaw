/**
 * Knip configuration for OpenClaw root and bundled plugin dependency hygiene.
 */
import fs from "node:fs";
import path from "node:path";
import { collectPluginSourceEntries } from "../scripts/lib/bundled-plugin-build-entries.mjs";
import { createManagedHandoffBuildConfigs } from "../scripts/lib/managed-handoff-build-config.mts";
import { createNativeTypeScriptParser } from "../scripts/lib/native-typescript.mts";
import { runtimeProcessBuildEntries } from "../scripts/lib/runtime-process-build-entries.mts";
import {
  isInlineUpdateCompatibilityExport,
  readUpdateCompatibilityInventory,
  resolveUpdateCompatibilityOrigin,
} from "../scripts/lib/update-compat-chunks.mts";
import { ModuleGraph } from "../scripts/lib/update-compat-module-graph.mts";
import { buildPackageDistEntriesFromExports } from "../scripts/lib/workspace-package-entries.mts";
import {
  runtimeProcessDeployManifest,
  runtimeProcessScriptEntrypoints,
  runtimeProcessToolingEntrypoints,
} from "../src/infra/runtime-process-manifest.ts";
import { controlUiSource } from "../src/plugins/package-manifest.js";
import aiBuildConfig from "../tsdown.ai.config.ts";
import {
  collectRuntimeProcessManifestEntries,
  compileDynamicConsumerEdges,
} from "./knip-dynamic-consumers.mjs";
import { compileViteConfigConsumers } from "./knip-vite-consumers.mjs";

const BUNDLED_PLUGIN_ROOT_DIR = "extensions";

function bundledPluginFile(pluginId: string, relativePath: string, suffix = ""): string {
  return `${BUNDLED_PLUGIN_ROOT_DIR}/${pluginId}/${relativePath}${suffix}`;
}

// Package scripts, workflows, Docker scenarios, and documented maintainer commands invoke these
// files by path. They are executable roots rather than importable library modules.
const repositoryScriptEntries = [
  "scripts/bench-control-ui-http-auth.mts!",
  "scripts/e2e/heartbeat-installer-upgrade.mjs!",
  "scripts/perf/ci-adaptive-scoring-measure.mjs!",
  "scripts/perf/cron-run-history-sort-measure.mjs!",
  "scripts/perf/ui-e2e-worker-affinity-measure.mts",
  "scripts/perf/worker-launch-build.ts!",
  "scripts/perf/worker-boot-measure.mts!",
  "scripts/perf/worker-bundle-delta-measure.mjs!",
  "scripts/perf/isolated-completion-registry-measure.ts!",
  "scripts/perf/audit-retention-fixture.mjs!",
  "scripts/perf/file-log-main-thread-measure.mjs!",
  "scripts/perf/session-history-page-reads-measure.ts!",
  "scripts/perf/session-archive-retention-measure.ts!",
  "scripts/diagnostics/windows-link-service.mjs!",
  "scripts/boat-release-runner.mjs!",
  // The Crabbox staging wrapper spawns this independent writer owner by path.
  "scripts/crabbox-staging-writer-owner.mts!",
  "scripts/build-iroh.mjs!",
  "scripts/generate-model-profile-base.mjs!",
  // The macOS packager verifies the staged app before signing.
  "scripts/lib/mac-runtime-portability.mjs!",
  "scripts/lib/tsdown-memory-admission.mts!",
  "scripts/perf/agent-deletion-cancellation-measure.ts",
  "scripts/perf/gateway-catalog-context-retention.mjs!",
  "scripts/perf/template-retirement-measure.mts",
  "scripts/windows-release-promotion.mjs!",
  "scripts/windows-gateway-release.mjs!",
  // Offline composition is documented; Docker executes the staged finalizer by path.
  "scripts/compose-installed-runtime.mts!",
  "scripts/finalize-installed-runtime.mjs!",
  // Performance drivers and their preloads are invoked directly from documented commands.
  "scripts/perf/**/*.{js,mjs,cjs,ts,mts,cts}!",
  "scripts/perf/decision-tool-catalog-measure.ts!",
  "scripts/perf/persisted-turn-admission-measure.ts!",
  "scripts/perf/exec-safe-bin-io-measure.mjs!",
  "scripts/perf/usage-cost-source-measure.mjs!",
  "scripts/perf/clickclack-account-snapshot.ts!",
  "scripts/perf/clickclack-credential-read.ts!",
  "scripts/perf/github-managed-profile-read.ts!",
  "scripts/perf/github-managed-profile-write.ts!",
  "scripts/perf/worktree-fast-forward-measure.ts!",
  // Spawned directly by native-allocation-profile.test.ts.
  "test/scripts/fixtures/native-profile-census.mjs!",
  // Spawned directly by mantis-telegram-failure.test.ts.
  "test/scripts/fixtures/mantis-telegram-failure.mts",
  // Spawned directly by beam-handoff.joined.e2e.test.ts.
  "test/fixtures/beam-live-handoff-client/beam.mjs",
  // Run directly by the model profile parity fixture guide.
  "test/fixtures/model-profile-parity/inventory.mjs!",
  // Spawned directly by fs-safe-drvfs-calls.test.ts under Node and Bun.
  "test/fixtures/fs-safe-drvfs-calls.mjs!",
  // Forked by update-command-doctor-child.test.ts to model the successor's state swap.
  "src/cli/update-cli/update-command-state-handoff.process.test-support.ts!",
  // Forked by server-startup-legacy-completion.test.ts to model a schema-40 verifier.
  "src/gateway/legacy-schema40-driver.test-support.ts!",
  // Their source headers document standalone benchmark and measurement commands.
  "scripts/bench-ci-lint-plan.mts!",
  "scripts/bench-ci-planner.mts!",
  "scripts/bench-android-release-history.mts!",
  "scripts/bench-ios-release-note-overlap.mjs!",
  "scripts/bench-mobile-release-dependencies.mjs!",
  "scripts/bench-duplicate-paragraphs.mts!",
  "scripts/bench-plugin-catalog.ts!",
  "scripts/bench-template-detail.mts!",
  "scripts/bench-session-source-notifications.mjs!",
  "scripts/bench-pr-dependency-cache.mjs!",
  // scripts/pr injects this cache-lifetime preload through NODE_OPTIONS.
  "scripts/pr-lib/dependency-lifetime-inherit.cjs!",
  // The Windows benchmark launches this observer with Node --import by exact path.
  "scripts/lib/session-source-observer-preload.mjs!",
  "scripts/lib/usage-rollup-write-observer.cjs!",
  "scripts/lib/agent-planner-statistics-observer.cjs!",
  "scripts/perf/agent-exec-cgroup-proof.ts!",
  "scripts/perf/agent-startup-inspection.ts!",
  "scripts/perf/anthropic-request-construction.ts!",
  "scripts/perf/auth-file-watch-events-measure.ts!",
  "scripts/perf/gateway-crash-record-measure.mts!",
  "scripts/perf/native-pr-bootstrap-measure.mjs!",
  "scripts/perf/native-image-replay-measure.ts!",
  "scripts/perf/backup-verify-fixture.mjs!",
  "scripts/perf/backup-verify-measure.mjs!",
  "scripts/perf/board-read-admission-measure.ts!",
  "scripts/perf/browser-protocol-retention.ts!",
  "scripts/perf/browser-protocol-comparison.ts!",
  "scripts/perf/browser-protocol-retention-preload.ts!",
  "scripts/perf/fswatcher-retention-preload.mjs!",
  "scripts/perf/podman-exec-measure.ts!",
  "scripts/perf/responses-policy-fingerprint-measure.ts!",
  "scripts/perf/cron-own-receipts-measure.mjs!",
  "scripts/perf/spawn-broker-shutdown-measure.ts!",
  "scripts/perf/state-private-store-modes-measure.mjs!",
  "scripts/perf/workspace-inventory-spawn-measure.ts!",
  "scripts/perf/sandbox-projection-fetch-measure.ts!",
  // ws-compression-measure.ts forks the receiving peers by exact path.
  "scripts/perf/ws-compression-peers.ts!",
  // catalog-compare-released.mts copies and spawns this sandboxed reader by path.
  "scripts/lib/catalog-compare-released-worker.mts!",
  // The prepublish registry executes this shared build-and-pack lifetime by path.
  "scripts/lib/plugin-npm-build-and-pack.mts!",
  "scripts/lib/plugin-npm-build-and-pack-batch.mts!",
  // Package scripts execute the PostgreSQL schema generator, which consumes state declarations.
  "scripts/generate-postgres-schema.mts!",
  // Package scripts execute these maintained generators, whose inputs are production contracts.
  "scripts/generate-runtime-script-assets.mjs!",
  "scripts/generate-static-validators.mts!",
  // The resident launcher embeds this resolver through generate-runtime-script-assets.mjs.
  "src/update/launcher-config.ts!",
  // ToolOperationCatalog.swift consumes this CLI's generated wording catalog.
  "scripts/tool-operations.ts!",
  // src/daemon/systemd-directives.ts documents this node regeneration command.
  "scripts/generate-systemd-directives.mjs!",
  // ui:validators:gen/check compile canonical payload schemas into browser runtime guards.
  "scripts/generate-control-ui-validators.mts!",
  // providers:names:gen/check project manifest provider names for server and clients.
  "scripts/generate-provider-display-names.mts!",
  // Immutable activation and release deployment launch this packaged entry by path.
  "gateway-prewarm.mjs!",
  "apps/linux/scripts/test-runtime-boundary.mjs!",
  "apps/linux/scripts/stage-runtime.mjs!",
  "apps/linux/scripts/test-stage-runtime.mjs!",
  "apps/linux/scripts/test-stage-package.mjs!",
  // The Python onboarding driver installs this synthetic CLI by path.
  "apps/linux/tests/fixtures/onboarding-cli.mjs!",
  // The Linux onboarding proof builds its card fixture through Vite's --config option.
  "apps/linux/tests/fixtures/vite.onboarding.config.ts!",
  // apps/linux/README.md invokes this live Windows native-browser proof driver by path.
  "apps/linux/scripts/test-inline-browser.mjs!",
  // Linux App CI executes the injected native-auth bridge tests through Node.
  "apps/linux/scripts/test-native-control-auth.mjs!",
  // The proof-video skill invokes these image and video CLIs by path.
  "scripts/annotate-proof-image.mts!",
  "scripts/render-proof-video.mts!",
  "scripts/ci-shard-timings-refresh.mts!",
  "scripts/ci-test-observations.mjs!",
  "scripts/ci-adaptive-select.mjs!",
  "scripts/ci-adaptive-evaluate.mjs!",
  "scripts/ci-adaptive-jev.mjs!",
  "scripts/ci-adaptive-priors.mjs!",
  "scripts/ci-adaptive-costs.mjs!",
  // The scheduled-run execution context design invokes this development replay by path.
  "scripts/dev/cron-context-replay.mts!",
  // Standalone cron flake workload; invoke it by path for fresh-process samples.
  "scripts/perf/repeat-cron-test.mjs!",
  // Its header documents the paired operator-role currency-check benchmark.
  "scripts/perf/operator-role-source-policy-measure.mjs!",
  // CI preflight executes the manifest from its trusted harness checkout.
  "scripts/ci-build-manifest.mjs!",
  // Full release validation invokes child-evidence reuse through a shell variable.
  "scripts/find-reusable-release-child.mjs!",
  // The release candidate checklist spawns its Parallels preflight by exact path.
  "scripts/e2e/parallels/candidate-preflight.ts!",
  // CI security-fast runs this from its trusted harness checkout.
  "scripts/ci-production-audit.mjs!",
  // tsdown builds this private macOS app worker protocol entry by path.
  "src/node-host/mac-worker-entry.ts!",
  // CI imports this selector from its trusted harness inside an inline Node script.
  ".github/actions/git-owner/test-prerequisites.mjs!",
  // The frozen Node compatibility action invokes this exact-candidate repair by path.
  ".github/actions/frozen-node-test-compat/apply.mjs!",
  // The compiler below exposes this workflow's inline and generated-config imports.
  ".github/workflows/plugin-prerelease.yml!",
  // Labeler steps import their shared helper through workspace file URLs.
  ".github/workflows/labeler.yml!",
  // Stable closeout imports its recovery verifier from the trusted tooling checkout.
  ".github/workflows/openclaw-stable-main-closeout.yml!",
  // Prepared publication imports its verifier from the frozen release harness.
  ".github/workflows/openclaw-release-publish.yml!",
  // Release validation imports shared policy from its trusted workflow checkout.
  ".github/workflows/full-release-validation.yml!",
  // setup-node-env invokes this helper from composite-action YAML.
  ".github/actions/setup-node-env/dependency-fingerprint.mjs!",
  ".github/actions/setup-node-env/seed-bun-from-image.mjs!",
  ".github/actions/setup-node-env/transform-fingerprint.mjs!",
  // setup-pnpm-store-cache invokes these helpers from composite-action YAML.
  ".github/actions/setup-pnpm-store-cache/check-pnpm-version.mjs!",
  ".github/actions/setup-pnpm-store-cache/seed-pnpm-from-image.mjs!",
  "apps/android/scripts/build-release-artifacts.ts!",
  // scripts/README.md invokes this warm-interaction benchmark CLI by path.
  "scripts/bench-control-ui-interactions.ts!",
  // Its companion guide invokes the isolated RPC payload census by path.
  "scripts/bench-control-ui-rpc-payloads.ts!",
  // scripts/README.md invokes the real-Gateway Usage benchmark; it spawns this exact child path.
  "scripts/bench-usage-gateway.ts!",
  "scripts/lib/usage-bench-child.ts!",
  "scripts/lib/usage-bench-observer.mjs!",
  // scripts/README.md invokes the trusted Usage route/open benchmark by path.
  "scripts/bench-usage-open.ts!",
  // scripts/README.md invokes the Chromium/WebKit companion with shared scenarios.
  "scripts/bench-control-ui-engines.ts!",
  // The event-load guide invokes the isolated Gateway wire fixture directly.
  "scripts/bench-control-ui-event-load-wire.ts!",
  // Its companion guide invokes the same-document aged-tab census by path.
  "scripts/bench-control-ui-aged-tab.ts!",
  "scripts/bench-control-ui-aged-tab-compare.ts!",
  "scripts/bench-control-ui-tab-return.ts!",
  "scripts/bench-control-ui-tab-return-native.ts!",
  // The opt-in projection benchmark builds its browser fixture through this CLI.
  "scripts/build-control-ui-projection-fixture.mts!",
  // The reactive graph guide invokes this isolated diagnostic build by path.
  "scripts/build-control-ui-reactive-graph.mts!",
  // scripts/README.md invokes these exact memory-search benchmarks by path.
  "scripts/bench-memory-search.mjs!",
  "scripts/bench-memory-search-sqlite.mjs!",
  // The source header documents how to invoke the isolated plugin-registration benchmark.
  "scripts/bench-plugin-registration.mts!",
  // The cold-load benchmark guide invokes this opt-in CLI by path.
  "scripts/bench-control-ui-cold-load.ts!",
  "scripts/analyze-control-ui-coverage.mts!",
  // scripts/README.md invokes the adjacent-build cache inventory comparison.
  "scripts/compare-control-ui-update-cache.ts!",
  // The history-depth benchmark guide invokes this opt-in CLI by path.
  "scripts/bench-control-ui-history-depth.ts!",
  // The hosted Doctor benchmark guide invokes this opt-in CLI by path.
  "scripts/perf/hosted-doctor-measure.mts!",
  // scripts/control-ui-retention/README.md invokes this opt-in production census.
  "scripts/control-ui-retention/retention-suite.ts!",
  // scripts/README.md invokes this development-loop benchmark CLI by path.
  "scripts/bench-control-ui-dev-loop.mts!",
  // The Control UI development guide invokes this watcher/dispatch diagnostic.
  "scripts/bench-control-ui-hmr.mts!",
  // The source header documents this document-handler benchmark CLI by path.
  "scripts/bench-control-ui-document.ts!",
  // The channel-turn benchmark guide invokes this opt-in CLI by path.
  "scripts/bench-channel-turn.mts!",
  "scripts/bench-provider-body-stream.mts!",
  // Opt-in append benchmark CLI documented in its source header.
  "scripts/perf/transcript-append-normalization-measure.ts!",
  "scripts/perf/transcript-plan-stats.ts!",
  "scripts/perf/session-actor-retention-seed.ts!",
  "scripts/perf/session-cold-selection.ts!",
  "scripts/perf/session-delete-diagnostics-measure.ts!",
  "scripts/perf/slow-wait-holder-measure.ts!",
  "scripts/perf/session-entry-projection-measure.ts!",
  "scripts/perf/session-lifecycle-delete-sql-measure.ts!",
  // The source header documents this opt-in transcript assertion benchmark.
  "scripts/perf/session-source-assertion-measure.ts!",
  // docs/reference/test/performance.md invokes the Decision transport comparison driver.
  "scripts/bench-decision-transport.mts!",
  // docs/reference/test/performance.md invokes the frozen-revision benchmark builder.
  "scripts/build-decision-transport-bench.mts!",
  // scripts/perf/README.md invokes this shared-writer benchmark by path.
  "scripts/bench-channel-ingress-writer.ts!",
  // The performance guide and transcript driver invoke these tools and preloads by path.
  "scripts/lib/gateway-bench-transport-preload.ts!",
  // Its source header documents this opt-in Node worker allocation preload.
  "scripts/lib/gateway-bench-heap-profile.mjs!",
  // The performance guide and retained package-integrity rerun invoke these benchmarks by path.
  "scripts/bench-package-integrity.ts!",
  "scripts/perf/cron-delivery-gateway-entry.ts!",
  // Maintained guides and source headers invoke these proof commands by exact path.
  "scripts/bench-control-ui-media.ts!",
  "scripts/bench-control-ui-css.ts!",
  "scripts/bench-control-ui-reconnect.ts!",
  "scripts/bench-control-ui-rich-boot.ts!",
  "scripts/bench-control-ui-wire.ts!",
  "scripts/bench-dynamic-validators.mts!",
  "scripts/bench-standalone-wasm.mjs!",
  "scripts/generate-social-preview.mts!",
  "scripts/perf/plugin-invocation-scope-measure.ts!",
  "scripts/perf/prepared-plugin-lease-measure.mjs!",
  "scripts/perf/plugin-state-polling.mts!",
  "scripts/perf/prepared-repository-startup.mts!",
  "scripts/perf/prepared-repository-node.mts!",
  "scripts/bench-codex-validators.mts!",
  "scripts/bench-control-ui-navigation.ts!",
  // Per-method delay census and cross-engine readiness comparison.
  "scripts/bench-control-ui-rpc-hostage.ts!",
  "scripts/bench-gateway-validators.mts!",
  "scripts/bench-ingress-polling.mts!",
  "scripts/bench-lobster-validators.mts!",
  "scripts/bench-memory-keyword.mjs!",
  "scripts/bench-session-cost-ready.mts!",
  "scripts/bench-session-projection-ready.mts!",
  // Maintained source headers, guides, and recorded proof commands invoke these exact roots.
  "scripts/bench-control-ui-route-leaks.ts!",
  "scripts/bench-plugin-views.ts!",
  "scripts/perf/long-lived-error-stacks-measure.ts!",
  "scripts/perf/mcp-http-dispatcher-measure.ts!",
  "scripts/perf/prepared-gateway-startup-measure.mjs!",
  "scripts/perf/sandbox-paths-measure.ts!",
  "scripts/perf/github-publication-snapshot-measure.ts!",
  "scripts/perf/github-detail-retention.ts!",
  "scripts/perf/github-external-content.ts!",
  "scripts/perf/tool-result-lifecycle-measure.ts!",
  "scripts/perf/tool-search-retention.ts!",
  "scripts/perf/code-mode-mcp-catalog-measure.ts!",
  "scripts/perf/tool-catalog-rewrap-measure.ts!",
  "scripts/perf/workspace-reconciliation-measure.ts!",
  "scripts/perf/worker-workspace-preparation-measure.ts!",
  "scripts/perf/workspace-snapshot-read-measure.ts!",
  "scripts/perf/workspace-git-main-thread-measure.mjs!",
  "scripts/perf/session-create-root-measure.mjs!",
  "scripts/perf/reply-directives-stream-measure.ts!",
  // Maintained source headers invoke these standalone commands and external preload by exact path.
  "scripts/bench-control-ui-talk.ts!",
  // Maintained source headers invoke these standalone analysis commands by exact path.
  "scripts/bench-inbound-metadata-stream.mts!",
  // Maintained guides and source headers invoke these focused workloads by exact path.
  "scripts/bench-memory-publication.mjs!",
  // Merged benchmark PRs and source headers invoke these retained workloads by exact path.
  // The transcript broadcast benchmark loads the stall recorder through --gateway-preload.
  "scripts/bench-filesystem-preconditions.mts!",
  // Source headers and maintained benchmark contributions invoke these workloads by exact path.
  "scripts/bench-binding-mismatch.mts!",
  "scripts/bench-cron-run.mts!",
  "scripts/bench-delivery-recovery.mts!",
  "scripts/bench-reload-lease.mts!",
  "scripts/bench-team-reports-snapshots.mts!",
  // Maintainers invoke this isolated transcript-rewrite benchmark by path.
  "scripts/bench-session-manager-rewrite.ts",
  // The standalone build guide invokes this builder by path.
  "scripts/build-bun-standalone.mjs!",
  // Maintainers invoke the isolated macOS standalone Doctor proof by path.
  "scripts/verify-standalone-doctor.mjs!",
  "scripts/build-discord-activity-sdk.mts!",
  // Plugin package asset hooks invoke the browser builder by path.
  "scripts/build-plugin-control-ui.mts!",
  // package-mac-app.sh launches the architecture scheduler by path.
  "scripts/build-mac-swift.mts!",
  // CI passes this native test launcher through the Apple command log wrapper.
  "scripts/test-macos-native.mts!",
  // CI invokes the settings owner and its per-source producer by path.
  "scripts/test-macos-mlx-settings.mts!",
  "test/helpers/macos-mlx-settings-producer.ts!",
  "scripts/check-control-ui-performance.mts!",
  "scripts/check-control-ui-setting-ids.mts!",
  "scripts/check-control-ui-precompressed-assets.mts!",
  "scripts/check-package-dist-imports.mjs!",
  "scripts/check-plugin-sdk-exports.mts!",
  // Declaration preparation and boundary checks launch this compiler worker by path.
  "scripts/compile-extension-boundary.mts!",
  // openclaw-performance.yml invokes the paired benchmark CLI by path.
  "scripts/vitest-pair-benchmark.mts!",
  // Cloudflare deployment template: wrangler bundles the Worker from this entry.
  "scripts/cloudflare/src/index.ts!",
  // Invoked by the documented Gateway and macOS Computer Use live-proof commands.
  "scripts/dev/computer-use-gateway-live-proof.ts!",
  "scripts/dev/computer-use-macos-live-proof.ts!",
  "scripts/dev/ios-node-e2e.ts!",
  "scripts/diffs-shiki-curated.ts!",
  // The Doctor migration guide invokes this source-checkout replay by path.
  "scripts/doctor-config-upgrade-replay.mjs!",
  // Reusable Docker workflows invoke this from the downloaded .release-harness tree.
  "scripts/docker-e2e.mts!",
  // Its inline Node bootstrap imports the shared watchdog by a shell-computed path.
  "scripts/lib/docker-e2e-container.sh!",
  // Docker and package-install harnesses invoke this verifier by path.
  "scripts/docker/verify-fs-safe-native.mjs!",
  // Docker runtime-assets assembles package-declared bootstrap files through this CLI.
  "scripts/docker/copy-bootstrap-scripts.mjs!",
  // Reusable Docker workflows invoke this selector from a trusted sparse checkout.
  "scripts/resolve-fs-safe-native-contract.mjs!",
  // The live Docker launcher executes this runner by path inside the package image.
  "scripts/e2e/anthropic-cache-live.mts!",
  "scripts/e2e/lib/browser-cdp-snapshot/assert-snapshot.mjs!",
  "scripts/e2e/lib/browser-cdp-snapshot/fixture-server.mjs!",
  // The browser profiles Docker scenario copies this script into the container and runs it.
  "scripts/e2e/lib/browser-plugin-profiles/assert-tab-isolation.mjs!",
  // The Bun-only smoke runs this harness by path and loads the preload through BUN_OPTIONS.
  "scripts/e2e/lib/bun-only-runtime/harness.mjs!",
  "scripts/e2e/lib/bun-only-runtime/spawn-trace-preload.mjs!",
  "scripts/e2e/lib/bundled-plugin-install-uninstall/runtime-smoke.mjs!",
  "scripts/e2e/lib/clawhub-fixture-server.cjs!",
  "scripts/e2e/lib/codex-media-path/client.mjs!",
  "scripts/e2e/lib/codex-media-path/fake-codex-app-server.mjs!",
  "scripts/e2e/lib/codex-media-path/write-config.mjs!",
  "scripts/e2e/lib/codex-npm-plugin-live/followthrough-turn.mjs!",
  "scripts/e2e/lib/codex-on-demand/doctor-checks.mjs!",
  "scripts/e2e/lib/config-reload/assert-log.mjs!",
  "scripts/e2e/lib/config-reload/exec-approvals-conflict.mjs!",
  "scripts/e2e/lib/config-reload/mutate-metadata.mjs!",
  "scripts/e2e/lib/container-image-upgrade/assert-launch.mjs!",
  "scripts/e2e/lib/container-image-upgrade/fixture.mjs!",
  "scripts/e2e/lib/docker-artifact-proof/write-identities.ts!",
  "scripts/e2e/lib/docker-stats/assert-resource-ceiling.mjs!",
  "scripts/e2e/lib/doctor-install-switch/assert-exec-start.mjs!",
  "scripts/e2e/lib/doctor-install-switch/write-wrapper.mjs!",
  // Historical upgrade shells and the cross-OS adapter execute this assertion CLI.
  "scripts/e2e/lib/external-package-transition.mjs!",
  "scripts/e2e/lib/fixture.mjs!",
  "scripts/e2e/lib/fixtures/config.mjs!",
  "scripts/e2e/lib/fixtures/plugins.mjs!",
  "scripts/e2e/lib/fixtures/workspace.mjs!",
  // The Docker custody shell copies the server and mounts the scenario by path.
  "scripts/e2e/lib/mcp-docker-custody/scenario.mjs!",
  "scripts/e2e/lib/mcp-docker-custody/server.cjs!",
  // Muse Docker shells invoke auth directly and select deterministic/consent/live by mode.
  "scripts/e2e/lib/muse-runtime/auth.mjs!",
  "scripts/e2e/lib/muse-runtime/consent.mjs!",
  "scripts/e2e/lib/muse-runtime/deterministic.mjs!",
  "scripts/e2e/lib/muse-runtime/live.mjs!",
  // test:e2e:node-auto-update runs the installed-package proof against a frozen tarball.
  "scripts/e2e/lib/node-auto-update/scenario.mjs!",
  // Installed-package authority proof runs by path and injects its worker preload via NODE_OPTIONS.
  "scripts/e2e/lib/paired-node-skills-authority/scenario.mjs!",
  "scripts/e2e/lib/paired-node-skills-authority/pause-worker.mjs!",
  "scripts/e2e/lib/npm-onboard-channel-agent/memory-fingerprint.mjs!",
  "scripts/e2e/lib/npm-telegram-live/prepare-package.mts!",
  "scripts/e2e/lib/onboard/assert-config.mjs!",
  "scripts/e2e/lib/onboard/write-config.mjs!",
  "scripts/e2e/lib/openai-chat-tools/client.mjs!",
  "scripts/e2e/lib/openai-chat-tools/cold-recall.mjs!",
  "scripts/e2e/lib/openai-chat-tools/write-config.mjs!",
  "scripts/e2e/lib/package-git-fixture.mjs!",
  "scripts/e2e/lib/plugin-lifecycle-matrix/measure.mjs!",
  "scripts/e2e/lib/plugin-update/registry-server.mjs!",
  "scripts/e2e/lib/plugins/npm-registry-server.mjs!",
  "scripts/e2e/lib/release-plugin-marketplace/lifecycle-assertions.mjs!",
  "scripts/e2e/lib/release-scenarios/write-cli-plugin.mjs!",
  "scripts/e2e/lib/release-scenarios/write-marketplace.mjs!",
  "scripts/e2e/lib/release-user-journey/clickclack-fixture.mjs!",
  "scripts/e2e/lib/release-user-journey/write-clickclack-plugin.mjs!",
  "scripts/e2e/lib/run-with-pty.mjs!",
  "scripts/e2e/lib/sandbox-browser-sidecar/scenario.mjs!",
  "scripts/e2e/lib/session-cold-storage/client.mjs!",
  // abandoned-update.sh invokes the upgrade ledger assertions through Node.
  "scripts/e2e/lib/upgrade-survivor/abandoned-update.mjs!",
  // backup-rollback.sh invokes capture and verification through this CLI.
  "scripts/e2e/lib/upgrade-survivor/backup-rollback.mjs!",
  // run.sh invokes the backup schedule upgrade scenario through this CLI.
  "scripts/e2e/lib/upgrade-survivor/backup-schedule.mjs!",
  // run.sh launches the boot-convergence fixture and probes as separate Node processes.
  "scripts/e2e/lib/upgrade-survivor/boot-plugin-convergence.mjs!",
  "scripts/e2e/lib/upgrade-survivor/channel-owner-policy.mjs!",
  "scripts/e2e/lib/upgrade-survivor/config-parking.mjs!",
  // run.sh invokes this CLI and preloads it into updater/Doctor children.
  "scripts/e2e/lib/upgrade-survivor/cron-owner-doctor.mjs!",
  "scripts/e2e/lib/upgrade-survivor/cron-requester-admission.mjs!",
  "scripts/e2e/lib/upgrade-survivor/custom-plugin-siblings.mjs!",
  // Capture runs in the container; sanitization runs only on the trusted host.
  "scripts/e2e/lib/upgrade-survivor/diagnostics.mjs!",
  "scripts/upgrade-survivor-diagnostics.mjs!",
  // run.sh invokes this CLI and preloads it into updater/Doctor children.
  "scripts/e2e/lib/upgrade-survivor/dreaming-cron.mjs!",
  "scripts/e2e/lib/upgrade-survivor/formerly-bundled-plugin-doctor.mjs!",
  // git-release.sh runs this helper and preloads the launcher-kill hook by path.
  "scripts/e2e/lib/upgrade-survivor/git-release.mjs!",
  "scripts/e2e/lib/upgrade-survivor/git-release-launcher-kill.mjs!",
  // Installed recovery launches its driver/access probe and preloads its fault observer by path.
  "scripts/e2e/lib/upgrade-survivor/installed-recovery-access.mjs!",
  "scripts/e2e/lib/upgrade-survivor/installed-recovery-fault.mjs!",
  "scripts/e2e/lib/upgrade-survivor/installed-recovery-gateway.mjs!",
  "scripts/e2e/lib/upgrade-survivor/installed-recovery.mjs!",
  "scripts/e2e/lib/upgrade-survivor/installed-terminal-dependencies.mjs!",
  "scripts/e2e/lib/upgrade-survivor/installed-terminal-reference.mts!",
  "scripts/e2e/lib/upgrade-survivor/older-runtime-recovery-observer.mjs!",
  "scripts/e2e/lib/upgrade-survivor/older-runtime-recovery.mjs!",
  "scripts/e2e/lib/upgrade-survivor/legacy-operator-restored-index.mjs!",
  "scripts/e2e/lib/upgrade-survivor/missing-configured-plugin-migration.mjs!",
  // run.sh starts this persistent native peer as a separate process.
  "scripts/e2e/lib/upgrade-survivor/native-assignment-app-server.mjs!",
  // native-plugin-ui.sh invokes fixture creation and packaged upgrade probes through Node.
  "scripts/e2e/lib/upgrade-survivor/native-plugin-ui.mjs!",
  // Published driver CI and documented Crabbox runs invoke the native matrix.
  "scripts/e2e/lib/upgrade-survivor/native-systemd.mjs!",
  // package-activation-recovery.sh preloads this observer into the released updater.
  "scripts/e2e/lib/upgrade-survivor/package-activation-fault.mjs!",
  // run.sh preloads this fixture adapter through NODE_OPTIONS by path.
  "scripts/e2e/lib/upgrade-survivor/plugin-registry-redirect.mjs!",
  "scripts/e2e/lib/upgrade-survivor/probe-gateway.mjs!",
  "scripts/e2e/lib/upgrade-survivor/probe-volume-gateway.mjs!",
  "scripts/e2e/lib/upgrade-survivor/projects-doctor.mjs!",
  // published-driver-update-docker.sh launches this managed-update proof inside Docker.
  "scripts/e2e/lib/upgrade-survivor/published-driver.mjs!",
  "scripts/e2e/lib/upgrade-survivor/published-driver-plugin-publication.mjs!",
  // Published driver CI executes the PostgreSQL upgrade against its service database.
  "scripts/e2e/lib/upgrade-survivor/published-driver-postgres.mjs!",
  "scripts/e2e/lib/upgrade-survivor/published-plugin-registry.mjs!",
  "scripts/e2e/lib/upgrade-survivor/recovery-cleanup.mjs!",
  // The compiler below exposes the runner's inline Node imports.
  "scripts/e2e/lib/upgrade-survivor/run.sh!",
  "scripts/e2e/lib/upgrade-survivor/schema-expectation.mjs!",
  // The upgrade-survivor runner invokes the session-share baseline and checks by path.
  "scripts/e2e/lib/upgrade-survivor/session-share.mjs!",
  // test:e2e:system-event-account drives the published CLI and a packed candidate.
  "scripts/e2e/lib/upgrade-survivor/system-event-account.mjs!",
  // update-restart-auth.sh installs this manager/launch adapter into the fixture bin directory.
  "scripts/e2e/lib/upgrade-survivor/systemd-fixture.mjs!",
  // The first-hop shell executes the packaged admission entry probe by path.
  "scripts/e2e/lib/upgrade-survivor/update-admission-entry-probe.mjs!",
  "scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs!",
  "scripts/e2e/lib/upgrade-survivor/update-report-recovery.mjs!",
  // run.sh wraps the legacy operator-state updater with this timeout observer.
  "scripts/e2e/lib/upgrade-survivor/update-timeout-diagnostics.mjs!",
  "scripts/e2e/lib/upgrade-survivor/mobile-pairing-client.mts!",
  "scripts/e2e/lib/upgrade-survivor/watchos-direct-node.mjs!",
  // upgrade-survivor-docker.sh builds the successor fixture and runs the scenario by path.
  "scripts/e2e/lib/upgrade-survivor/release-fixture.mjs!",
  "scripts/e2e/lib/upgrade-survivor/release-update.mjs!",
  "scripts/e2e/lib/upgrade-survivor/schema-downgrade-run.mjs!",
  "scripts/embedded-run-abort-leak.ts!",
  "scripts/embedded-run-liveness-leak.ts!",
  "scripts/fixtures/packed-plugin-sdk-type-smoke.ts!",
  // Generates the native browser page scripts from their UI source modules.
  "scripts/generate-browser-inspect-script-swift.mts!",
  // The diagnostics guide invokes the sustained Gateway heap rig by path.
  "scripts/gateway-heap-rig.mjs!",
  // The heap rig preloads its soak observer through --import.
  "scripts/lib/gateway-heap-rig-soak-preload.mjs!",
  // The diagnostics guide invokes this offline snapshot comparison CLI by path.
  "scripts/heap-snapshot-diff.mjs!",
  // CI executes screenshot evidence from the workflow-owned harness copy.
  "scripts/ios-screenshot-evidence.mjs!",
  "scripts/ios-release-cut.ts!",
  "scripts/ios-release-plan.ts!",
  // Android Fastlane invokes this planner and its pre-upload validation by path.
  "scripts/android-release-plan.ts!",
  "scripts/ios-release-signing.mts!",
  "scripts/lib/docker-plugin-selection.mjs!",
  // The frozen compatibility shell invokes the source CLI and imports trusted tooling.
  "scripts/lib/frozen-target-source.mjs!",
  "scripts/lib/frozen-target-compat.sh!",
  // CI loads the native Vitest reporter through its CLI path.
  "scripts/lib/vitest-resource-reporter.mts!",
  // Invoked by scripts/lib/live-docker-stage.sh during container validation.
  "scripts/live-docker-normalize-config.ts!",
  // Mantis controllers launch these observers and bridge by path inside isolated runtimes.
  "scripts/mantis/observe-request-telegram-qa.mts!",
  "scripts/mantis/observe-request-web-ui.mts!",
  "scripts/mantis/telegram-proof-bridge.mjs!",
  "scripts/mcp-code-mode-gateway-e2e.ts!",
  // The MCP Events live driver and fixture README launch this developer CLI by path.
  "scripts/mcp-events-test-server.mjs",
  // Immutable systemd installations invoke the packaged launcher by path.
  "scripts/openclaw-immutable-launcher.mjs!",
  // Existing explicit Linux proof driver imports the inactive capsule adapter.
  // Reachability for auditing is not registration or permission to execute it.
  "scripts/openclaw-release-clawhub-plan.ts!",
  // Protected preparation/button workflows invoke this coordinator by path.
  "scripts/openclaw-release-ready.mjs!",
  // Oxlint loads this JS plugin by path from config/oxlint/boundary-guards.json.
  "scripts/oxlint-boundary-guards.mjs!",
  // Standalone Linux workload compares pinned boundary-reference initialization.
  "scripts/perf/boundary-reference-measure.mts!",
  "scripts/perf/extension-boundary-compile-measure.mts!",
  "scripts/plugin-prerelease-liveish-matrix.mts!",
  "scripts/pre-commit/guard-staged-content.mjs!",
  // Frozen-target contract admission is invoked as a standalone Node CLI.
  "scripts/preflight-frozen-target-contracts.mjs!",
  // The documented stable-to-candidate Goal upgrade proof runs as a standalone CLI.
  "scripts/proof-control-ui-goal-upgrade.ts!",
  // The agent-exec streaming proof runs as a standalone CLI.
  "scripts/proof-final-answer-stream.mts!",
  // Generates the checked-in native protocol models from core descriptor metadata.
  "scripts/protocol-gen.ts!",
  "scripts/pr-lib/ci-dispatch.mjs!",
  // review.sh invokes the corrected-candidate review validator by path.
  "scripts/pr-lib/correction-review.mjs!",
  // prepare-core.sh invokes correction continuation and recovery by path.
  "scripts/pr-lib/correction-continuation.mjs!",
  // worktree.sh executes the selected-task inventory and artifact closeout helper.
  "scripts/pr-lib/finalized-task.mjs!",
  "scripts/pr-lib/gh-api-preflight.mjs!",
  "scripts/pr-lib/materialize-dependencies.mjs!",
  "scripts/pr-lib/merge-body.mjs!",
  // merge.sh executes legacy capture qualification as a standalone Node CLI.
  "scripts/pr-lib/merge-legacy-refusal.mjs!",
  // merge.sh and merge-outcome.sh execute refusal qualification by path.
  "scripts/pr-lib/merge-pre-dispatch-refusal.mjs!",
  // merge.sh verifies prior exact-head CI evidence through this CLI by path.
  "scripts/pr-lib/merge-prior-ci.mjs!",
  // merge-outcome.sh launches the REST adapter as a standalone Node CLI.
  "scripts/pr-lib/merge-rest.mjs!",
  "scripts/pr-lib/review-artifacts.mjs!",
  // worktree.sh invokes this journal-state validator by path before native replay.
  "scripts/pr-lib/review-transition-state.mjs!",
  // worktree.sh invokes explicit, supervised checkout-file salvage by path.
  "scripts/pr-lib/review-transition-recovery.mjs!",
  "scripts/pr-lib/process-group-runner.mjs!",
  "scripts/pr-lib/dependency-hold-release.mjs!",
  // worktree.sh launches the locked cold-worktree adapter by path.
  "scripts/pr-lib/worktree-provision.mts!",
  "scripts/pre-commit/filter-staged-files.mjs!",
  "scripts/print-live-docker-plugin-selection.mjs!",
  "scripts/qa-coverage-report.ts!",
  "scripts/qa-parity-report.ts!",
  // qa/README.md delegates campaign Git execution to this guarded CLI by path.
  "scripts/qa/repository-checkpoint-admission.ts!",
  // Docker/release workflows launch the warning relay from copied harness roots.
  "scripts/relay-build-limit-warnings.mts",
  "scripts/resolve-frozen-codex-live-suite.mjs!",
  // Changed-file checks invoke this targeted UI Stylelint entrypoint by path.
  "scripts/run-stylelint.mts!",
  // lint-swift.sh launches the SwiftLint policy wrapper by absolute path.
  "scripts/run-swiftlint.mts",
  // Path-spawned test roots are development entries; `!` would audit dev tools as production.
  "scripts/run-vitest-child.mts",
  // The isolated Vitest adapter executes this entry by path inside its container.
  "scripts/lib/vitest-isolated-entry.mts",
  // docs/reference/fast-track-release-approval.md runs this manual-only Vitest config by path.
  "test/manual-release-approval.config.ts",
  "test/manual-release-approval.checks.ts",
  "test/manual-build-only-workflow.checks.ts",
  "test/manual-build-only-artifacts.checks.ts",
  "test/manual-build-only-evidence.checks.ts",
  "test/manual-build-only-parent.checks.ts",
  "test/manual-fast-track-button.checks.ts",
  "test/manual-fast-track-publication.checks.ts",
  "test/manual-fast-track-receipt.checks.ts",
  "scripts/secrets/openclaw-bws-resolver.mjs!",
  // Security Review stages these entrypoints from isolated checkout attempts.
  "scripts/github/security-review-event.mjs!",
  "scripts/github/security-review.mjs!",
  "scripts/sync-labels.ts!",
  "scripts/test-built-bundled-channel-entry-smoke.mts!",
  // The artifact producer invokes this shared test compiler owner by path.
  "scripts/test-built-source-verifiers.mts",
  // CI launches the desktop resize proof through its bootstrap path.
  "scripts/test-desktop-resize-real.mts!",
  // Native shell UI tests connect to this manually launched loopback Gateway fixture.
  "scripts/test-ios-shell-gateway.mjs!",
  "scripts/test-ios-sidebar-attention-gateway.mjs!",
  "scripts/update-clawtributors.ts!",
  // scripts/update-gateway.sh runs this source-update build by path.
  "scripts/update-gateway-build.mts!",
  // The candidate binder invokes this trusted producer-identity verifier by path.
  "scripts/verify-full-release-producer-job.mjs!",
  // Staging and signed-app packaging execute this verifier with each bundled Bun.
  "scripts/verify-mac-runtime.mjs!",
  // App packaging verifies reusable source artifacts before preserving their build identity.
  "scripts/verify-mac-source-build.mts!",
  "scripts/verify-stable-main-closeout.mjs!",
  "scripts/write-package-dist-inventory.ts!",
  "scripts/write-plugin-sdk-entry-dts.ts!",
  "scripts/write-unified-entry-dts.ts!",
  "security/opengrep/check-rule-metadata.mjs!",
  "security/opengrep/compile-rules.mjs!",
  // create-blobster/SKILL.md invokes this CLI bridge to render validated Blobster designs.
  "skills/create-blobster/scripts/cli.mjs!",
  // create-template/SKILL.md runs inventory.mjs, which calls the bundled CLI bridge.
  "skills/create-template/scripts/cli.mjs!",
  "skills/create-template/scripts/inventory.mjs!",
  "skills/meme-maker/scripts/meme.mjs!",
] as const;

// Compatibility shims are executable roots and load their typed implementations by computed URL,
// which Knip cannot follow in either direction.
function listScriptShimEntries(dir = "scripts"): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return listScriptShimEntries(entryPath);
    }
    if (!entry.isFile() || (!entry.name.endsWith(".mjs") && !entry.name.endsWith(".js"))) {
      return [];
    }
    const implementationPath = entryPath.replace(/\.(?:mjs|js)$/u, ".mts");
    return fs.existsSync(implementationPath)
      ? [entryPath, implementationPath].map((filePath) => `${filePath.replaceAll("\\", "/")}!`)
      : [];
  });
}

function compileWorkflowConsumers(source: string, filePath: string): string {
  const stagedToolingRoot =
    path.resolve(filePath) === path.resolve(".github/workflows/openclaw-release-publish.yml")
      ? ".release-harness"
      : path.resolve(filePath) ===
          path.resolve(".github/workflows/openclaw-stable-main-closeout.yml")
        ? ".closeout-tooling"
        : path.resolve(filePath) === path.resolve(".github/workflows/full-release-validation.yml")
          ? "workflow"
          : undefined;
  if (stagedToolingRoot) {
    return [
      ...source.matchAll(
        /\b(?:import|const)\s*\{([^}]+)\}\s*(?:from\s*|=\s*await\s+import\(\s*)["']\.\/(\.(?:release-harness|closeout-tooling)|workflow)\/(scripts\/[^"'\r\n]+)["']/gu,
      ),
    ]
      .filter((match) => match[2] === stagedToolingRoot)
      .map((match) => `import {${match[1]}} from ${JSON.stringify(`../../${match[3]}`)};`)
      .join("\n");
  }
  if (path.resolve(filePath) === path.resolve(".github/workflows/labeler.yml")) {
    return [
      ...new Set(
        [
          ...source.matchAll(
            /\bconst\s*\{([^}]+)\}\s*=\s*await\s+import\(\s*pathToFileURL\(`\$\{process\.env\.GITHUB_WORKSPACE\}\/(scripts\/[^`\r\n]+)`\)\.href\s*\)/gu,
          ),
        ].map(
          ([, names, specifier]) =>
            `import {${names}} from ${JSON.stringify(`../../${specifier}`)};`,
        ),
      ),
    ].join("\n");
  }
  if (path.resolve(filePath) !== path.resolve(".github/workflows/plugin-prerelease.yml")) {
    return "";
  }
  const names = new Set(
    [
      ...source.matchAll(
        /\b(?:import|const)\s*\{([^}]+)\}\s*(?:from\s*|=\s*await\s+import\()["']\.\/\.frv-tooling\/scripts\/frv-test-exclusions\.mjs["']/gu,
      ),
    ].flatMap((match) => match[1]?.split(",").map((name) => name.trim()) ?? []),
  );
  // The run CLI writes a Vitest config importing its own URL. Model that emitted
  // import only while the workflow invokes the generator, and derive its names
  // from the real template so removing a consumer restores the unused finding.
  if (/\.frv-tooling\/scripts\/frv-test-exclusions\.mjs["']?,?\s+["']?run["']?/u.test(source)) {
    const generator = fs.readFileSync("scripts/frv-test-exclusions.mjs", "utf8");
    for (const match of generator.matchAll(
      /`import\s*\{([^}]+)\}\s*from\s*\$\{JSON\.stringify\(import\.meta\.url\)\};`/gu,
    )) {
      for (const name of match[1]?.split(",") ?? []) {
        names.add(name.trim());
      }
    }
  }
  const consumers = names.size
    ? [`import { ${[...names].join(", ")} } from "../../scripts/frv-test-exclusions.mjs";`]
    : [];
  // Preserve the planner's actual member uses; an entry exemption would hide unused exports.
  const plannerPath = source.match(
    /["']plugin-prerelease-test-plan["']:\s*["']\.\/(scripts\/[^"'\r\n]+)["']/u,
  )?.[1];
  const planner = source.match(
    /\bconst\s+\w+\s*=\s*await\s+import\(\s*targetPlanPath\(["']plugin-prerelease-test-plan["']\)\s*\);[\s\S]*?(?=\n\s*\}\s*catch\b)/u,
  )?.[0];
  if (plannerPath && planner) {
    consumers.push(
      planner.replace(
        /targetPlanPath\(["']plugin-prerelease-test-plan["']\)/u,
        JSON.stringify(`../../${plannerPath}`),
      ),
    );
  }
  return consumers.join("\n");
}

function compileShellConsumers(source: string, filePath: string): string {
  if (path.resolve(filePath) === path.resolve("scripts/lib/docker-e2e-container.sh")) {
    const helper = source.match(
      /local helper_source="\$DOCKER_E2E_CONTAINER_LIB_DIR\/([^"\r\n]+\.mjs)"/u,
    )?.[1];
    const names = source.match(
      /\bconst\s*\{([^}]+)\}\s*=\s*await\s+import\(pathToFileURL\(\\?"\$helper_source\\?"\)\.href\)/u,
    )?.[1];
    return helper && names ? `import {${names}} from ${JSON.stringify(`./${helper}`)};` : "";
  }
  if (path.resolve(filePath) === path.resolve("scripts/lib/frozen-target-compat.sh")) {
    // These URLs resolve beside this shell file; keep the export edges tied to its actual imports.
    return [
      ...source.matchAll(
        /\bconst\s*\{([^}]+)\}\s*=\s*await\s+import\(new URL\("(\.\/[^"\r\n]+\.mjs)", pathToFileURL\(trustedHelper\)\)\)/gu,
      ),
    ]
      .map(([, names, specifier]) => `import {${names}} from ${JSON.stringify(specifier)};`)
      .join("\n");
  }
  if (path.resolve(filePath) !== path.resolve("scripts/e2e/lib/upgrade-survivor/run.sh")) {
    return "";
  }
  const imports = source.match(
    /^[ \t]*import\s*\{[^}]+\}\s*from\s*["']\.\/scripts\/[^"'\r\n]+["'];?/gmu,
  );
  return (imports ?? [])
    .map((declaration) =>
      declaration.replace(/["'](\.\/scripts\/[^"']+)["']/u, (_match, specifier: string) => {
        const relative = path
          .relative(path.dirname(filePath), path.resolve(specifier))
          .replaceAll("\\", "/");
        return JSON.stringify(relative.startsWith(".") ? relative : `./${relative}`);
      }),
    )
    .join("\n");
}

const rootEntries = [
  ...repositoryScriptEntries,
  ...listScriptShimEntries(),
  // Runtime launchers resolve these by URL rather than a static import edge.
  ...[
    ...Object.values(runtimeProcessBuildEntries),
    ...createManagedHandoffBuildConfigs().flatMap(({ entry }) => Object.values(entry)),
  ].map((source) => `${path.relative(".", source).replaceAll("\\", "/")}!`),
  // The runtime manifest also declares generated script sources/outputs and source-only tooling.
  ...collectRuntimeProcessManifestEntries(
    runtimeProcessScriptEntrypoints,
    runtimeProcessToolingEntrypoints,
  ).map((source) => `${source}!`),
  // Knip loads these audit configurations directly by command-line path.
  "config/knip.config.ts!",
  "config/knip.all-exports.config.ts!",
  "config/knip.scripts-exports.config.ts!",
  "config/knip-dynamic-consumers.mjs!",
  // tsdown consumes the runtime-process manifests while constructing portable worker builds.
  "tsdown.config.ts!",
  // OpenGrep rule tests read these as static source inputs; they are never executed.
  "security/opengrep/rules/*/*.{js,ts}!",
  "{openclaw,docker-entrypoint}.mjs!",
  // Desktop service integration consumes this API in the staged builder/app cutover.
  // Remove this audit root after those in-tree callers land.
  "cli-invocation.mjs!",
  // update-command-node-runtime-resolution loads this package-root module by absolute URL.
  "node-runtime-recovery.mjs!",
  "src/index.ts!",
  "src/entry.ts!",
  // Inactive phase-owner API for the staged session caller cutover. Remove these
  // audit roots once accept-input, transcript, and delivery callers activate it.
  "src/config/sessions/session-actor-contract.ts!",
  "src/config/sessions/session-actor-durable.ts!",
  // The local credential owner is staged without active production consumers.
  // Remove this audit root when the client credential cutover wires those consumers.
  "src/infra/client-credential-store.ts!",
  // The restricted writer transport is staged ahead of its Session Share handlers.
  // Remove this audit root when they consume prepareGatewayPublicationTransportV1.
  "src/gateway/publication-reader.ts!",
  // Startup metadata renders source help through a generated child module's file-URL import.
  "src/cli/program/root-help.ts!",
  // Packaged postinstall imports this private compiled entry before stage activation.
  "src/commands/doctor-update-schema-guard.ts!",
  // Built as the official image's Docker HEALTHCHECK entrypoint.
  "src/docker-healthcheck.ts!",
  // Deployed in the worker archive and launched by path, without a static host import.
  ...Object.values(runtimeProcessDeployManifest).map(({ source }) => `${source}!`),
  "src/worker/workspace-rsync-receiver.ts!",
  // v2026.9.1 Gateways lazy-import this stable dist entry after an in-place update.
  "src/gateway/plugin-channel-reload-targets.ts!",
  // Published-update bridges import lifecycle facts from this stable dist entry.
  "src/agents/provider-runtime-lifecycle.ts!",
  // July and later Gateways retain this lazy entry across in-place updates.
  "src/agents/models-config.runtime.ts!",
  // Shipped compatibility facade for statusCommand and getStatusSummary.
  "src/commands/status.ts!",
  "src/cli/daemon-cli.ts!",
  "src/agents/code-mode.worker.ts!",
  "src/logging/logger-file.worker.ts!",
  // Offline port foundations precede orchestration; remove with their first production callers.
  "src/infra/database-engine/port.worker.ts!",
  "src/snapshot/export-envelope.ts!",
  // Worker-thread and script entrypoints import contracts that production Knip cannot trace.
  "src/config/sessions/disk-budget.worker.ts!",
  "scripts/print-cli-backend-live-metadata.ts!",
  // Workflow/package-script entrypoints are not imported from production modules.
  "scripts/openclaw-cross-os-release-checks.ts!",
  "scripts/release-plan-producer-core.mts!",
  "scripts/release-plan-producer.mts!",
  // The producer verifies committed bytes, then launches this module through node -e.
  "scripts/lib/release-plan-child-runner.mjs!",
  "scripts/full-release-publication-observations.mts!",
  "scripts/release-verify-publish.ts!",
  // Spawned by the agent concurrency benchmark; no static import edge exists.
  "scripts/bench-agent-concurrency-worker.ts!",
  "scripts/bench-sqlite-reliability.ts!",
  "scripts/bench-cron-session-reaper.ts!",
  // docs/reference/test/performance.md invokes this standalone comparison harness.
  "scripts/bench-workspace-computation.ts!",
  // packages/worker-runtime/README.md invokes the benchmark; its worker is loaded by URL.
  "scripts/bench-worker-runtime.ts!",
  "scripts/bench-worker-runtime.worker.ts!",
  // docs/help/testing/control-ui-load.md invokes this opt-in Linux process/protocol proof.
  "scripts/bench-gateway-control-ui-proof.ts!",
  // Docker/manual E2E executables and their nested assertion/probe entrypoints.
  "scripts/e2e/*.{js,mjs,ts}!",
  "scripts/e2e/lib/**/{assertions,probe,mock-server}.{js,mjs,ts}!",
  "src/agents/prepared-model-catalog.worker.ts!",
  // Split runtime loaded through a path assembled in subagent-registry.ts.
  "src/agents/subagents/registry/subagent-registry.runtime.ts!",
  // Reply dispatch and Gateway startup consume this namespace through loadGetReplyFromConfigRuntime.
  "src/auto-reply/reply/get-reply-from-config.runtime.ts!",
  // Reply dispatch consumes this namespace through loadAbortRuntime (fast /stop).
  "src/auto-reply/reply/abort.runtime.ts!",
  // Command attempts consume this namespace through runtime-loaders.ts's Promise.all preload.
  "src/agents/command/attempt-execution.runtime.ts!",
  // Human plugin listing lazily loads its formatter to keep JSON startup lean.
  "src/cli/plugins-list-format.ts!",
  "src/infra/warning-filter.ts!",
  // The session extension SDK exposes this type-only declaration owner.
  "src/agents/sessions/extensions/types.ts!",
  // Plugin-SDK ACP facades expose the registry's runtime signatures.
  "src/acp/runtime/registry.ts!",
  "src/plugins/runtime/index.ts!",
  "src/plugins/source-display.ts!",
  "src/mcp/codex-supervision-tools-serve.ts!",
  // Spawned by generated system-agent MCP configs; this stdio entry is not statically imported.
  "src/mcp/openclaw-tools-serve.ts!",
  // Spawned by ACPX and QA Lab from a generated plugin-tool MCP command line.
  "src/mcp/plugin-tools-serve.ts!",
  // Dedicated tsdown entry exercised against built plugin singletons.
  "src/plugins/build-smoke-entry.ts!",
  // Required metadata readers load this tsdown entry by computed source/dist path.
  "src/plugins/plugin-metadata-readers.runtime.ts!",
  "src/commands/doctor/shared/legacy-config-binding-repair.runtime.ts!",
  // Package-script owners invoke these generated-artifact modules directly.
  "src/config/doc-baseline.ts!",
  "src/plugins/runtime-sidecar-paths-baseline.ts!",
  // The runtime-script asset generator bundles these sources into checked-in production modules.
  "src/gateway/mcp-app-standalone-host.ts!",
  "src/gateway/worker-environments/repository-node-requirement.ts!",
  "src/shared/keyboard-shortcuts.ts!",
  // Imported by scripts/tsdown-build.mts as the AI package build configuration.
  "tsdown.ai.config.ts!",
  // Maintainer-owned compatibility data referenced by release/docs workflows.
  "src/commands/doctor/shared/deprecation-compat.ts!",
  // Compiled as the package-boundary failure canary by the extension checker.
  "src/plugins/contracts/rootdir-boundary-canary.ts!",
  // Native applications load these JavaScript assets directly rather than through Node imports.
  "apps/android/app/src/main/assets/katex/katex.min.js!",
  "apps/android/app/src/main/assets/katex/renderer.js!",
  // The vendored updater registers this asset through Rust global_api_script_path.
  "apps/linux/src-tauri/updater-plugin/api-iife.js!",
  "apps/linux/ui/main.js!",
  "apps/linux/ui/provider-rejection-text.generated.js!",
  "apps/linux/ui/quickchat.js!",
  // The native window-chrome owner injects this script through Rust include_str!.
  "apps/linux/ui/window-chrome.js!",
  // The native Gateway auth owner injects this script through Rust include_str!.
  "apps/linux/ui/native-control-auth.js!",
  "apps/linux/ui/gateway-switch.js!",
  "apps/linux/ui/gateway-notice.js!",
  "apps/linux/ui/gateways.js!",
  "scripts/qa/render-maturity-docs.ts!",
  bundledPluginFile("telegram", "src/audit.ts", "!"),
  bundledPluginFile("telegram", "src/token.ts", "!"),
  "src/hooks/bundled/*/handler.ts!",
  // Local-only test-state consumers are modeled by the full-tree test scan.
  "src/plugin-sdk/!(test-state).ts!",
] as const;

const bundledPluginEntries = [
  "index.ts!",
  "setup-entry.ts!",
  // Setup APIs may lazy-load this top-level package artifact by string specifier.
  "setup-surface.ts!",
  // Core resolves these public plugin artifacts by basename rather than by a
  // static import from the plugin entry module.
  "*-api.ts!",
  "cli-metadata.ts!",
  "channel-entry.ts!",
  "configured-state.ts!",
  // Manifest and SDK loaders resolve these public artifacts by basename.
  "auth-presence.ts!",
  "thread-bindings-runtime.ts!",
  "document-extractor.ts!",
  "web-content-extractor.ts!",
  "timeouts.ts!",
  "action-runtime.runtime.ts!",
  "allow-from.ts!",
  // Provider catalogs and web tools resolve these manifest/convention-owned
  // modules from the plugin root at runtime.
  "provider-discovery.ts!",
  "capability-catalog.ts!",
  "{web-search,web-fetch}-provider.ts!",
  "{api,contract-api,helper-api,runtime-api,light-runtime-api,update-offset-runtime-api,channel-plugin-api,provider-plugin-api,setup-api}.ts!",
  "subagent-hooks-api.ts!",
  "src/{api,runtime-api,light-runtime-api,update-offset-runtime-api,channel-plugin-api,provider-plugin-api,doctor-contract,setup-surface,mcp-serve}.ts!",
  "src/subagent-hooks-api.ts!",
] as const;

const bundledPluginIgnoredRuntimeDependencies = [
  "@agentclientprotocol/claude-agent-acp",
  "@azure/identity",
  "@clawdbot/lobster",
  "@discord/embedded-app-sdk",
  "@discordjs/opus",
  "@homebridge/ciao",
  "@matrix-org/matrix-sdk-crypto-wasm",
  "@mozilla/readability",
  "@openai/codex",
  "@pierre/theme",
  "@tloncorp/tlon-skill",
  "@agentclientprotocol/codex-acp",
  "jiti",
  "json5",
  "linkedom",
  "openclaw",
  "clawpdf",
] as const;

const rootBundledPluginRuntimeDependencies = [
  "@anthropic-ai/sdk",
  "@google/genai",
  "@grammyjs/transformer-throttler",
  "@homebridge/ciao",
  "@mozilla/readability",
  "@silvia-odwyer/photon-node",
  "@trycua/cua-driver",
  // Root bundles the browser plugin's patched MCP server for npm installations.
  "chrome-devtools-mcp",
  // Browser and Teams import Express; bundled Browser chunks resolve it from root.
  "express",
  "grammy",
  "linkedom",
  "minimatch",
  "node-edge-tts",
  "clawpdf",
] as const;

// Root installation and build workflows deliberately mirror these dependencies from their
// owning workspace, or invoke their package binaries/loaders without a static module import.
const rootToolingAndWorkspaceDependencies = [
  "@copilotkit/aimock",
  // Inline-command benchmarks resolve Codex from each measured checkout's
  // extensions/codex/package.json, never from the tooling root.
  "@openai/codex",
  // installed-terminal-dependencies.mjs loads these from the pinned npm CLI's own
  // dependency tree via createRequire(npmCli), never from the root workspace.
  "@npmcli/arborist",
  "@npmcli/config",
  "cacache",
  "pacote",
  // scripts/ui.mts anchors these lookups at ui/package.json before invoking the UI workspace.
  "@vitest/browser-playwright",
  "dompurify",
  // Root typecheck/test projects compile @openclaw/net-policy source directly.
  // Keep its exact dependency available without externalizing it from packaged builds.
  "ipaddr.js",
  "jscpd",
  // Runtime postbuild resolves this build input from its caller-selected root.
  "marked",
  "oxlint",
  "oxlint-tsgolint",
  // The scripts typecheck compiles UI Vite config against the root Vite dependency.
  "postcss",
  "signal-utils",
  // Root declaration builds compile terminal-core source and resolve this package from root.
  "string-width",
  // The rule-cache benchmark resolves this dependency from extensions/tokenjuice/package.json.
  "tokenjuice",
] as const;

function workspacePackage(packageDir: string, extraEntries: readonly string[] = []) {
  const workspace = path.join("packages", packageDir);
  return {
    // Package exports, not shell arguments, own these public source entrypoints.
    entry: [
      ...Object.values(buildPackageDistEntriesFromExports(packageDir)).map(
        (source) => path.relative(workspace, source).replaceAll("\\", "/") + "!",
      ),
      ...extraEntries,
    ],
    project: ["src/**/*.ts!"],
  } as const;
}

function compileDynamicMjsConsumers(source: string, filePath: string): string {
  if (path.resolve(filePath) === path.resolve("config/knip-dynamic-consumers.mjs")) {
    return compileDynamicConsumerEdges(source, filePath, runtimeProcessScriptEntrypoints);
  }
  // A custom TS compiler disables Knip's declaration-to-source mapping.
  if (path.resolve(filePath) === path.resolve("config/knip-vite-consumers.mjs")) {
    return compileViteConfigConsumers(source, filePath);
  }
  if (path.resolve(filePath) === path.resolve("scripts/ci-build-manifest.mjs")) {
    // The trusted manifest resolves these planners from the target checkout by file URL.
    return source
      .replace(
        /(const changedNodeTestPlan = await )importTargetPlan\([\s\S]*?\n\);/u,
        '$1import("./lib/ci-changed-node-test-plan.mts");',
      )
      .replace(
        'import(fromTarget("./scripts/lib/postgres-conformance-shards.mts"))',
        'import("./lib/postgres-conformance-shards.mts")',
      );
  }
  if (path.resolve(filePath) === path.resolve("scripts/prepare-native-protocol.mjs")) {
    // The temporary esbuild bundle exports this source module's unchanged API.
    return source.replace(
      "import(pathToFileURL(bundlePath).href)",
      'import("../packages/gateway-protocol/scripts/native-codegen.ts")',
    );
  }
  const typedShimImplementation = source.match(
    /\brun(?:Node|Tsx)CliShim\(\s*import\.meta\.url\s*,\s*\{[\s\S]*?\bimplementation\s*:\s*["'](\.\/[^"'\r\n]+\.mts)["']/u,
  )?.[1];
  if (typedShimImplementation) {
    // Keep implementation exports auditable: the shim executes the module but
    // does not consume every named export merely by loading it.
    return `${source}\nimport ${JSON.stringify(typedShimImplementation)};`;
  }
  return source;
}

function compileUpdateCompatibilityConsumers(rootDir: string): string[] {
  using parser = createNativeTypeScriptParser({ cwd: rootDir });
  const graph = new ModuleGraph(parser, rootDir);
  const inventory = readUpdateCompatibilityInventory(
    path.join(rootDir, "scripts/lib/update-compat-inventory.json"),
  );
  const recordedOrigins = new Map<string, { module: string; symbol: string }>();
  for (const release of inventory.releases) {
    for (const chunk of release.chunks) {
      for (const { origin } of chunk.exports) {
        recordedOrigins.set(`${origin.module}:${origin.symbol}`, origin);
      }
    }
  }
  const imports: string[] = [];
  const origins = [...recordedOrigins.values()].toSorted((left, right) =>
    `${left.module}:${left.symbol}`.localeCompare(`${right.module}:${right.symbol}`),
  );
  for (const [index, origin] of origins.entries()) {
    // Inline historical implementations consume no current source binding.
    if (isInlineUpdateCompatibilityExport(origin)) {
      continue;
    }
    const sourceFile = path.join(rootDir, origin.module);
    if (graph.names(sourceFile).includes(origin.symbol)) {
      imports.push(
        `import { ${origin.symbol} as __updateCompatibilityConsumer${index} } from ${JSON.stringify(`./${origin.module}`)};`,
      );
      continue;
    }
    const currentOrigin = resolveUpdateCompatibilityOrigin(origin, rootDir, graph);
    if (
      (currentOrigin.module === origin.module && currentOrigin.symbol === origin.symbol) ||
      !graph.names(path.join(rootDir, currentOrigin.module)).includes(currentOrigin.symbol)
    ) {
      throw new Error(
        `Recorded updater binding ${origin.module}:${origin.symbol} is neither a named export nor an imported named binding`,
      );
    }
    imports.push(
      `import { ${currentOrigin.symbol} as __updateCompatibilityConsumer${index} } from ${JSON.stringify(`./${currentOrigin.module}`)};`,
    );
  }
  return imports;
}

function compileBundledPackageConsumers(source: string, filePath: string): string {
  const manifestPath = path.resolve(filePath);
  if (
    manifestPath === path.resolve("package.json") ||
    manifestPath === path.resolve("packages/ai/package.json")
  ) {
    // The bundled SDK imports these runtime externals. Project the real build
    // policy into each shipping manifest; the root config alone has one owner.
    const manifest: {
      dependencies?: Record<string, string>;
    } = JSON.parse(source);
    const neverBundle = aiBuildConfig.deps?.neverBundle;
    if (typeof neverBundle !== "function") {
      throw new Error("Expected the AI build's externalization callback.");
    }
    const imports = Object.keys(manifest.dependencies ?? {})
      .filter((dependency) => neverBundle(dependency, undefined, false))
      .map((dependency) => `import ${JSON.stringify(dependency)};`);
    if (manifestPath === path.resolve("package.json")) {
      imports.push(...compileUpdateCompatibilityConsumers(path.dirname(manifestPath)));
    }
    return imports.join("\n");
  }
  // JSON has no import graph in Knip unless a compiler supplies one.
  return "";
}

function bundledPluginWorkspace(extraEntries: readonly string[] = []) {
  return {
    entry: [...bundledPluginEntries, ...extraEntries],
    project: ["**/*.{js,jsx,mjs,ts,tsx}!"],
    ignoreDependencies: bundledPluginIgnoredRuntimeDependencies,
  } as const;
}

// These files are test infrastructure, so their exports are intentionally
// available to tests without becoming part of the production dead-code scan.
const ignoredTestSupportFiles = [
  "**/__tests__/**",
  "**/test/**",
  "src/test-utils/**",
  "**/test-helpers/**",
  "**/test-fixtures/**",
  "**/test-support/**",
  "**/test-*.ts",
  "**/vitest*.{ts,mjs}",
  "**/*test-helpers.ts",
  "**/*test-fixtures.ts",
  "**/*test-harness.ts",
  "**/*test-utils.ts",
  "**/*test-support.ts",
  "**/*.test-loader.ts",
  "**/*.live-helpers.ts",
  "**/*.live-probe-helpers.ts",
  "**/*test-shared.ts",
  "**/*mocks.ts",
  "**/*.e2e-mocks.ts",
  "**/*.e2e-*.ts",
  "**/*.fixture-test-support.ts",
  "**/*.harness.ts",
  "**/*.job-fixtures.ts",
  "**/*.mock-harness.ts",
  "**/*.menu-test-support.ts",
  "**/*.suite-helpers.ts",
  "**/*.test-setup.ts",
  "**/job-fixtures.ts",
  "**/*test-mocks.ts",
  "**/*test-runtime*.ts",
  "**/*.mock-setup.ts",
  "**/*.cases.ts",
  "**/*.e2e-harness.ts",
  "**/*.fixture.ts",
  "**/*.fixtures.ts",
  "**/*.mocks.ts",
  "**/*.mocks.shared.ts",
  "**/*.route-test-support.ts",
  "**/*.shared-test.ts",
  "**/*.suite.ts",
  "**/*.test-runtime.ts",
  "**/*.testkit.ts",
  "**/*.test-fixtures.ts",
  "**/*.test-harness.ts",
  "**/*.test-helper.ts",
  "**/*.test-helpers.ts",
  "**/*.test-mocks.ts",
  "**/*.test-utils.ts",
  "test/helpers/live-image-probe.ts",
  // Legacy test-only owners whose filenames predate the test-support convention.
  "src/plugins/contracts/host-hook-fixture.ts",
  "src/plugins/contracts/tts-contract-suites.ts",
] as const;

const config = {
  compilers: {
    yml: compileWorkflowConsumers,
    sh: compileShellConsumers,
    mjs: compileDynamicMjsConsumers,
    json: compileBundledPackageConsumers,
  },
  ignoreFiles: [
    // Production mode excludes dev/maintainer executables. The full-tree
    // companion config removes this exclusion and audits them as script roots.
    "scripts/**",
    "dist/**",
    "packages/*/dist/**",
    // Declaration companions describe executable JavaScript modules; they are not standalone roots.
    "scripts/**/*.d.{mts,ts}",
    // MCP compatibility tests launch these subprocess fixtures by path; the full-tree scan owns them.
    "extensions/browser/src/browser/chrome-mcp.v1-peer.fixture.mjs",
    "extensions/qa-lab/src/suite-runtime-agent-tools.v1-peer.fixture.mjs",
    // The Telegram context test loads this Worker by URL; the full-tree test scan owns it.
    bundledPluginFile("telegram", "src/telegram-ingress-worker.context.test-support.mjs"),
    "**/live-*.ts",
    // This worker-thread proof entry is loaded from its test with new URL(),
    // which Knip cannot discover as a static import.
    "src/worker/repro-worker-connection-closing-window.ts",
    // Dormant host half of the durable cross-store source fence. Its real
    // broker tests are the only importer until GitHub publication, session titles,
    // or worktree finalization adopt it; drop this entry with that first caller.
    "src/infra/sqlite-source-fence-admission.ts",
    "src/shared/text/assistant-visible-text.ts",
    bundledPluginFile("telegram", "src/draft-chunking.ts"),
  ],
  // Knip's `ignoreFiles` only suppresses unused-file findings. Test helpers
  // belong in `ignore` so they do not inflate unused-export/type findings.
  ignore: [
    "dist/**",
    "packages/*/dist/**",
    "**/.boundary-stubs/**",
    ...ignoredTestSupportFiles.map((pattern) => pattern.replace(/\.ts$/u, ".{ts,tsx}")),
  ],
  // Script exports are checked with every script as an entry and entry-export
  // reporting enabled. Suppress them only in this application-production scan.
  ignoreIssues: {
    // Direct release-checkout and global-package boundary tests consume these helpers;
    // the full-tree scan still audits their exports against those consumers.
    "src/cli/update-cli/update-command-git.ts": ["exports"],
    // These in-module helpers are direct seams in checkpoint.test.ts and
    // package-release-retention.test.ts. The full-tree scan verifies those consumers.
    "src/agents/sessions/compaction/checkpoint.ts": ["exports"],
    "src/infra/package-release-retention.ts": ["exports"],
    "src/infra/package-release-slot.ts": ["exports"],
    // P3-6c.1 stages manifest write/archive and typed replacement outcomes for P3-6c.2.
    // Remove these production-only exceptions when the offline port caller lands;
    // the full-tree audit still checks all exports against their boundary tests.
    "src/infra/database-port-recovery.ts": ["exports"],
    "src/infra/sqlite-snapshot.ts": ["exports"],
    "scripts/**": ["exports", "nsExports", "types", "nsTypes", "enumMembers", "namespaceMembers"],
    // Physical facts are available before state maintenance starts using them.
    // The full-tree test-aware scan still audits their boundary-test consumers.
    "src/infra/database-engine/physical-facts.ts": ["exports"],
    // Focused config-migration and exec-approval tests exercise these semantic owners directly;
    // the full-tree scan still audits both consumer contracts.
    "src/commands/doctor/shared/context-engine-plugin-id-selector.ts": ["exports"],
    "src/gateway/worker-environments/worker-exec-approval.ts": ["exports"],
    // The full-tree companion config makes tests entrypoints; these contracts
    // are intentionally test-only in the production graph.
    // Native-command tests exercise requester authorization and cancellation at this runtime gate.
    "src/auto-reply/reply/request-native-subagent.ts": ["exports"],
    // Scheduled-command tests exercise registry replacement and persisted-job validation at the owner.
    "src/gateway/plugin-command-scheduled-run.ts": ["exports"],
    // Cron regression fixtures reset the process-wide provider backoff between cases.
    "src/cron/service/provider-backoff.ts": ["exports"],
    // Session-state tests seed explicit watch cursors directly; spawns seed them in production.
    "src/sessions/session-state-events.ts": ["exports"],
    // Cookie and plugin-route tests exercise the authorization step directly.
    "src/gateway/http-auth-plugin-cookie.ts": ["exports"],
    // Post-ready release tests drive the lean deferral clock with these bounds.
    "src/gateway/server-post-ready-release.ts": ["exports"],
    // Launcher rollback tests age the trial record against this budget.
    "src/update/launcher.ts": ["exports"],
    // Session and cron state type this slot through `import(...)` type queries.
    "src/cron/service/timer-execution-timeout.ts": ["types"],
    // Restart-resume custody boundary tests exercise selection and persisted late-bracket scans directly.
    "src/gateway/session-restart-resume-custody.ts": ["exports"],
    // Diagnostic fixtures reset owner-private state; the full-tree audit checks these consumers.
    "src/logging/diagnostic-memory.ts": ["exports"],
    "src/logging/diagnostic-phase.ts": ["exports"],
    "src/logging/diagnostic-run-activity.ts": ["exports"],
    "src/logging/diagnostic-runtime.ts": ["exports"],
    "src/logging/diagnostic-session-recovery-coordinator.ts": ["exports"],
    "src/logging/diagnostic-session-state.ts": ["exports"],
    "src/logging/diagnostic-stability.ts": ["exports"],
    "src/boards/board-notices.ts": ["exports"],
    "src/boards/board-store.ts": ["exports"],
    "src/gateway/board-view-ticket.ts": ["exports"],
    // Focused startup tests consume this explicit seam; production imports only the bootstrap.
    "src/gateway/server-startup-bootstrap.ts": ["exports"],
    // Registry facades retain direct registration/reset compatibility seams used by focused
    // tests; the full-tree scan still audits every named export against those consumers.
    "src/agents/harness/registry.ts": ["exports"],
    // Focused outbox tests seed and recover rows through these kernels; production
    // reaches them only through the agent database worker's command dispatcher.
    "src/agents/harness/context-engine-turn-outbox.kernel.worker.ts": ["exports"],
    // Runtime reason values are exported now so protocol schemas can derive from one tuple later.
    "src/agents/failover/signal.ts": ["exports"],
    "src/context-engine/registry.ts": ["exports", "types"],
    "src/plugins/interactive-registry.ts": ["exports"],
    "src/plugins/memory-state.ts": ["exports", "types"],
    "src/plugins/session-discussion-registry.ts": ["exports"],
    // Focused Control UI tests consume these explicit state-machine seams;
    // production uses them through their owning module/controller.
    "ui/src/pages/chat/chat-state-refresh.{ts,tsx}": ["exports"],
    "ui/src/pages/chat/composer-persistence.{ts,tsx}": ["exports"],
    // Focused link tests build the resolver directly; production reaches it through projectSubagentStatus.
    "ui/src/pages/chat/chat-subagent-wait.ts": ["exports"],
    // The presentation fixture and focused UI tests consume these seams;
    // the full-tree companion scan continues to audit their actual consumers.
    "ui/src/components/terminal/terminal-panel.ts": ["types"],
    "ui/src/pages/chat/components/chat-attachment-card-solid.tsx": ["exports"],
    "ui/src/pages/chat/components/chat-camera-capture.tsx": ["types"],
    "ui/src/pages/chat/components/chat-ci-automation-control.tsx": ["types"],
    "ui/src/pages/chat/components/chat-ci-details.tsx": ["types"],
    "ui/src/pages/chat/components/chat-clawhub-card.tsx": ["exports"],
    "ui/src/pages/chat/components/chat-details.tsx": ["types"],
    "ui/src/pages/chat/components/chat-question-card{,-view}.{ts,tsx}": ["types"],
    "ui/src/pages/chat/components/chat-skill-learned-notice.tsx": ["exports"],
    "ui/src/pages/chat/components/chat-svg-attachment.tsx": ["exports"],
    "ui/src/pages/chat/components/chat-summary-automations.tsx": ["types"],
    "ui/src/pages/chat/components/chat-tool-output{,-view}.{ts,tsx}": ["exports"],
    "ui/src/pages/chat/components/session-diff-panel.tsx": ["exports"],
    "ui/src/pages/model-providers/data.ts": ["exports"],
    "ui/src/pages/plugins/credential-editor.tsx": ["types"],
    "ui/src/pages/plugins/skill-preview.tsx": ["exports"],
    // Focused media tests consume these explicit seams; production uses the helpers in-module.
    "src/agents/embedded-agent-subscribe.handlers.lifecycle.ts": ["exports"],
    "src/gateway/server-methods/chat-webchat-media.ts": ["exports"],
    // Continuation and delivery owner tests import these explicit seams. The
    // all-exports companion config still audits each named consumer.
    "extensions/codex/src/app-server/dynamic-tools.ts": ["exports"],
    "extensions/diagnostics-otel/src/continuation-tracer-adapter.ts": ["exports"],
    "src/agents/embedded-agent-runner/compact-reasons.ts": ["exports", "types"],
    "src/agents/subagents/registry/subagent-run-liveness.ts": ["exports"],
    "src/agents/subagents/registry/subagent-session-cleanup.ts": ["exports"],
    "src/agents/subagents/spawn/subagent-spawn.ts": ["types"],
    "src/agents/subagent-traceparent-handoff.ts": ["exports"],
    "src/agents/tools/request-compaction-tool.ts": ["exports"],
    "src/auto-reply/continuation/context-pressure.ts": ["exports", "types"],
    "src/auto-reply/continuation/delegate-dispatch-hedge.ts": ["exports"],
    "src/auto-reply/continuation/delegate-dispatch-recovery.ts": ["exports"],
    "src/auto-reply/continuation/delegate-dispatch.ts": ["exports"],
    "src/auto-reply/continuation/delegate-flow-store.ts": ["exports"],
    "src/auto-reply/continuation/delegate-store-post-compaction.ts": ["exports"],
    "src/auto-reply/continuation/delegate-store.ts": ["exports"],
    "src/auto-reply/continuation/delegate-turn-admission.ts": ["exports"],
    "src/auto-reply/continuation/signal.ts": ["exports"],
    "src/auto-reply/continuation/state.ts": ["exports"],
    "src/auto-reply/continuation/work-dispatch.ts": ["exports"],
    "src/auto-reply/continuation/work-terminal-notice.ts": ["exports"],
    "src/auto-reply/reply/agent-runner-fallback-candidate.ts": ["exports"],
    "src/auto-reply/reply/agent-runner-post-compaction-release.ts": ["exports"],
    "src/auto-reply/reply/no-op-rearm-guard.ts": ["exports", "types"],
    "src/auto-reply/reply/post-compaction-delegate-delivery.ts": ["types"],
    "src/auto-reply/reply/post-compaction-delegate-dispatch.ts": ["exports", "types"],
    "src/auto-reply/reply/run-provenance.ts": ["exports"],
    "src/auto-reply/reply/session-system-events.ts": ["exports"],
    "src/commands/status.command-report-data.ts": ["exports"],
    "src/infra/continuation-tracer.ts": ["exports", "types"],
    "src/infra/diagnostic-trace-context.ts": ["exports"],
    "src/infra/session-delivery-queue-storage.ts": ["exports"],
    "src/process/command-queue-waiters.ts": ["exports"],
    "src/status/status-text.ts": ["exports"],

    // Greeting cache/fact contracts (hash, alert text, store shapes) are
    // asserted by the focused greeting unit tests, not by another prod module.
    "src/system-agent/greeting.ts": ["exports", "types"],
    // Focused tests consume these diagnostic/test seams; production code uses
    // the surrounding runtime helpers rather than importing the exports.
    "extensions/signal/src/setup-core.ts": ["exports"],
    // Focused CLI tests exercise plan construction through this explicit test seam.
    "extensions/onepassword/src/secret-ref-cli.ts": ["exports"],
    // Mirror config parsing, redaction mapping, cap fitting, and the runner are
    // asserted by the focused Beam mirror tests; production wires only the service.
    "extensions/beam/src/mirror.ts": ["exports", "types"],
    // Knowledge's focused tests assert response budgets, link parsing, keyword
    // expressions, flush request IDs, descriptor paths, memory-index pinning and
    // labels, compact search limits and the worker operation table through these
    // seams; production reaches them through service handlers and the prompt hook.
    "extensions/knowledge/src/connections.ts": ["exports"],
    "extensions/knowledge/src/ingestion-contract.ts": ["exports", "types"],
    "extensions/knowledge/src/inspection.ts": ["exports"],
    "extensions/knowledge/src/markdown-links.ts": ["exports"],
    "extensions/knowledge/src/memory-index-hook.ts": ["exports"],
    "extensions/knowledge/src/memory-index.ts": ["exports"],
    "extensions/knowledge/src/retrieval.ts": ["exports"],
    "extensions/knowledge/src/search-detail.ts": ["exports"],
    "extensions/knowledge/src/service.ts": ["exports"],
    "extensions/knowledge/src/source-descriptors.ts": ["exports"],
    "extensions/knowledge/src/storage-host.ts": ["exports"],
    "src/infra/heartbeat-wake.ts": ["exports"],
    // Lazy loaders import these modules opaquely (media-understanding runner, config model
    // validation), which Knip counts as using every export until a bare namespace reference
    // disables that shortcut: plugin-test-runtime's isolated-completion fixture passes these
    // namespaces to vi.spyOn. Plain unused exports stay reported here; the full-tree scan
    // still audits every export against its test consumers.
    "src/agents/model-auth.ts": ["nsExports"],
    "src/agents/model-auth-runtime.ts": ["nsExports"],
    "src/agents/model-auth-runtime-shared.ts": ["nsExports"],
    "src/agents/prepared-model-runtime.ts": ["nsExports"],
    // OpenClaw ID focused tests drive retry timers, mailbox handling, tunnel supervision and
    // browser key seams through these exports; the full-tree scan still audits those tests.
    "src/gateway/openclaw-id/mailbox-reader.ts": ["exports"],
    "src/gateway/openclaw-id/publication-retry.ts": ["exports"],
    "src/gateway/openclaw-id/tunnel-connections.ts": ["exports"],
    "src/gateway/openclaw-id/tunnel-principal.ts": ["types"],
    "src/gateway/openclaw-id/tunnel-runtime.ts": ["exports"],
    "src/gateway/openclaw-id/tunnel-supervisor.ts": ["exports", "types"],
  },
  workspaces: {
    ".": {
      ignoreDependencies: [
        "@openclaw/*",
        // Cloudflare template dependency: declared in scripts/cloudflare/package.json
        // (isolated deploy tooling), not in the root manifest.
        "@cloudflare/containers",
        // Docker packaging stages @openclaw/ai without nested dependencies after
        // verifying the root owns its exact runtime dependency versions.
        "@mistralai/mistralai",
        "openai",
        "cross-spawn",
        "file-type",
        // Loaded via createRequire in src/agents/utils/syntax-highlight.ts because its
        // d.ts force-includes lib.dom; knip cannot see the dynamic require.
        "highlight.js",
        // Solid plugin builds createRequire the compiler from the plugin author's package.json;
        // the host never resolves or ships it (docs/plugins/feature-plugins.md).
        "@solidjs/compiler",
        // Canvas bundling resolves these from extensions/canvas/package.json.
        "@solidjs/web",
        "solid-js",
        "playwright-core",
        "partial-json",
        // Performance measurement resolves Tokenjuice from extensions/tokenjuice/package.json.
        "tokenjuice",
        // The bundled AI runtime loads Bun proxy support through a computed import.
        "proxy-from-env",
        // The native Canvas bundle falls back without optional Markdown support.
        "sqlite-vec",
        "tree-sitter-bash",
        ...rootToolingAndWorkspaceDependencies,
        ...rootBundledPluginRuntimeDependencies,
      ],
      // Platform tools, installed CLIs, and shell builtins used by scripts and boundary tests.
      ignoreBinaries: [
        // Workspace benchmarks inspect and synchronize native btrfs fixtures.
        "btrfs",
        // doctor-sqlite-inspection.mjs compiles its native read counter with the host compiler.
        "cc",
        // worktree-preservation-measure.ts sets its btrfs fixtures to no-copy-on-write.
        "chattr",
        "ffmpeg",
        // sqlite-snapshot-retirement.mts inspects its btrfs fixture with this host tool.
        "filefrag",
        // shutdown-loaded-measure.ts uses the host fio utility for disk pressure.
        "fio",
        "lsattr",
        "mint",
        // Muse E2E setup installs this CLI outside npm (scripts/e2e/lib/muse-runtime/setup.sh).
        "muse",
        "ngrok",
        "open",
        "openclaw",
        // The release-update upgrade-survivor scenario mints its registry TLS certificate with it.
        "openssl",
        // Native checkpoint measurements run their synthetic guest through the host engine.
        "podman",
        "sleep",
        // usage-refresh-stats-measure.ts inspects benchmark fixtures with the host SQLite CLI.
        "sqlite3",
        "swiftlint",
        // The Windows session-source benchmark terminates its own child process tree.
        "taskkill.exe",
        "uptime",
        "xcrun",
      ],
      // napi generates these optional platform artifacts; pnpm build:iroh builds only the host.
      ignoreUnresolved: [/^\.\/iroh-node\.[a-z0-9-]+\.node$/, "./iroh-node.wasi.cjs"],
      // The stylelint config lives under config/, not a root default path.
      stylelint: { config: ["config/stylelint.config.mjs"] },
      // Maintained commands select these opt-in Vitest configs outside
      // the default root patterns. Config ownership keeps their defaults live.
      vitest: {
        config: [
          "vitest.config.{js,mjs,ts,cjs,mts,cts}",
          "vitest.{workspace,projects}.{js,mjs,ts,cjs,mts,cts,json}",
          "scripts/control-ui-parity/vitest.config.ts",
          "scripts/control-ui-retention/vitest.config.ts",
          "test/vitest.codex-worker-authority.config.ts",
        ],
      },
      project: [
        ".github/actions/**/*.{js,mjs,cjs,ts,mts,cts}!",
        "apps/**/*.{js,mjs,cjs,ts,mts,cts}!",
        // The full-tree scan follows the installer workflows; their verifier is not shipped.
        "apps/linux/tests/windows_installer_smoke.mjs",
        "config/**/*.{ts,mts,cts}!",
        "config/knip-dynamic-consumers.mjs!",
        "config/knip-vite-consumers.mjs!",
        "docs/**/*.js!",
        "security/**/*.{js,mjs,cjs,ts,mts,cts}!",
        "skills/**/*.{js,mjs,cjs,ts,mts,cts}!",
        "src/**/*.ts!",
        "scripts/**/*.{js,mjs,cjs,ts,mts,cts}!",
        "test/**/*.{js,mjs,cjs,ts,mts,cts}!",
        "*.config.{js,mjs,cjs,ts,mts,cts}!",
        "*.mjs!",
      ],
      entry: ["package.json!", ...rootEntries],
    },
    "examples/ai-chat": {
      entry: ["index.mjs!"],
      project: ["**/*.{js,mjs,cjs,ts,mts,cts}!"],
    },
    "examples/inline-incident": {
      entry: ["index.ts!", "control-ui.ts!"],
      project: ["**/*.{js,mjs,cjs,ts,mts,cts}!"],
    },
    "qa/convex-credential-broker": {
      // Convex discovers these registered functions and schemas by filename.
      entry: ["convex/credentials.ts!", "convex/crons.ts!", "convex/http.ts!", "convex/schema.ts!"],
      // This intentionally standalone package is not linked into the pnpm workspace.
      ignoreBinaries: ["convex"],
      project: ["convex/**/*.ts!"],
    },
    ui: {
      entry: [
        // The standalone proof-video skill imports this developer API by path.
        "src/test-helpers/proof-video.ts!",
        "index.html!",
        "src/main.{ts,tsx}!",
        // The generated foreign-locale modules import this factory by absolute path.
        "src/i18n/lib/lazy-catalog.ts!",
        "src/lib/browser-redact.{ts,tsx}!",
        "vite.config.ts!",
        "vitest*.ts!",
        // The standalone Solid compiler smoke is not a production import.
        "src/solid-smoke/solid-smoke.tsx!",
        // Solid presentation primitives and the chat render lifecycle land
        // before their page and chat consumers; drop each entry with its first production importer.
        "src/components/solid/*.tsx!",
        "!src/components/solid/*.test.tsx!",
        "src/components/icon-data*.ts!",
        "src/app/shell-layout-traits-solid.tsx!",
        "src/pages/chat/solid-render-lifecycle.ts!",
      ],
      // Workboard lazy-loads Three.js at runtime; Knip's dependency pass misses it.
      ignoreDependencies: ["three"],
      project: ["src/**/*.{ts,tsx}!"],
    },
    "packages/ai": {
      // Computed to preserve the browser build boundary.
      ignoreDependencies: ["proxy-from-env"],
      // Mirror the published export map so knip sees every dist entry point.
      entry: [
        // The JSON compiler models the shared build's external runtime consumers.
        "package.json!",
        "src/index.ts!",
        "src/provider-types.ts!",
        "src/providers.ts!",
        "src/types.ts!",
        "src/validation.ts!",
        "src/utils/diagnostics.ts!",
        "src/utils/event-stream.ts!",
        "src/internal/*.ts!",
      ],
      project: ["src/**/*.ts!"],
    },
    "packages/sdk": workspacePackage("sdk"),
    "packages/agent-core": {
      entry: [
        "src/index.ts!",
        "src/agent.ts!",
        "src/agent-loop.ts!",
        "src/llm.ts!",
        "src/runtime-deps.ts!",
        "src/validation.ts!",
        "src/types.ts!",
        "src/harness/messages.ts!",
        "src/harness/env/kill-tree.ts!",
        "src/harness/prompt-template-arguments.ts!",
        "src/harness/utils/truncate.ts!",
      ],
      project: ["src/**/*.ts!"],
    },
    "packages/gateway-client": workspacePackage("gateway-client"),
    "packages/gateway-protocol": workspacePackage("gateway-protocol"),
    "packages/model-catalog-core": workspacePackage("model-catalog-core"),
    "packages/normalization-core": workspacePackage("normalization-core", [
      // extensions/qa-lab/web/vite.config.ts aliases error-runtime to this private browser implementation.
      "src/browser-error-runtime.ts!",
    ]),
    "packages/net-policy": workspacePackage("net-policy"),
    "packages/markdown-core": workspacePackage("markdown-core"),
    "packages/media-core": workspacePackage("media-core"),
    "packages/mermaid-renderer": {
      // Vite selects the native adapter and classic compiler by file path, not imports.
      entry: ["src/renderer.ts!", "src/native.ts!", "src/pele.min.ts!"],
      project: ["src/**/*.ts!"],
    },
    "packages/acp-core": workspacePackage("acp-core"),
    "packages/terminal-core": workspacePackage("terminal-core"),
    "packages/retry": workspacePackage("retry"),
    "packages/worker-runtime": workspacePackage("worker-runtime"),
    "packages/media-generation-core": workspacePackage("media-generation-core"),
    "packages/media-understanding-common": workspacePackage("media-understanding-common"),
    "packages/memory-host-sdk": {
      entry: ["src/*.ts!", "src/host/embeddings.types.ts!"],
      project: ["src/**/*.ts!"],
    },
    "packages/*": {
      entry: ["index.js!", "scripts/postinstall.js!"],
      project: ["index.js!", "scripts/**/*.js!"],
    },
    [`${BUNDLED_PLUGIN_ROOT_DIR}/abliteration`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/amazon-bedrock-mantle`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/amazon-bedrock`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/anthropic`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/anthropic-vertex`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/acpx`]: bundledPluginWorkspace([
      // Spawned by the real-process elicitation regression through CODEX_PATH.
      "test/fixtures/codex-app-server.mjs!",
    ]),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/azure-speech`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/beam`]: bundledPluginWorkspace([
      // Invoked by the plugin's release packaging hook.
      "scripts/package-cleaners.mjs!",
    ]),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/browser`]: bundledPluginWorkspace([
      // Core and plugin-SDK facades resolve these shipped Browser surfaces by basename.
      "browser-control-auth.ts!",
      "browser-config.ts!",
      "browser-doctor.ts!",
      "browser-maintenance.ts!",
      "browser-profiles.ts!",
      // Built by tsdown as the native messaging executable; Chrome launches it by path.
      "native-host-entry.ts!",
      "relay-daemon-entry.ts!",
      // Chrome manifest/package scripts load these without TypeScript imports.
      "chrome-extension/background.js!",
      "chrome-extension/options.js!",
      "chrome-extension/popup.js!",
      "scripts/copy-chrome-extension.mjs!",
      // The opt-in browser benchmark is documented and invoked directly by path.
      "scripts/bench-lightweight.ts!",
    ]),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/canvas`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/cloudflare-ai-gateway`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/chutes`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/clawrouter`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/code-mode-quickjs`]: bundledPluginWorkspace([
      // The source header documents this opt-in engine attribution probe by path.
      "bench/engine-attribution.ts!",
    ]),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/cohere`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/comfy`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/copilot`]: bundledPluginWorkspace([
      // The plugin README invokes this benchmark and its NODE_OPTIONS preload by path.
      "test/bench-attempt-transcript-journal.ts!",
      "test/journal-allocation-probe.mjs!",
    ]),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/copilot-proxy`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/crabbox`]: bundledPluginWorkspace([
      "scripts/capture-runtime-transfer-setup.mjs!",
      // crabbox-apps/SKILL.md has agents run this bundled script by path.
      "skills/crabbox-apps/scripts/direct-portal.mjs!",
    ]),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/codex`]: bundledPluginWorkspace([
      // Provider runtime and harness surfaces are reached through plugin
      // registration contracts rather than static imports from the entrypoint.
      "harness.ts!",
      "media-understanding-provider.ts!",
      // The validator generator compiles this schema owner into checked-in production modules.
      "src/app-server/protocol-validator-schemas.ts!",
    ]),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/deepgram`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/deepinfra`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/discord`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/diffs`]: bundledPluginWorkspace([
      // scripts/build-diffs-viewer-runtime.mts bundles this browser entry.
      "src/viewer-client.ts!",
    ]),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/elevenlabs`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/featherless`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/fal`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/fireworks`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/google`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/huggingface`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/github-copilot`]: bundledPluginWorkspace([
      // Auth, replay, token, and stream helpers are runtime-owned provider
      // surfaces consumed through plugin hooks and dynamic imports.
      "connection-bound-ids.ts!",
      "login.ts!",
      "stream.ts!",
      "token.ts!",
    ]),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/kilocode`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/kimi-coding`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/knowledge`]: {
      ...bundledPluginWorkspace([
        // knowledge-source-ingest/SKILL.md has agents run these bundled scripts by path.
        "skills/knowledge-source-ingest/scripts/chat-transcript.mjs!",
        "skills/knowledge-source-ingest/scripts/discrawl-normalize.mjs!",
        "skills/knowledge-source-ingest/scripts/gmail-normalize.mjs!",
        "skills/knowledge-source-ingest/scripts/gmail-read.mjs!",
        "skills/knowledge-source-ingest/scripts/notion-read-normalize.mjs!",
        "skills/knowledge-source-ingest/scripts/slack-read-normalize.mjs!",
        "skills/knowledge-source-ingest/scripts/source-manifest.mjs!",
        // skill-packaging.test.ts runs this skill-reference generator with --check.
        "scripts/sync-skill-references.mjs",
      ]),
      // discrawl-normalize.mjs reads the user's own Discord archive through the discrawl CLI, and
      // gmail-read.mjs reads Gmail through the Composio CLI.
      ignoreBinaries: ["composio", "discrawl"],
    },
    [`${BUNDLED_PLUGIN_ROOT_DIR}/matrix`]: bundledPluginWorkspace([
      // The monitor lazy-loads outbound behavior on inbound-only processes.
      "src/matrix/send.ts!",
    ]),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/microsoft`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/memory-core`]: bundledPluginWorkspace([
      // The subprocess boundary tests spawn these fixtures by computed URL.
      "src/memory/fixtures/manager-search-knn-child.fixture.mjs!",
      "src/memory/fixtures/manager-search-knn-parent.test-support.ts!",
    ]),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/memory-lancedb`]: {
      ...bundledPluginWorkspace(),
      // LanceDB declares Arrow as a peer; the plugin provides it for runtime table values.
      ignoreDependencies: [...bundledPluginIgnoredRuntimeDependencies, "apache-arrow"],
    },
    [`${BUNDLED_PLUGIN_ROOT_DIR}/microsoft-foundry`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/migrate-claude`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/migrate-hermes`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/minimax`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/mistral`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/moonshot`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/mxc`]: bundledPluginWorkspace([
      // Copied to dist and spawned by the MXC backend.
      "src/mxc-spawn-launcher.mjs!",
    ]),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/nvidia`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/openai`]: {
      ...bundledPluginWorkspace([
        // OpenAI exposes provider, OAuth, overlay, media, usage, and realtime
        // contracts to runtime/plugin integration paths that Knip cannot trace.
        "embedding-batch.ts!",
        "media-understanding-provider.ts!",
        "model-route-contract.ts!",
        "native-web-search.ts!",
        "openai-chatgpt-oauth-flow.runtime.ts!",
        "openai-chatgpt-oauth.runtime.ts!",
        "openai-chatgpt-provider.runtime.ts!",
        "openai-provider.ts!",
        "prompt-overlay.ts!",
        "realtime-provider-shared.ts!",
        "tts.ts!",
        "usage.ts!",
      ]),
      // Werift loads the packaged binary codec through its runtime dependency graph.
      ignoreDependencies: [...bundledPluginIgnoredRuntimeDependencies, "@shinyoshiaki/binary-data"],
    },
    [`${BUNDLED_PLUGIN_ROOT_DIR}/onepassword`]: bundledPluginWorkspace([
      // Shipped resolver child process declared as a static plugin artifact.
      "onepassword-secret-ref-resolver.js!",
    ]),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/opencode`]: bundledPluginWorkspace([
      // Session catalog and provider helpers are plugin-owned runtime surfaces.
      "media-understanding-provider.ts!",
      "provider-catalog.ts!",
      "session-catalog-plugin.ts!",
    ]),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/opencode-go`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/openrouter`]: bundledPluginWorkspace([
      // OAuth, model, and media provider helpers are runtime/plugin surfaces.
      "image-generation-provider.ts!",
      "media-understanding-provider.ts!",
      "models.ts!",
      "oauth.ts!",
    ]),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/pixverse`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/qianfan`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/qwen`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/qa-lab`]: bundledPluginWorkspace([
      // The private QA Gateway package profile builds this entry by path.
      "gateway-entry.ts!",
      // Core loads the CLI facade by basename; QA Lab also owns a nested Vite app.
      "cli.ts!",
      "web/index.html!",
      "web/src/app.ts!",
      "web/src/main.ts!",
      "web/vite.config.ts!",
      // Imported directly from the GitHub Actions smoke-plan script.
      "src/ci-smoke-plan.ts!",
      // Imported directly from the GitHub Actions evidence workflow.
      "src/profile-evidence-sharding.ts!",
    ]),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/senseaudio`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/slack`]: {
      ...bundledPluginWorkspace([
        // The vendor integrity test executes this verifier by path.
        "scripts/verify-official-skills.mjs!",
      ]),
      // @slack/bolt loads Socket Mode, whose Undici 7 peer must be provided by the plugin.
      ignoreDependencies: [...bundledPluginIgnoredRuntimeDependencies, "undici"],
    },
    [`${BUNDLED_PLUGIN_ROOT_DIR}/tavily`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/tencent`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/vllm`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/vault`]: bundledPluginWorkspace([
      // Shipped resolver child process declared as a static plugin artifact.
      "vault-secret-ref-resolver.js!",
    ]),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/voyage`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/whatsapp`]: {
      ...bundledPluginWorkspace(),
      // Baileys loads its optional audio decoder at runtime for supported media.
      ignoreDependencies: [...bundledPluginIgnoredRuntimeDependencies, "audio-decode"],
    },
    [`${BUNDLED_PLUGIN_ROOT_DIR}/xiaomi`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/xai`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/llama-cpp`]: {
      entry: bundledPluginEntries,
      project: ["**/*.{js,mjs,ts,tsx}!"],
      ignoreDependencies: bundledPluginIgnoredRuntimeDependencies,
    },
    [`${BUNDLED_PLUGIN_ROOT_DIR}/lmstudio`]: bundledPluginWorkspace(),
    [`${BUNDLED_PLUGIN_ROOT_DIR}/reef`]: {
      // Reef vendors its wire protocol under protocol/, which owns the noble
      // crypto dependencies. The protocol barrel is the vendored library's
      // public surface, so its exports are intentional even where the channel
      // consumes only a subset.
      entry: [...bundledPluginEntries, "protocol/index.ts!"],
      project: ["**/*.{js,mjs,ts,tsx}!"],
      ignoreDependencies: bundledPluginIgnoredRuntimeDependencies,
    },
    [`${BUNDLED_PLUGIN_ROOT_DIR}/*`]: {
      // Bundled plugins often load their public surface via string specifiers in
      // `index.ts` contracts, so Knip needs these convention-based entry files.
      entry: bundledPluginEntries,
      project: ["**/*.{js,mjs,ts,tsx}!"],
      ignoreDependencies: bundledPluginIgnoredRuntimeDependencies,
    },
  },
} as const;

const configuredWorkspaces = new Map(Object.entries(config.workspaces));
// Declared runtime, setup, worker, and browser roots need no static import edge.
// Keep each plugin's remaining files subject to reachability.
const artifactWorkspaces = Object.fromEntries(
  fs
    .globSync(`${BUNDLED_PLUGIN_ROOT_DIR}/*/package.json`)
    .toSorted()
    .flatMap((manifestPath) => {
      const packageJson = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const browserSource = controlUiSource(packageJson);
      const sources = [
        ...(browserSource ? [browserSource] : []),
        ...collectPluginSourceEntries(packageJson),
      ];
      const workspace = path.dirname(manifestPath).replaceAll("\\", "/");
      const settings =
        configuredWorkspaces.get(workspace) ?? config.workspaces[`${BUNDLED_PLUGIN_ROOT_DIR}/*`];
      return [
        [
          workspace,
          { ...settings, entry: [...settings.entry, ...sources.map((source) => `${source}!`)] },
        ],
      ];
    }),
);

export default { ...config, workspaces: { ...config.workspaces, ...artifactWorkspaces } };
