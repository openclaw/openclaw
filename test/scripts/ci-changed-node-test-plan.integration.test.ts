import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import {
  createChangedNodeTestShards,
  createNodeWorkerE2eTestShards,
  hasControlUiPerformanceAffectingChange,
  resolveChangedNodeTestTargets,
} from "../../scripts/lib/ci-changed-node-test-plan.mts";
import {
  createNodeTestShardBundles,
  resolveUiE2ePrTestSelection,
} from "../../scripts/lib/ci-node-test-plan.mts";
import { getPrProtectedRuntimeTestFiles } from "../../scripts/lib/ci-proof-test-inventory.mts";
import {
  isReleaseOnlyRuntimeTestFile,
  listPrExemptRuntimeTestFiles,
} from "../../scripts/lib/ci-test-tier-policy.mts";
import { resolveAffectedTestsFromImportGraph } from "../../scripts/test-projects.test-support.mts";
import { fallbackGroups, selectedFiles } from "./ci-changed-node-test-plan.test-support.js";

afterEach(() => vi.unstubAllEnvs());

it("selects the forced-cron process owner through its runtime-worker descriptor", () => {
  expect(resolveChangedNodeTestTargets(["src/cron/service/run-queue.ts"])).toContain(
    "src/cli/gateway-cli/run-loop.forced-cron.process.test.ts",
  );
});

it("keeps cron recovery suites in bounded scheduler-worker plans", () => {
  const files = selectedFiles(
    createChangedNodeTestShards(["src/cron/store/scheduler-actor.worker.ts"], {
      selectionMode: "aggressive",
      preferNamedTestFamilies: true,
      runnerBackend: "hybrid",
      includePrExemptRuntimeTests: false,
      includeReleaseOnlyRuntimeTests: false,
    }),
  );
  expect(files).toEqual(
    expect.arrayContaining([
      "src/cron/service/ops.test.ts",
      "src/cron/service.one-shot-schedule-ownership.test.ts",
    ]),
  );
  expect(files).not.toContain("src/cron/isolated-agent.model-preflight.test.ts");
});

it("keeps the aggressive fixed smoke within two Node rows", () => {
  let smoke: string[] = [];
  resolveChangedNodeTestTargets(["src/infra/new-unlisted-module.ts"], {
    selectionMode: "aggressive",
    onSelection: ({ rule, targets }) => {
      if (rule === "fixed-smoke") {
        smoke = targets;
      }
    },
  });
  expect(smoke).toHaveLength(2);
  const rows = createChangedNodeTestShards(["src/infra/new-unlisted-module.ts"], {
    selectedTestTargets: smoke,
    selectionMode: "aggressive",
    runnerBackend: "hybrid",
    dedicatedBuildArtifacts: false,
    dedicatedUiTests: true,
    dedicatedUiE2e: true,
  });
  expect(selectedFiles(rows).toSorted()).toEqual(smoke.toSorted());
  expect(rows?.filter((row) => !row.requiresDist).length).toBeLessThanOrEqual(2);
});

it("keeps the hybrid hourly plan within the main-tier cap", () => {
  vi.stubEnv("OPENCLAW_CI_TEST_RUNTIME_POLICY", "bun-all");
  vi.stubEnv("OPENCLAW_CI_TEST_RUNTIME", "");
  const workerRows = createNodeWorkerE2eTestShards();
  const plannerProofPattern = /^test\/scripts\/ci-changed-node-test-plan(?:\.[^/]+)?\.test\.ts$/u;
  const plannerProofSource = plannerProofPattern.source;
  // oxlint-disable-next-line typescript/unbound-method -- Forward with the original receiver below.
  const testPattern = RegExp.prototype.test;
  let plannerFileChecks = 0;
  // oxlint-disable-next-line eslint/no-extend-native -- Count synchronous work without retaining every regex call in a spy.
  RegExp.prototype.test = function (this: RegExp, value: string) {
    if (this.source === plannerProofSource && this.flags === "u") {
      plannerFileChecks += 1;
    }
    return testPattern.call(this, value);
  };
  const hourly = (() => {
    try {
      return [
        ...createNodeTestShardBundles({
          runnerBackend: "hybrid",
          compactMode: "pull-request",
          compactNodeJobCap: 77 - workerRows.length,
          mainValidation: true,
          includeProofTests: true,
          includeReleaseOnlyToolingShards: true,
          includePrExemptRuntimeTests: true,
          includeReleaseOnlyRuntimeTests: false,
          includeReleaseOnlyPluginShards: false,
        }),
        ...workerRows,
      ];
    } finally {
      // oxlint-disable-next-line eslint/no-extend-native -- Restore the instrumented method even when planning throws.
      RegExp.prototype.test = testPattern;
    }
  })();
  expect(plannerFileChecks).toBeGreaterThan(0);
  expect(plannerFileChecks).toBeLessThan(100_000);
  expect(hourly.filter((job) => !job.requiresDist).length).toBeLessThanOrEqual(77);
  expect(hourly.length).toBeLessThanOrEqual(79);
  expect(
    hourly.every((job) => (job.predictedSeconds ?? 0) <= (job.timeoutMinutes ?? 60) * 60),
  ).toBe(true);
});

