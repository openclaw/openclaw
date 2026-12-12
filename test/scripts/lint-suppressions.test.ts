import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { collectLintDisableDirectives } from "../../scripts/check-lint-disables.mts";
import { createNativeTypeScriptParser } from "../../scripts/lib/native-typescript.mts";
import { expectNoReaddirSyncDuring } from "../../src/test-utils/fs-scan-assertions.js";
import { listGitTrackedFiles, toRepoRelativePath } from "../../src/test-utils/repo-files.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const parser = createNativeTypeScriptParser({ cwd: repoRoot });
afterAll(() => parser.close());
const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const IGNORED_DIRS = new Set([".cache", ".git", "build", "coverage", "dist", "node_modules"]);
const ROOTS = ["src", "extensions", "scripts", "ui"] as const;
// Match the generated-source exclusions in the oxlint handwritten-code ratchets.
const GENERATED_SOURCE_PATH =
  /(?:^|\/)(?:__generated__|generated|[^/]+\.generated|protocol-gen|dist)(?:\/|$)|\.generated\.[^/]+$/u;

type SuppressionEntry = {
  file: string;
  rule: string;
};

let productionCodeFilesCache: string[] | null = null;

function collectFileSuppressions(file: string, source: string): SuppressionEntry[] {
  return collectLintDisableDirectives(source, parser.parseSourceFile(file, source)).flatMap(
    (rules) => rules.map((rule) => ({ file, rule })),
  );
}

function isProductionCodeFile(relativePath: string): boolean {
  return (
    CODE_EXTENSIONS.has(path.extname(relativePath)) &&
    !GENERATED_SOURCE_PATH.test(relativePath) &&
    !path.posix.basename(relativePath).startsWith("__rootdir_boundary_canary__.") &&
    !(relativePath.includes("/test/") || /\.(?:test|spec)\.tsx?$/.test(relativePath))
  );
}

function walkCodeFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return IGNORED_DIRS.has(entry.name) ? [] : walkCodeFiles(fullPath);
    }
    return [toRepoRelativePath(repoRoot, fullPath)];
  });
}