it.each(["test/scripts/bench-gateway-installed.test.ts", "scripts/bench-gateway-startup.ts"])(
  "opts in the installed benchmark for %s beside hub inputs",
  (changedPath) => {
    const target = "test/scripts/bench-gateway-installed.test.ts";
    expect(listPrExemptRuntimeTestFiles()).toContain(target);
    const options = {
      runnerBackend: "github",
      includeReleaseOnlyRuntimeTests: false,
      includePrExemptRuntimeTests: false,
      includeReleaseOnlyToolingShards: false,
    };
    const precise = createChangedNodeTestShards([changedPath], options);
    expect(precise, changedPath).not.toBeNull();
    expect(selectedFiles(precise), changedPath).toContain(target);
    const withHub = createChangedNodeTestShards(["tsconfig.json", changedPath], options);
    expect(withHub, changedPath).not.toBeNull();
    const withHubFiles = selectedFiles(withHub);
    expect(withHubFiles, changedPath).toContain(target);
    expect(withHubFiles).not.toContain(
      "extensions/acpx/src/runtime-advertised-model.process.test.ts",
    );
  },
);

it("retains package and plugin consumers together in a mixed diff", () => {
  const changedPaths = [
    "packages/gateway-protocol/src/frame-guards.ts",
    "extensions/codex/src/session-upstream-marker.ts",
  ];

  const fallbackReasons: string[] = [];
  const shards = createChangedNodeTestShards(changedPaths, {
    onFallback: (reason) => fallbackReasons.push(reason),
  });
  expect(shards, fallbackReasons.join("\n")).not.toBeNull();
  expect(selectedFiles(shards)).toEqual(
    expect.arrayContaining([
      "packages/gateway-protocol/src/frame-guards.test.ts",
      "extensions/codex/src/session-upstream-marker.test.ts",
    ]),
  );
  const extensionGroups = fallbackGroups(shards ?? []).filter((group) =>
    group.configs.some((config) => config.includes("vitest.extension")),
  );
  expect(extensionGroups.length).toBeGreaterThan(0);
  expect(extensionGroups.every((group) => (group.includePatterns?.length ?? 0) > 0)).toBe(true);
});

it.each(["packages/markdown-core/src/render-aware-chunking.ts"])(
  "selects channel chunk-contract suites when %s changes",
  (source) => {
    expect(
      resolveChangedNodeTestTargets([source], {
        selectionMode: "aggressive",
        includePrExemptRuntimeTests: false,
        includeReleaseOnlyRuntimeTests: false,
      }),
    ).toContain("extensions/telegram/src/format.test.ts");
  },
);

it.each([
  {
    name: "the #170662 diff",
    paths: [
      "ui/src/pages/chat/components/chat-transcript-layout-solid.tsx",
      "ui/src/pages/chat/solid-render-lifecycle.ts",
    ],
  },
  { name: "message reveal", paths: ["ui/src/pages/chat/components/chat-message-reveal.ts"] },
  { name: "Solid render lifecycle", paths: ["ui/src/pages/chat/solid-render-lifecycle.ts"] },
])("selects transcript browser owners for $name", ({ paths }) => {
  const selection = resolveUiE2ePrTestSelection(paths);
  expect(selection.mode).toBe("owners");
  for (const file of [
    "ui/src/e2e/chat-collapsed-reply-reveal.e2e.test.ts",
    "ui/src/e2e/chat-position-rail.e2e.test.ts",
  ]) {
    expect(selection.reasons[file], file).toEqual(
      expect.arrayContaining([expect.stringMatching(/^direct route\/component dependency: /u)]),
    );
  }
});

it.each(["node", "bun-all"])("keeps exact UI and core owners with %s timings", (runtimePolicy) => {
  vi.stubEnv("OPENCLAW_CI_TEST_RUNTIME_POLICY", runtimePolicy);
  const paths = [
    "ui/src/components/markdown-file-links.ts",
    "src/agents/live-provider-owner.ts",
    "ui/config/control-ui-boot-modules.json",
  ];
  const options = {
    runnerBackend: "hybrid",
    dedicatedUiE2e: true,
    includeReleaseOnlyRuntimeTests: false,
  };
  const shards = createChangedNodeTestShards(paths, options);
  expect(shards).not.toBeNull();
  expect(hasControlUiPerformanceAffectingChange([paths[2]!])).toBe(true);
  const targets = selectedFiles(shards);
  expect(targets).toEqual(
    expect.arrayContaining([
      "ui/src/components/markdown-file-links.test.ts",
      "src/agents/live-model-filter.test.ts",
    ]),
  );
  expect(targets).not.toContain("src/audit/execution-decision-facts.test.ts");
  expect(new Set(targets).size).toBe(targets.length);
  expect(new Set(shards?.map((shard) => shard.checkName)).size).toBe(shards?.length);
  const protectedFiles = getPrProtectedRuntimeTestFiles();
  expect(
    targets.filter(isReleaseOnlyRuntimeTestFile).every((file) => protectedFiles.includes(file)),
  ).toBe(true);
  expect(shards?.some((shard) => shard.requiresDist)).toBe(false);
  const deletedDocumentationPaths = [paths[1]!, "ui/src/AGENTS.md"];
  expect(createChangedNodeTestShards(deletedDocumentationPaths, options)).toEqual(
    createChangedNodeTestShards(deletedDocumentationPaths, {
      ...options,
      selectedTestTargets: [
        ...resolveChangedNodeTestTargets([paths[1]!], options),
        "extensions/qa-lab/src/scenario-catalog.test.ts",
      ],
    }),
  );
  for (const hub of ["package.json", "tsconfig.json"]) {
    const withHub = createChangedNodeTestShards([...paths, hub], options);
    expect(withHub).not.toBeNull();
    expect(selectedFiles(withHub)).toEqual(expect.arrayContaining(targets));
    expect(selectedFiles(withHub)).not.toContain(
      "extensions/acpx/src/runtime-advertised-model.process.test.ts",
    );
  }
});

it("keeps new-plugin, core, and manifest changes within the complete PR matrix cap", () => {
  const changedPaths = [
    "package.json",
    "extensions/slack-huddles/openclaw.plugin.json",
    "extensions/slack-huddles/src/config.test.ts",
    "scripts/lib/official-external-plugin-catalog.json",
    "src/meeting-bot/status-call-source.ts",
    "scripts/generate-plugin-inventory-doc.mts",
    "test/scripts/bundled-plugin-build-entries.test.ts",
  ];
  const shards = expectDefined(
    createChangedNodeTestShards(changedPaths, {
      runnerBackend: "hybrid",
      compactNodeJobCap: 130,
      dedicatedBuildArtifacts: false,
      includeReleaseOnlyRuntimeTests: false,
      includePrExemptRuntimeTests: false,
      dedicatedUiE2e: true,
      dedicatedUiTests: true,
    }),
    "new plugin and global-input owner plan",
  );
  expect(shards.filter((shard) => !shard.requiresDist).length).toBeLessThanOrEqual(130);
  expect(new Set(shards.map((shard) => shard.checkName)).size).toBe(shards.length);
  const files = selectedFiles(shards);
  expect(files).toContain("src/plugins/official-external-plugin-catalog.test.ts");
  for (const split of [
    "src/cli/run-main.bare-root.test.ts",
    "src/cli/run-main.command-dispatch.test.ts",
    "src/cli/run-main.gateway-startup.test.ts",
    "src/plugins/official-external-plugin-catalog.hosted.test.ts",
  ]) {
    expect(files, split).toContain(split);
  }
  expect(files).toContain("src/plugins/bundled-plugin-metadata.test.ts");
  expect(files).toContain("test/scripts/bundled-plugin-build-entries.test.ts");
  expect(shards.some((shard) => shard.checkName.startsWith("checks-node-changed-extensions"))).toBe(
    true,
  );
  expect(
    shards.some((shard) => shard.configs.includes("test/vitest/vitest.boundary.config.ts")),
  ).toBe(true);
});