function listSuppressionFiles(): string[] {
  const result = spawnSync(
    "git",
    ["grep", "-z", "-l", "-e", "oxlint-disable", "-e", "eslint-disable", "--", ...ROOTS],
    {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  if (result.status === 1) {
    return [];
  }
  if (result.status !== 0) {
    return listProductionCodeFiles();
  }
  return result.stdout.split("\0").filter(isProductionCodeFile);
}

function listProductionCodeFiles(): string[] {
  return (productionCodeFilesCache ??= (
    listGitTrackedFiles({ repoRoot, pathspecs: ROOTS }) ??
    ROOTS.flatMap((root) => walkCodeFiles(path.join(repoRoot, root)))
  )
    .filter(isProductionCodeFile)
    .toSorted());
}

function summarizeSuppressions(entries: readonly SuppressionEntry[]): string[] {
  const counts = new Map<string, number>();
  for (const { file, rule } of entries) {
    const key = `${file}|${rule}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([key, count]) => `${key}|${count}`).toSorted();
}

const productionLintSuppressions = listSuppressionFiles().flatMap((file) =>
  collectFileSuppressions(file, fs.readFileSync(path.join(repoRoot, file), "utf8")),
);

describe("production lint suppressions", () => {
  it.each([
    ["ui/src/lib/protocol-validators.generated/approvals.js", false],
    ["src/schema.generated.ts", false],
    ["src/__generated__/schema.ts", false],
    ["src/generated/schema.ts", false],
    ["extensions/demo/protocol-gen/schema.ts", false],
    ["extensions/demo/dist/index.js", false],
    ["scripts/generate-schema.ts", true],
    ["ui/src/lib/protocol-validators.generated-reader.ts", true],
    ["src/agents/blobster-renderer.ts", true],
  ])("classifies handwritten suppression scope for %s", (file, handwritten) => {
    expect(isProductionCodeFile(file)).toBe(handwritten);
  });

  it.each([
    [
      "/* oxlint-disable\nno-eval, no-console\n-- documented rationale */",
      ["no-eval", "no-console"],
    ],
    ["/* oxlint-disable eslint/no-alert, no-debugger */", ["eslint/no-alert", "no-debugger"]],
    ["/* oxlint-disable - reason */", []],
  ] as const)("keeps companion rules visible in %s", (source, rules) => {
    const file = "src/example.ts";
    expect(collectFileSuppressions(file, source)).toEqual(rules.map((rule) => ({ file, rule })));
  });

  it("lists production files from git without walking source roots", () => {
    expectNoReaddirSyncDuring(() => {
      const files = listProductionCodeFiles();

      expect(files.length).toBeGreaterThan(0);
      expect(files.some((file) => file.endsWith(".test.ts"))).toBe(false);
    });
  });

  it("keeps the intentional production suppression tail on an explicit allowlist", () => {
    expect(summarizeSuppressions(productionLintSuppressions)).toEqual(
      [
        // Indexed scans avoid per-row iterator allocations on frozen catalog snapshots.
        "extensions/anthropic/session-catalog-runtime.ts|typescript/prefer-for-of|1",
        // These callbacks run only in the page and preserve page-thrown message coercion.
        "extensions/browser/src/browser/page-function-runtime.ts|@typescript-eslint/no-base-to-string|1",
        "extensions/browser/src/browser/page-function-runtime.ts|no-eval|2",
        "extensions/browser/src/browser/pw-tools-core.activity.ts|unicorn/prefer-dom-node-text-content|1",
        "extensions/codex/session-history-worker-runtime.ts|no-warning-comments|1",
        "extensions/codex/src/app-server/run-attempt-turn-request.ts|preserve-caught-error|1",
        // Persisted research receipts omit undefined fields exactly as JSON encoding does.
        "extensions/deep-research/src/job-state.ts|unicorn/prefer-structured-clone|1",
        "extensions/diffs/src/viewer-client.ts|eslint/no-underscore-dangle|1",
        // Markdown rendering sorts fresh private arrays without copying them again.
        "extensions/discord/src/markdown.ts|unicorn/no-array-sort|2",
        "extensions/discord/src/outbound-adapter.test-harness.ts|typescript/no-unnecessary-type-parameters|1",
        // Ranking sorts private intermediate arrays; shared page order still uses a copy.
        "extensions/knowledge/src/memory-index.ts|unicorn/no-array-sort|6",
        "extensions/memory-core/src/memory/hybrid.ts|unicorn/no-array-sort|2",
        "extensions/memory-core/src/memory/manager-embedding-ops.ts|unicorn/no-array-fill-with-reference-type|1",
        "extensions/nostr/src/nostr-profile-url-safety.ts|no-warning-comments|1",
        "extensions/qa-lab/src/gateway-child-setup.ts|preserve-caught-error|1",
        // Chronological history reverses only fresh slice results, preserving API response arrays.
        "extensions/slack/src/monitor/message-handler/prepare-dm-history.ts|unicorn/no-array-reverse|1",
        "extensions/slack/src/monitor/provider-support.ts|typescript/no-unnecessary-type-parameters|1",
        "extensions/slack/src/monitor/thread.ts|unicorn/no-array-reverse|1",
        // The renderer sorts only fresh Set-spread/filter arrays, preserving caller-owned entities.
        "extensions/telegram/src/bot/inbound-text-entities.ts|unicorn/no-array-sort|3",
        // Thread assembly orders fresh Map-spread arrays without mutating posts or caller inputs.
        "extensions/x/src/thread.ts|unicorn/no-array-reverse|1",
        "extensions/x/src/thread.ts|unicorn/no-array-sort|2",
        // The memory census attributes RSS only to the pinned Playwright browser's child tree.
        "scripts/bench-control-ui-engines.ts|no-underscore-dangle|1",
        // Read rendered content so parked Chat panes cannot satisfy readiness evidence.
        "scripts/bench-control-ui-rpc-hostage.ts|unicorn/prefer-dom-node-text-content|1",
        // The Talk readiness probe calls the saved media method with its original receiver.
        "scripts/bench-control-ui-talk.ts|typescript/unbound-method|1",
        // Node MessagePort and Worker postMessage have no Window target-origin parameter.
        "scripts/diagnostics/windows-link-service.mjs|unicorn/require-post-message-target-origin|5",
        // The retained-runtime observer calls captured native Set.forEach with its real receiver.
        "scripts/e2e/lib/upgrade-survivor/installed-terminal-directory-watch.mjs|typescript/unbound-method|1",
        // The fault observer preserves methods for restoration and supplies each database receiver through .call.
        "scripts/e2e/lib/upgrade-survivor/package-activation-fault.mjs|typescript/unbound-method|2",
        "scripts/e2e/lib/upgrade-survivor/probe-volume-gateway.mjs|no-underscore-dangle|1",
        "scripts/e2e/lib/upgrade-survivor/probe-volume-gateway.mjs|preserve-caught-error|1",
        "scripts/e2e/parallels/host-command.ts|no-warning-comments|1",
        // Pinned Playwright exposes WebKit Inspector only through its private connection/session fields.
        "scripts/lib/control-ui-engine-memory.ts|no-underscore-dangle|3",
        "scripts/lib/control-ui-engine-metrics.ts|no-underscore-dangle|3",
        // The Terminal output probe forwards native fillText with its original canvas receiver.
        "scripts/lib/control-ui-engine-page-scenarios.ts|typescript/unbound-method|1",
        // The streaming probe forwards native methods with their original receivers.
        "scripts/lib/control-ui-engine-streaming-scenarios.ts|typescript/unbound-method|2",
        // The heavy-row probe forwards native image decoding with its original image receiver.
        "scripts/lib/control-ui-heavy-window-scenarios.ts|typescript/unbound-method|1",
        // The diagnostic observer restores native methods and forwards their original receiver.
        "scripts/lib/control-ui-mutation-audit.ts|typescript/unbound-method|2",
        // The scheduling probe forwards native methods with the original call receiver through Reflect.apply.
        "scripts/lib/control-ui-resource-counts.ts|typescript/unbound-method|8",
        // The Talk probe forwards native playback, analyser, processor, start, and stop methods with their original receivers.
        "scripts/lib/control-ui-talk-fixture.ts|typescript/unbound-method|5",
        "scripts/lib/plain-gh.mjs|no-warning-comments|1",
        // Aggregate logs strip only SGR color and reject other control bytes that could hide errors.
        "scripts/lib/sqlite-reliability-process.ts|typescript/prefer-promise-reject-errors|1",
        "scripts/lib/usage-bench-observer.mjs|typescript/unbound-method|1",
        // The frame census retains native methods and supplies their original receivers through .call.
        "scripts/perf/agent-event-frame-census-preload.mjs|typescript/unbound-method|3",
        // The copy-count probe restores the native method after measurement.
        "scripts/perf/agent-fresh-array-copy-measure.ts|no-extend-native|2",
        // The owner probe executes its selected trusted source expression rather than a copied implementation.
        "scripts/perf/attempt-prompt-context-measure.ts|typescript/no-implied-eval|1",
        "scripts/perf/attempt-stream-options-measure.ts|typescript/no-implied-eval|1",
        // The avatar dispatch probe forwards the original pool receiver and restores the method.
        "scripts/perf/avatar-inline-measure.ts|typescript/unbound-method|1",
        // The load probe forwards native WebSocket.send with its original socket receiver.
        "scripts/perf/catalog-polling-measure.ts|typescript/unbound-method|1",
        // The retention probe preserves the static Buffer factories for exact restoration.
        "scripts/perf/command-capture-pool-retention.ts|typescript/unbound-method|2",
        // The diagnostics probe restores Session.post and invokes it with its live receiver.
        "scripts/perf/diagnostic-profile-measure.ts|typescript/unbound-method|1",
        // The heap probe forwards saved SQLite methods with their original native receivers.
        "scripts/perf/doctor-transcript-heap-probe.cjs|typescript/unbound-method|3",
        // Node BroadcastChannel.postMessage has no target-origin parameter.
        "scripts/perf/gateway-runtime-exit-listeners-preload.mjs|unicorn/require-post-message-target-origin|1",
        // Observe Node's stream allocation boundary while forwarding its original read size.
        "scripts/perf/idle-gateway-measure-preload.mjs|no-underscore-dangle|2",
        // Node BroadcastChannel.postMessage has no target-origin parameter.
        "scripts/perf/idle-gateway-measure-preload.mjs|unicorn/require-post-message-target-origin|1",
        // The observer preserves native listener identity and explicitly restores each method's receiver.
        "scripts/perf/inline-command-opt-in-probe-proof.mjs|unicorn/prefer-add-event-listener|2",
        "scripts/perf/inline-command-opt-in-probe.mjs|typescript/unbound-method|2",
        // The stack probe compares V8's formatter callback identity without invoking it.
        "scripts/perf/jiti-stack-format.ts|typescript/unbound-method|1",
        "scripts/perf/lease-main-thread-renewal.mjs|typescript/unbound-method|3",
        // The counts-only probe restores the native copying sort in finally.
        "scripts/perf/memory-prompt-copy-measure.ts|no-extend-native|2",
        // Keep measured fixture shapes unchanged; construction is outside the benchmark loop.
        "scripts/perf/memory-ranking-copies.ts|oxc/no-map-spread|2",
        // The size-record probe forwards Map.set with the original map receiver.
        "scripts/perf/model-prompt-stats-measure.ts|typescript/unbound-method|1",
        // The footprint observer supplies the native MessagePort receiver through Reflect.apply.
        "scripts/perf/pg-footprint-preload.mjs|typescript/unbound-method|1",
        // Node BroadcastChannel.postMessage has no target-origin parameter.
        "scripts/perf/pg-footprint-preload.mjs|unicorn/require-post-message-target-origin|1",
        // The fault injector supplies the native pg.Client receiver through Reflect.apply.
        "scripts/perf/pg-pool-hang.worker.mjs|typescript/unbound-method|1",
        // The require tracer forwards the original method with each requesting module as receiver.
        "scripts/perf/plugin-transform-preload.mjs|typescript/unbound-method|1",
        // The provider probe forwards native methods with their original receivers.
        "scripts/perf/provider-request-prepare-measure.ts|typescript/unbound-method|3",
        // Node worker ports have no browser target origin.
        "scripts/perf/remote-catalog-inheritance-measure.mjs|unicorn/require-post-message-target-origin|1",
        // SQLite observers preserve native methods for restoration and forward each live receiver.
        "scripts/perf/schema-crossing-observer.ts|@typescript-eslint/unbound-method|1",
        // Native transaction timing forwards the live receiver and restores the original method.
        "scripts/perf/session-cold-selection.ts|typescript/unbound-method|1",
        // Node worker ports have no browser target origin.
        "scripts/perf/session-entry-patch-payload.ts|unicorn/require-post-message-target-origin|1",
        // The setup probe executes an expression from the same trusted source input it imports.
        "scripts/perf/session-history-reader-setup-measure.mjs|typescript/no-implied-eval|1",
        // Setup observes the native work scope through a receiver-preserving Proxy and restores track before measurement.
        "scripts/perf/session-pr-currency-measure.ts|typescript/unbound-method|1",
        // The subscription probe forwards track with the original AsyncWorkScope receiver.
        "scripts/perf/session-pr-subscriptions-measure.ts|typescript/unbound-method|1",
        // The resource probe forwards the live pool receiver and restores the exact captured method.
        "scripts/perf/skill-resource-admission-measure.mjs|typescript/unbound-method|1",
        // The admission-charge probe forwards runTask with the original pool receiver.
        "scripts/perf/state-read-worker-bench.ts|typescript/unbound-method|1",
        // Backup attribution forwards the native SQLite receiver and restores both methods in finally.
        "scripts/perf/stopped-backup-measure.ts|@typescript-eslint/unbound-method|2",
        // The registry-copy probe forwards Map.set with the original map receiver.
        "scripts/perf/subagent-maintenance-capture-measure.ts|typescript/unbound-method|1",
        // The opt-in syscall census intercepts native addon exports that bypass node:fs.
        "scripts/perf/sync-fs-turn-preload.mjs|no-underscore-dangle|2",
        // The retention probe measures fresh strings from the transcript JSON decode boundary.
        "scripts/perf/system-prompt-pool-retention.ts|unicorn/prefer-structured-clone|1",
        // The counts-only probe wraps toSorted and restores it in finally; timing uses native methods.
        "scripts/perf/tools-catalog-copy-measure.ts|no-extend-native|2",
        // The SQLite probe restores both native methods and forwards their original receivers.
        "scripts/perf/trajectory-runtime-append.ts|typescript/unbound-method|2",
        // The untimed SQL census preserves native statement receivers and restores all methods.
        "scripts/perf/transcript-maintenance-measure.worker.ts|typescript/unbound-method|1",
        // The browser probe forwards IndexedDB writes with each store receiver and restores both methods.
        "scripts/perf/ui-streaming-render-measure.ts|typescript/unbound-method|2",
        // The contention probe forwards the native SQLite receiver and restores both methods.
        "scripts/perf/update-bookkeeping-contention.ts|typescript/unbound-method|2",
        // The pager probe forwards native prepare with its original receiver and restores it.
        "scripts/perf/usage-refresh-stats-measure.ts|typescript/unbound-method|1",
        // Node worker ports have no browser target origin.
        "scripts/perf/worktree-provisioning-copy-measure.ts|unicorn/require-post-message-target-origin|1",
        // Rollback failure retains both caught errors in one AggregateError cause.
        "scripts/pr-lib/cache-lifetime.mjs|preserve-caught-error|1",
        // These owners sort only fresh private arrays, preserving their source collections.
        "src/agents/agent-bundle-lsp-env.ts|unicorn/no-array-sort|1",
        "src/agents/agent-bundle-mcp-runtime.ts|unicorn/prefer-add-event-listener|1",
        "src/agents/agent-tools.abort.ts|typescript/prefer-promise-reject-errors|1",
        "src/agents/auth-profiles/external-cli-scope.ts|unicorn/no-array-sort|2",
        "src/agents/auth-profiles/oauth-refresh-fence.ts|preserve-caught-error|1",
        "src/agents/auth-profiles/oauth-refresh-peers.ts|preserve-caught-error|1",
        "src/agents/code-mode-mcp-api.ts|unicorn/no-array-sort|1",
        "src/agents/computer-use-node-capabilities.ts|unicorn/no-array-sort|1",
        // Sort only freshly materialized private arrays; avoid a second copying sort.
        "src/agents/embedded-agent-runner/model.static-catalog.ts|unicorn/no-array-sort|2",
        "src/agents/embedded-agent-runner/run/attempt-context-summary.ts|unicorn/no-array-sort|1",
        "src/agents/embedded-agent-runner/run/attempt-system-prompt-prepare.ts|unicorn/no-array-sort|2",
        // Stream wrappers preserve the original source iterator's rejection value.
        "src/agents/embedded-agent-runner/run/stream-wrapper.ts|typescript/prefer-promise-reject-errors|1",
        "src/agents/embedded-agent-runner/tool-name-allowlist.ts|unicorn/no-array-sort|1",
        "src/agents/harness-runtimes.ts|unicorn/no-array-sort|1",
        "src/agents/mcp-http-transport.ts|unicorn/prefer-add-event-listener|3",
        "src/agents/prepared-model-runtime.synthetic-auth.ts|unicorn/no-array-sort|1",
        "src/agents/session-dirs.ts|unicorn/no-array-sort|1",
        // Binary output must escape C0/C1 bytes while preserving tab, LF and CR.
        "src/agents/shell-utils.ts|no-control-regex|1",
        // Swarm summaries sort only their freshly materialized private arrays.
        "src/agents/subagents/registry/subagent-session-swarm-summary.ts|unicorn/no-array-sort|2",
        "src/agents/tool-schema-hints.ts|unicorn/no-array-sort|1",
        // MCP catalog metadata is snapshotted through JSON so undefined members are dropped.
        "src/agents/tool-search-prepared-catalog.ts|unicorn/prefer-structured-clone|1",
        // Media list snapshots must honor the JSON serialization contract; structuredClone cannot materialize plugin-bound proxies.
        "src/agents/tools/media-generate-tool-actions-shared.ts|unicorn/prefer-structured-clone|1",
        // Board private helpers only sort cloned layouts or freshly filtered arrays.
        "src/boards/board-layout.ts|unicorn/no-array-sort|1",
        "src/channels/plugins/channel-runtime-surface.types.ts|typescript/no-unnecessary-type-parameters|1",
        "src/channels/plugins/config-schema.ts|typescript/no-generated-empty-object-type|1",
        "src/channels/plugins/contracts/test-helpers.ts|typescript/no-unnecessary-type-parameters|1",
        // Account defaults and heterogeneous registries erase plugin-specific callback families;
        // unknown rejects concrete account/probe/audit callbacks. Gateway versions remain checked.
        "src/channels/plugins/types.plugin.ts|typescript/no-explicit-any|2",
        "src/cli/cli-utils.ts|typescript/no-unnecessary-type-parameters|1",
        "src/cli/command-options.ts|typescript/no-unnecessary-type-parameters|1",
        "src/cli/plugins-cli-test-helpers.ts|typescript/no-unnecessary-type-parameters|1",
        "src/cli/program/openclaw-command.ts|eslint/no-underscore-dangle|1",
        "src/cli/test-runtime-capture.ts|typescript/no-unnecessary-type-parameters|1",
        // Both restore cleanup paths retain the primary and cleanup failures in AggregateError.errors.
        "src/commands/backup-restore.ts|preserve-caught-error|2",
        // Sort only freshly materialized private arrays, preserving source order and ownership.
        "src/config/channel-config-activation.ts|unicorn/no-array-sort|1",
        // Active-tail readers reorder only their fresh private selection and visitor arrays.
        "src/config/sessions/session-accessor.sqlite-active-events-read.ts|unicorn/no-array-sort|1",
        "src/config/sessions/session-accessor.sqlite-active-events.ts|unicorn/no-array-reverse|1",
        "src/config/sessions/session-accessor.sqlite-schema-probes.test-support.ts|typescript/unbound-method|2",
        "src/config/sessions/session-accessor.sqlite-worker-request.ts|no-warning-comments|1",
        // Reflect.apply forwards the intercepted native database receiver in the worker probe.
        "src/config/sessions/session-model-context-compacted.test-support.ts|typescript/unbound-method|1",
        "src/config/sessions/session-transcript-reconcile.sql-observer.test-support.ts|typescript/unbound-method|1",
        // Canonical entries must honor toJSON and omit non-JSON values exactly as persistence does.
        "src/config/sessions/transcript-json-normalize.ts|unicorn/prefer-structured-clone|1",
        "src/config/zod-schema.channel-messaging-common.ts|typescript/no-generated-empty-object-type|1",
        // Command declarations compare their stored JSON shape, where undefined properties are omitted.
        "src/cron/store/job-mutations.ts|unicorn/prefer-structured-clone|1",
        // Hello projections sort private arrays without copying them a second time.
        "src/gateway/control-ui-plugin-tabs.ts|unicorn/no-array-sort|4",
        // These sort only freshly materialized arrays or locally owned swarm member lists.
        "src/gateway/health/collector.ts|unicorn/no-array-sort|3",
        "src/gateway/methods/read-share-keys.ts|unicorn/no-array-sort|1",
        "src/gateway/node-connection-notifications.ts|unicorn/no-array-sort|1",
        "src/gateway/node-plugin-tool-snapshot.ts|unicorn/no-array-sort|1",
        // The crash checkpoint assertion compares the JSON-persisted completion, which omits undefined fields.
        "src/gateway/server-database-engine-delivery-crash.test-support.ts|unicorn/prefer-structured-clone|1",
        // These handlers sort only fresh private arrays, preserving their upstream sources.
        "src/gateway/server-methods/session-files-root.ts|unicorn/no-array-sort|1",
        "src/gateway/server-methods/sessions-read.ts|unicorn/no-array-sort|1",
        "src/gateway/server-methods/sessions-search-projected.ts|unicorn/no-array-sort|1",
        "src/gateway/server-methods/tools-catalog.ts|unicorn/no-array-sort|1",
        "src/gateway/server-methods/usage-session-loading.ts|unicorn/no-array-sort|1",
        // Pinned Bun HTTP sockets omit Writable._writev; this probe selects native or one-copy batching.
        "src/gateway/server/ws-transport.ts|no-underscore-dangle|1",
        "src/gateway/session-companion-prompt.ts|unicorn/no-array-sort|1",
        // Preserve the measured indexed fanout loop while reusing envelope tuples.
        "src/gateway/session-event-projection.ts|typescript/prefer-for-of|1",
        // Session presentation keys, event fields, and sharing aliases sort fresh private arrays.
        "src/gateway/session-event-projection.ts|unicorn/no-array-sort|1",
        // Sidebar packing avoids per-row iterators and fills one output slot per input row.
        "src/gateway/session-list-view-cache.ts|typescript/prefer-for-of|1",
        "src/gateway/session-list-view-cache.ts|unicorn/no-new-array|1",
        "src/gateway/session-row-presentation.ts|unicorn/no-array-sort|1",
        "src/gateway/session-sharing-read.ts|unicorn/no-array-sort|1",
        // Node worker ports do not accept a browser target origin.
        "src/gateway/system-ca-warmup.worker.ts|unicorn/require-post-message-target-origin|1",
        "src/hooks/module-loader.ts|typescript/no-unnecessary-type-parameters|1",
        "src/infra/device-pairing-row-mapping.ts|typescript/no-unnecessary-type-parameters|1",
        "src/infra/json-file.ts|typescript-eslint/no-unnecessary-type-parameters|1",
        // Exact JSON byte accounting must include every escaped C0 control character.
        "src/infra/json-utf8-bytes.ts|eslint/no-control-regex|1",
        "src/infra/net/fetch-guard.ts|no-warning-comments|1",
        "src/infra/net/undici-dispatcher-options.ts|typescript/unbound-method|1",
        "src/infra/outbound/sanitize-text.ts|eslint/no-control-regex|1",
        "src/infra/outbound/send-deps.ts|typescript/no-unnecessary-type-parameters|1",
        // Node BroadcastChannel.postMessage has no target-origin parameter.
        "src/infra/postgres-sync/pool.ts|unicorn/require-post-message-target-origin|1",
        "src/infra/sqlite-database-admission.worker.test-support.ts|typescript/unbound-method|1",
        "src/infra/sqlite-native-observer.ts|typescript/unbound-method|2",
        "src/infra/sqlite-worker-input.bun.test-support.ts|typescript/unbound-method|1",
        "src/infra/sqlite-worker-shared-state-admission.test-support.ts|typescript/unbound-method|1",
        "src/infra/system-presence.ts|unicorn/no-array-sort|2",
        "src/infra/worker-cpu.ts|typescript/unbound-method|4",
        // Retained terminal QR output may color its setup-code delimiter with ANSI escapes.
        "src/logging/redact-pairing.ts|eslint/no-control-regex|1",
        // The MCP SDK transports expose callback properties rather than EventTarget listeners.
        "src/mcp/loopback-stdio-bridge.ts|unicorn/prefer-add-event-listener|6",
        // MCP owns callback properties; Node worker messages have no browser target origin.
        "src/mcp/tools-stdio-server.lifecycle.fixture.mjs|unicorn/prefer-add-event-listener|1",
        "src/mcp/tools-stdio-server.lifecycle.fixture.mjs|unicorn/require-post-message-target-origin|1",
        // Media selection reorders only fresh filter/flatMap results, preserving caller arrays.
        "src/media-understanding/attachments.select.ts|unicorn/no-array-reverse|1",
        "src/media-understanding/provider-registry-metadata.ts|unicorn/no-array-sort|1",
        "src/node-host/invoke-payload.ts|typescript/no-unnecessary-type-parameters|1",
        "src/node-host/mcp.ts|unicorn/prefer-add-event-listener|1",
        "src/plugin-sdk/channel-config-helpers.ts|typescript/no-unnecessary-type-parameters|1",
        "src/plugin-sdk/channel-entry-contract.ts|typescript/no-unnecessary-type-parameters|1",
        "src/plugin-sdk/facade-loader.ts|typescript/no-unnecessary-type-parameters|1",
        "src/plugin-sdk/facade-runtime.ts|typescript/no-unnecessary-type-parameters|3",
        "src/plugin-sdk/json-store.ts|typescript-eslint/no-unnecessary-type-parameters|1",
        "src/plugin-sdk/qa-runner-runtime.ts|typescript/no-unnecessary-type-parameters|1",
        "src/plugin-sdk/test-helpers/subagent-hooks.ts|typescript/no-unnecessary-type-parameters|1",
        "src/plugins/host-hooks.ts|typescript/no-unnecessary-type-parameters|1",
        "src/plugins/installed-plugin-index-policy.ts|unicorn/no-array-sort|2",
        // Compiler scope saves/restores V8's formatter callback by identity without calling it.
        "src/plugins/jiti-factory.ts|typescript/unbound-method|1",
        "src/plugins/lazy-service-module.ts|typescript/no-unnecessary-type-parameters|1",
        // Prompt preparation sorts only fresh private tool and supplement arrays.
        "src/plugins/memory-state.ts|unicorn/no-array-sort|2",
        // Reflect.apply supplies the wrapped callable as Function.prototype.bind's receiver.
        "src/plugins/plugin-instance-bindings.ts|typescript/unbound-method|1",
        // Iterator continuations supply the native Promise receiver and preserve exact plugin rejection values.
        "src/plugins/plugin-instance-iterator.ts|typescript/prefer-promise-reject-errors|1",
        "src/plugins/plugin-instance-iterator.ts|typescript/unbound-method|1",
        "src/plugins/plugin-instance-owned-values.ts|eslint/no-constructor-return|1",
        "src/plugins/plugin-instance-owned-values.ts|typescript/no-extraneous-class|1",
        "src/plugins/plugin-return-value.ts|typescript/prefer-promise-reject-errors|1",
        "src/plugins/plugin-return-value.ts|typescript/unbound-method|1",
        "src/plugins/plugin-return-value.ts|unicorn/no-thenable|1",
        "src/plugins/provider-login-options.ts|unicorn/no-array-sort|1",
        "src/plugins/provider-registry-selection.ts|unicorn/no-array-sort|1",
        "src/plugins/public-surface-loader.ts|typescript/no-unnecessary-type-parameters|3",
        // Admission records original factory identities; executable views bind their receivers.
        "src/plugins/registry-registrars-memory.ts|typescript/unbound-method|1",
        "src/plugins/registry-registrars-providers.ts|typescript/unbound-method|1",
        "src/plugins/runtime/runtime-plugin-boundary.ts|typescript/no-unnecessary-type-parameters|1",
        // Indexed adoption scans avoid per-row iterator allocation on frozen catalog snapshots.
        "src/plugins/session-catalog.ts|typescript/prefer-for-of|1",
        "src/plugins/trusted-tool-policy.ts|typescript/no-unnecessary-type-parameters|1",
        // Basic credentials must reject C0 controls and DEL before sentinel substitution.
        "src/secrets/egress-proxy/proxy-server.ts|no-control-regex|1",
        "src/secrets/egress-proxy/proxy-server.ts|no-warning-comments|1",
        "src/secrets/private-plan-file.ts|preserve-caught-error|1",
        "src/secrets/resolve.ts|preserve-caught-error|1",
        "src/sessions/session-lifecycle-identity.ts|unicorn/no-array-sort|1",
        // Synchronous acquisition failures reject with the acquiring owner's original value.
        "src/shared/store-writer-acquisitions.ts|typescript/prefer-promise-reject-errors|1",
        // Usage outputs sort freshly materialized private arrays without another copy.
        "src/shared/usage-aggregates.ts|unicorn/no-array-sort|1",
        "src/shared/usage-overview.ts|unicorn/no-array-sort|5",
        "src/skills/loading/skill-precedence.ts|unicorn/no-array-sort|3",
        "src/state/config-machine-state.ts|typescript/no-unnecessary-type-parameters|1",
        // JSON string scanning must detect and reject unescaped control characters.
        "src/state/json-predicate-fields.ts|no-control-regex|1",
        "src/state/openclaw-agent-canonical-validation-receipt.test-support.ts|typescript/unbound-method|1",
        // Node worker BroadcastChannel.postMessage accepts only a message, not a browser targetOrigin.
        "src/state/openclaw-agent-worker-store.test-support.ts|unicorn/require-post-message-target-origin|1",
        "src/state/openclaw-state-lease.retention.test-support.ts|no-useless-assignment|1",
        // Exact JSON byte accounting must detect every escaped C0 control character.
        "src/state/openclaw-state-read-request.ts|no-control-regex|1",
        "src/status/status-plugin-health.ts|unicorn/no-array-sort|6",
        "src/test-utils/config-machine-state.ts|typescript/no-unnecessary-type-parameters|1",
        "src/test-utils/vitest-mock-fn.ts|typescript/no-explicit-any|1",
        // The query observer invokes the captured native method with the intercepted database receiver.
        "src/transcripts/library.query-budget.test-support.ts|typescript/unbound-method|1",
        "src/utils.ts|typescript/no-unnecessary-type-parameters|1",
        "src/utils/run-with-concurrency.ts|typescript/prefer-promise-reject-errors|1",
        // The hello-write observer restores WebSocket.send and invokes it with the actual socket via .call.
        "src/worker/worker.runtime-imports.test-support.mjs|typescript/unbound-method|1",
        // Native host bridges are not EventTargets or Window.postMessage endpoints.
        "ui/src/app/native-bridge.ts|unicorn/require-post-message-target-origin|1",
        "ui/src/app/native-gateway-auth.ts|unicorn/prefer-add-event-listener|1",
        "ui/src/app/native-gateway-auth.ts|unicorn/require-post-message-target-origin|2",
        "ui/src/components/mascot-canvas.ts|unicorn/no-array-fill-with-reference-type|1",
        // A bridge renderer keeps the same native host for its complete lifetime.
        "ui/src/components/session-background.tsx|solid/reactivity|1",
        "ui/src/components/session-progress-card.test-support.tsx|no-underscore-dangle|2",
        // These Solid sinks consume HTML sanitized or escaped by their content owners.
        "ui/src/components/solid/markdown-html.tsx|solid/no-innerhtml|1",
        "ui/src/components/solid/sanitized-html.tsx|solid/no-innerhtml|1",
        // Browser preview selection reverses only freshly collected private arrays.
        "ui/src/pages/chat/components/chat-tool-cards.ts|unicorn/no-array-reverse|2",
        // A fresh one-shot MessageChannel port uses onmessage to start delivery and closes both ports.
        "ui/src/pages/chat/yield-chat-task.ts|unicorn/prefer-add-event-listener|1",
        // PanelRefreshStatus keeps its shared className prop across rendering callers.
        "ui/src/pages/custodian/custodian-surface.tsx|solid/no-react-specific-props|1",
        "ui/src/pages/logs/view.tsx|solid/no-react-specific-props|1",
        // Session commands relay the owner's original error so the display boundary can format it.
        "ui/src/pages/sessions/view.tsx|typescript/only-throw-error|1",
        // Pinned WebKit Inspector is the only API that includes detached CSS animations.
        "ui/src/test-helpers/control-ui-webkit-animations.ts|no-underscore-dangle|1",
      ].filter((entry) => fs.existsSync(path.join(repoRoot, entry.split("|", 1)[0]!))),
    );
  });
});