it.each([
  [
    "src/agents/embedded-agent-runner/run/request-boundary-compaction.ts",
    ["cache", "fallback", "accounting"],
  ],
  ["src/agents/embedded-agent-runner/run/attempt-prompt-submit.ts", ["cache"]],
  ["src/agents/sessions/agent-session-compaction.ts", ["fallback", "accounting"]],
  ["src/auto-reply/reply/agent-runner-memory.ts", ["fallback"]],
  [
    "packages/agent-core/src/harness/compaction/compaction-preparation.ts",
    ["fallback", "accounting"],
  ],
  ["packages/ai/src/transports/anthropic-messages.ts", ["cache"]],
  ["src/gateway/server-methods/agent-subagent-registration.ts", ["cancellation"]],
  ["src/agents/tools/message-tool-schema.ts", ["promptBudget"]],
  ["src/agents/bash-tools.schemas.ts", ["promptBudget"]],
  ["src/agents/system-prompt.ts", ["promptBudget"]],
  ["src/agents/tools/message-tool-schema.test.ts", []],
  ["src/agents/subagents/spawn/subagent-system-prompt.ts", []],
] as const)("selects only owned cross-boundary proofs when %s changes", (source, proofs) => {
  const behaviorTests = {
    cache: "src/agents/embedded-agent-runner.prompt-cache.test.ts",
    fallback: "src/auto-reply/reply/agent-runner-compaction-fallback.test.ts",
    accounting: "src/cron/session-context-accounting.gateway.integration.test.ts",
    cancellation: "src/agents/subagents/registry/subagent-control.native-cancellation.test.ts",
    promptBudget: "src/agents/embedded-agent-runner/run/attempt-prompt-budget.test.ts",
  };
  const declared = new Set<string>();
  const selected = new Set(
    resolveChangedNodeTestTargets([source], {
      selectionMode: "aggressive",
      onSelection: ({ rule, targets }) => {
        if (rule === "declared-behavior") {
          targets.forEach((test) => declared.add(test));
        }
      },
    }),
  );
  expect([...declared].toSorted()).toEqual(proofs.map((proof) => behaviorTests[proof]).toSorted());
  if (source.endsWith("/subagent-system-prompt.ts")) {
    expect(selected).toContain("src/agents/subagents/spawn/subagent-system-prompt.test.ts");
    expect(selected).not.toContain(behaviorTests.cancellation);
  }
  if (source.startsWith("src/gateway/")) {
    return;
  }
  const directory = source.replace(/[^/]+$/u, "");
  const importers = resolveAffectedTestsFromImportGraph(source, process.cwd(), {
    tooling: true,
    forceFull: true,
    resolveAliases: true,
    runtimeOnly: true,
  }).filter(
    (file) =>
      file.startsWith(directory) && !/^(?:src|packages)\/[^/]+(?:\/src)?\/$/u.test(directory),
  );
  expect(importers.filter((file) => !selected.has(file))).toEqual([]);
});

it("selects the exec completion tests when the owed-result owner changes", () => {
  const selected = new Set(
    resolveChangedNodeTestTargets(["src/sessions/owed.ts"], {
      selectionMode: "aggressive",
      includePrExemptRuntimeTests: false,
      includeReleaseOnlyRuntimeTests: false,
    }),
  );
  for (const test of [
    "src/agents/bash-process-durable.test.ts",
    "src/agents/bash-tools.exec-notify.store-failure.test.ts",
    "src/agents/bash-tools.exec-runtime.test.ts",
    "src/agents/bash-tools.exec.egress-lifecycle.test.ts",
    "src/agents/bash-tools.notify-on-exit-ack.test.ts",
    "src/agents/bash-tools.test.ts",
  ]) {
    expect(selected.has(test), test).toBe(true);
  }
});

it("keeps reset-fork coverage when the parent-fork transcript owner changes", () => {
  const source = "src/config/sessions/session-accessor.sqlite-parent-fork.ts";
  const ownerTest = "src/config/sessions/session-accessor.parent-fork.test.ts";
  const resetFork = "src/gateway/server.sessions.create.fork-search.test.ts";
  const options = {
    selectionMode: "aggressive" as const,
    includePrExemptRuntimeTests: false,
    includeReleaseOnlyRuntimeTests: false,
  };
  const changedPaths = [source, ownerTest];
  const targets = resolveChangedNodeTestTargets(changedPaths, options);
  expect(targets).toContain(resetFork);
  expect(
    selectedFiles(
      createChangedNodeTestShards(changedPaths, { ...options, selectedTestTargets: targets }),
    ),
  ).toContain(resetFork);
  const testOnly = resolveChangedNodeTestTargets([ownerTest], options);
  expect(testOnly).toContain(ownerTest);
  expect(testOnly).not.toContain(resetFork);
});
