export const TOOLING_VITEST_CONFIG = "test/vitest/vitest.tooling.config.ts";

const packageAcceptance = "package-acceptance-workflow";
const dockerBuild = "docker-build-helper";
const dockerE2e = "docker-e2e-plan";
export const workflowGuards = "ci-workflow-guards";
export const WORKFLOW_PLANNING_TEST_FILES = [
  "test/scripts/ci-workflow-planning.capacity.test.ts",
  "test/scripts/ci-workflow-planning.checks.test.ts",
  "test/scripts/ci-workflow-planning.platforms.test.ts",
  "test/scripts/ci-workflow-planning.selection.test.ts",
] as const;
const workflowEvidence = "ci-workflow-evidence";
const pluginPrerelease = "plugin-prerelease-test-plan";
const releaseCheck = "test/release-check.test.ts";
const installDocker = "test-install-sh-docker";
const changedScope = "src/scripts/ci-changed-scope.test.ts";
const changedScopeTests = [
  "src/scripts/ci-changed-scope.contract-fixtures.test.ts",
  "src/scripts/ci-changed-scope.control-ui.test.ts",
  "src/scripts/ci-changed-scope.git-owner.test.ts",
  "src/scripts/ci-changed-scope.native-i18n.test.ts",
  changedScope,
  "src/scripts/ci-changed-scope.windows.test.ts",
];
const dockerCache = "src/docker-build-cache.test.ts";
const dockerDigests = "src/docker-image-digests.test.ts";
const openaiChatToolsE2e = "test/e2e/qa-lab/runtime/openai-compatible-chat-tools.e2e.test.ts";
const npmPostpublish = "test/openclaw-npm-postpublish-verify.test.ts";
const crossOsReleaseChecks = "openclaw-cross-os-release-checks";
const runNode = "src/infra/run-node.test.ts";
const pluginSdkEntryOwners = [
  "src/plugins/contracts/plugin-sdk-index.bundle.test.ts",
  "src/plugins/contracts/plugin-sdk-package-contract-guardrails.test.ts",
  "src/plugins/contracts/plugin-sdk-subpaths.test.ts",
  "src/plugins/contracts/extension-package-project-boundaries.test.ts",
  "plugin-sdk-surface-report",
  "build-all",
  releaseCheck,
  "prepare-extension-package-boundary-artifacts",
  "ts-topology",
  "test/vitest/vitest.tooling.config.ts",
];

export const EXACT_TOOLING_TARGETS = new Map<string, string[]>([
  [
    "scripts/lib/tooling-test-inventory.mts",
    ["test-projects", "test-projects-routing", "ci-extension-lint-plan"],
  ],
  ["scripts/check.mts", ["check", "pr-gate-base"]],
  [
    "scripts/pr-lib/gates.sh",
    [
      "pr-correction-preparation",
      "pr-crabbox-gate-plan",
      "pr-main-refresh",
      "pr-main-refresh.bootstrap",
      "pr-main-refresh.checkout",
      "pr-main-refresh.drift",
      "pr-main-refresh.preparation",
      "pr-main-refresh.recovery",
      "pr-main-refresh.review",
      "pr-main-refresh.supervision",
      "pr-merge-hosted",
      "pr-metadata",
      "pr-prepare-gates",
      "pr-prepare-preflight",
      "pr-prepare-testbox",
      "pr-wrapper-workflow",
      "pr-wrapper-anchor",
      "pr-wrapper-dependencies",
      "pr-gate-base",
    ],
  ],
  [".github/workflows/ci.yml", ["ci-platform-checkout", "ci-linux-git", "ci-git-owner"]],
  [
    ".github/actions/setup-android-toolchain/action.yml",
    [...WORKFLOW_PLANNING_TEST_FILES, "android-sdk-install"],
  ],
  [".github/actions/setup-android-toolchain/install-packages.sh", ["android-sdk-install"]],
  [".github/actions/setup-android-toolchain/setup-java.sh", ["android-sdk-install"]],
  [".github/actions/setup-android-toolchain/adoptium.asc", ["android-sdk-install"]],
  [".github/workflows/docs-sync-publish.yml", ["docs-sync-publish"]],
  [".github/workflows/docs-agent.yml", ["docs-agent-workflow"]],
  ["scripts/generate-ci-git-owner.mts", ["ci-git-owner"]],
  [
    ".github/workflows/openclaw-live-and-e2e-checks-reusable.yml",
    [packageAcceptance, workflowGuards, "release-workflow-matrix-plan", installDocker],
  ],
  [
    ".github/workflows/plugin-clawhub-release.yml",
    [packageAcceptance, "plugin-release-git-lifecycle", workflowGuards],
  ],
  [
    ".github/workflows/plugin-npm-release.yml",
    [
      packageAcceptance,
      "plugin-npm-extended-stable-workflow",
      "plugin-release-git-lifecycle",
      workflowGuards,
    ],
  ],
  [".github/workflows/qa-live-transports-convex.yml", [packageAcceptance, workflowGuards]],
  [".github/workflows/update-migration.yml", [packageAcceptance, workflowGuards]],
  [
    ".github/actions/setup-node-env/action.yml",
    ["setup-node-env-bun", "setup-node-env-semantic-memory", packageAcceptance, workflowGuards],
  ],
  [
    ".github/actions/setup-node-env/dependency-fingerprint.mjs",
    [workflowGuards, "setup-node-env-dependency-fingerprint"],
  ],
  [".github/actions/setup-node-env/seed-bun-from-image.mjs", ["setup-node-env-bun"]],
  [".github/actions/setup-pnpm-store-cache/action.yml", [packageAcceptance, workflowGuards]],
  [".github/actions/setup-pnpm-store-cache/ensure-node.sh", ["setup-pnpm-store-cache-ensure-node"]],
  ["test/e2e/qa-lab/runtime/mcp-channels-docker-client.ts", [dockerE2e, pluginPrerelease]],
  ["scripts/e2e/lib/mcp-code-mode-probe-server.ts", ["mcp-code-mode-gateway-client"]],
  ["scripts/e2e/cron-cli-docker.sh", [dockerBuild, "docker-e2e-observability"]],
  ["scripts/ios-release-upload.sh", ["ios-release-wrapper-args", "ios-release-fastlane-gates"]],
  ["scripts/release-verify-beta.ts", ["release-wrapper-scripts"]],
  ["scripts/container-registry-readback.mjs", ["container-registry-readback"]],
  ["scripts/lib/bundled-plugin-build-entries.mjs", ["bundled-plugin-build-entries", releaseCheck]],
  ["scripts/lib/docker-e2e-package.sh", [dockerBuild]],
  ["scripts/docker/install-sh-smoke/archive-reader.go", ["install-smoke-candidate-payload"]],
  ["scripts/relay-build-limit-warnings.mts", [dockerBuild]],
  [
    "scripts/lib/release-version.mjs",
    [
      "test/npm-publish-plan.test.ts",
      "test/openclaw-npm-release-check.test.ts",
      npmPostpublish,
      "test/plugin-npm-release.test.ts",
      "test/plugin-clawhub-release.test.ts",
      "android-version",
      "docker-release-policy",
      "docker-release-artifacts",
      "full-release-validation-at-sha",
      "ios-version",
      "openclaw-npm-extended-stable-release",
      "openclaw-npm-publish",
      "npm-prepared-bundle",
      "release-preflight",
      "release-prepare",
      "release-upgrade-baseline",
      "release-version",
      "upgrade-survivor-baselines",
      "upgrade-survivor-config-recipe",
    ],
  ],
  [
    "scripts/lib/release-context.mjs",
    ["full-release-validation-at-sha", "release-candidate-checklist", packageAcceptance],
  ],
  [
    "scripts/lib/release-candidate-changelog.mts",
    ["full-release-validation-at-sha", "release-candidate-checklist"],
  ],
  [
    "scripts/lib/clawhub-bootstrap-artifact.mjs",
    ["clawhub-bootstrap-artifact", "verify-clawhub-published-artifact"],
  ],
  [
    "scripts/lib/plugin-npm-release.ts",
    ["test/plugin-npm-release.test.ts", "test/plugin-clawhub-release.test.ts"],
  ],
  [
    "scripts/lib/extension-source-classifier.mts",
    [
      "extension-source-classifier",
      "src/channels/plugins/contracts/channel-import-guardrails.test.ts",
    ],
  ],
  ["scripts/build-stamp.mts", ["src/infra/build-stamp.test.ts"]],
  ["scripts/run-vitest.mjs", ["run-vitest", "test-projects", "vitest-local-scheduling"]],
  ["scripts/run-vitest.mts", ["run-vitest", "test-projects", "vitest-local-scheduling"]],
  ["scripts/run-oxlint-shards.mts", ["run-oxlint", "lint-status"]],
  ["scripts/run-oxlint.mts", ["run-oxlint", "lint-status"]],
  ["scripts/run-oxlint.mjs", ["run-oxlint", "lint-status"]],
  ["scripts/run-lint.mts", ["run-oxlint", "lint-status"]],
  ["scripts/run-stylelint.mts", ["changed-lanes", "lint-status"]],
  [
    "scripts/lib/failed-trailer.mts",
    ["run-oxlint", "run-tsgo", "run-vitest", "changed-lanes", "lint-status"],
  ],
  ["scripts/lib/managed-child-process.mts", ["managed-child-process", "lint-status"]],
  ["scripts/lib/dist-artifact-ownership.mts", ["dist-artifact-ownership", "lint-status"]],
  ["scripts/lib/dist-artifact-lock.mts", ["dist-artifact-ownership", "lint-status"]],
  ["scripts/docker-e2e-rerun.mts", ["docker-e2e-helper-cli"]],
  ["scripts/openclaw-postpack.mjs", [TOOLING_VITEST_CONFIG]],
  ["scripts/package-manifest.mjs", ["test/openclaw-prepack.test.ts"]],
  ["scripts/openclaw-npm-prepublish-verify.ts", ["test/openclaw-npm-prepublish-verify.test.ts"]],
  ["scripts/lib/docker-e2e-scenarios.mts", [dockerE2e, pluginPrerelease]],
  ["scripts/lib/upgrade-survivor-policy.mjs", [dockerE2e]],
  ["scripts/lib/upgrade-survivor-scenarios.json", [dockerE2e]],
  ["scripts/e2e/kitchen-sink-rpc-walk.mts", ["kitchen-sink-rpc-walk", pluginPrerelease]],
  [
    "scripts/e2e/agents-delete-shared-workspace-docker.sh",
    [dockerE2e, changedScope, "src/commands/agents.delete.test.ts"],
  ],
  [
    "scripts/e2e/browser-cdp-snapshot-docker.sh",
    [dockerBuild, "browser-cdp-snapshot", "e2e-helper-env-limits"],
  ],
  [
    "scripts/e2e/config-reload-source-docker.sh",
    [
      dockerE2e,
      packageAcceptance,
      "fixture-config",
      "e2e-mock-config-limits",
      "src/gateway/config-reload.test.ts",
    ],
  ],
  [
    "scripts/e2e/gateway-network-docker.sh",
    [dockerBuild, dockerE2e, packageAcceptance, "gateway-network-client", changedScope],
  ],
  ["scripts/e2e/npm-telegram-live-runner.ts", ["npm-telegram-live"]],
  [
    "scripts/e2e/upgrade-survivor-docker.sh",
    [
      dockerBuild,
      dockerE2e,
      packageAcceptance,
      "upgrade-survivor-probe-gateway",
      "upgrade-survivor-assertions",
      "upgrade-survivor-mobile-pairing",
      "upgrade-survivor-recovery-cleanup",
      "openclaw-test-state",
    ],
  ],
  [
    "scripts/e2e/lib/upgrade-survivor/run.sh",
    [
      packageAcceptance,
      "upgrade-survivor-missing-load-path",
      "upgrade-survivor-assertions",
      "upgrade-survivor-mobile-pairing",
      "upgrade-survivor-recovery-cleanup",
      "upgrade-survivor-watchos-direct-node",
    ],
  ],
  [
    "scripts/e2e/lib/upgrade-survivor/watchos-direct-node.mjs",
    ["upgrade-survivor-watchos-direct-node"],
  ],
  [
    "scripts/e2e/lib/upgrade-survivor/mobile-pairing-client.mts",
    ["upgrade-survivor-mobile-pairing"],
  ],
  [
    "scripts/e2e/lib/upgrade-survivor/recovery-cleanup-fixture.mjs",
    ["upgrade-survivor-recovery-cleanup"],
  ],
  [
    "scripts/e2e/bundled-plugin-install-uninstall-docker.sh",
    [dockerBuild, dockerE2e, pluginPrerelease],
  ],
  ["scripts/e2e/lib/plugin-update/corrupt-update-scenario.sh", ["plugin-update-unchanged-docker"]],
  ["scripts/e2e/lib/plugin-update/probe.mjs", ["plugin-update-unchanged-docker"]],
  ["scripts/e2e/lib/plugin-update/unchanged-scenario.sh", ["plugin-update-unchanged-docker"]],
  [
    "scripts/e2e/update-corrupt-plugin-docker.sh",
    [dockerBuild, dockerE2e, packageAcceptance, "plugin-update-unchanged-docker"],
  ],
  ["scripts/e2e/plugins-docker.sh", [dockerBuild, dockerE2e, "plugins-assertions"]],
  [
    "scripts/e2e/release-user-journey-docker.sh",
    [dockerBuild, dockerE2e, packageAcceptance, "release-user-journey-assertions"],
  ],
  [
    "scripts/e2e/openai-image-auth-docker.sh",
    [
      dockerBuild,
      dockerE2e,
      "openai-image-auth-docker-client",
      "extensions/openai/image-generation-provider.test.ts",
    ],
  ],
  ["scripts/e2e/lib/openai-chat-tools/client.mjs", [openaiChatToolsE2e]],
  [
    "scripts/e2e/lib/openai-web-search-minimal/client.mjs",
    ["test/e2e/qa-lab/runtime/openai-web-search-minimal.e2e.test.ts"],
  ],
  ["scripts/e2e/qr-import-docker.sh", [dockerBuild]],
]);

export const SEMANTIC_TOOLING_TARGET_PATTERNS: Array<[RegExp, string[]]> = [
  [
    /^test\/tsconfig\/tsconfig\.test\.root(?:\.(?:tooling|scripts|e2e|other))?\.json$/u,
    ["tsgo-core-test-shards", "changed-lanes"],
  ],
  [
    /^(?:git-hooks\/pre-commit|scripts\/pre-commit\/(?:guard-staged-content\.mjs|filter-staged-files\.mjs|format-staged\.sh|run-node-tool\.sh)|test\/git-hooks-pre-commit\.test-support\.ts)$/u,
    ["test/git-hooks-pre-commit.test.ts", "test/git-hooks-pre-commit-boundaries.test.ts"],
  ],
  [
    /^scripts\/pr$/u,
    [
      "pr-merge",
      "pr-merge-outcome",
      "pr-merge-qualified-refusal",
      "pr-operation-lock",
      "pr-wrapper-workflow",
      "pr-wrapper-anchor",
      "pr-wrapper-dependencies",
    ],
  ],
  [
    /^scripts\/pr-lib\/crabbox-gate-contract\.mjs$/u,
    ["pr-crabbox-gate-publisher", "pr-crabbox-merge-bypass"],
  ],
  [
    /^scripts\/pr-lib\/crabbox-gate-plan\.mts$/u,
    ["pr-crabbox-gate-plan", "pr-crabbox-gate-publisher", "pr-prepare-gates"],
  ],
  [
    /^scripts\/pr-lib\/crabbox-merge-bypass\.sh$/u,
    ["pr-crabbox-merge-bypass", "pr-merge", "pr-merge-outcome"],
  ],
  [/^scripts\/lib\/windows-taskkill\.mjs$/u, ["managed-child-process", "run-with-env"]],
  [
    /^scripts\/lib\/config-boundary-guard\.mts$/u,
    [
      "src/plugins/contracts/config-boundary-guard.test.ts",
      "src/plugins/contracts/deprecated-internal-config-api.test.ts",
    ],
  ],
  [/^scripts\/ci-check-plan\.mts$/u, ["ci-check-plan", ...WORKFLOW_PLANNING_TEST_FILES]],
  [
    /^\.github\/workflows\/ci\.yml$/u,
    [
      workflowGuards,
      ...WORKFLOW_PLANNING_TEST_FILES,
      workflowEvidence,
      "changed-lanes",
      "check-workflows",
      "plugin-contract-test-plan",
      pluginPrerelease,
      "verify-pr-hosted-gates",
    ],
  ],
  [
    /^\.github\/workflows\/ci-check-testbox\.yml$/u,
    [workflowGuards, packageAcceptance, "changed-lanes"],
  ],
  [/^\.github\/workflows\/ci-check-arm-testbox\.yml$/u, [workflowGuards, packageAcceptance]],
  [/^\.github\/workflows\/crabbox-hydrate\.yml$/u, [workflowGuards, packageAcceptance]],
  [
    /^\.github\/workflows\/ci-build-artifacts-testbox\.yml$/u,
    [packageAcceptance, workflowGuards, ...WORKFLOW_PLANNING_TEST_FILES],
  ],
  [
    /^\.github\/workflows\/full-release-validation\.yml$/u,
    [
      "src/dockerfile.test.ts",
      "full-release-validation-state",
      "full-release-validation-at-sha",
      "full-release-candidate-reuse",
      "find-reusable-release-validation",
      "openclaw-npm-extended-stable-full-validation-workflow",
      "release-no-push-workflow",
      "release-ci-summary",
      packageAcceptance,
      pluginPrerelease,
      "check-workflows",
    ],
  ],
  [
    /^\.github\/workflows\/full-release-candidate\.yml$/u,
    ["full-release-candidate-reuse", packageAcceptance, "check-workflows", workflowGuards],
  ],
  [
    /^\.github\/workflows\/openclaw-release-checks\.yml$/u,
    [packageAcceptance, crossOsReleaseChecks, pluginPrerelease, installDocker, workflowEvidence],
  ],
  [
    /^\.github\/workflows\/docker-release(?:-prepare)?\.yml$/u,
    [
      "src/dockerfile.test.ts",
      "docker-channel-promote",
      "docker-release-artifacts",
      "vercel-container-registry-publish",
    ],
  ],
  [/^\.github\/workflows\/install-smoke\.yml$/u, ["install-smoke-no-push-workflow", installDocker]],
  [
    /^\.github\/workflows\/openclaw-performance\.yml$/u,
    ["openclaw-performance-workflow", "openclaw-performance-git-lifecycle"],
  ],
  [/^\.github\/workflows\/linux-app-release\.yml$/u, ["release-workflow-git-lifecycle"]],
  [
    /^\.github\/workflows\/macos-release\.yml$/u,
    ["release-workflow-git-lifecycle", packageAcceptance],
  ],
  [
    /^\.github\/workflows\/npm-placeholder-bootstrap\.yml$/u,
    ["release-workflow-git-lifecycle", "npm-placeholder-publication"],
  ],
  [/^\.github\/workflows\/plugin-prerelease\.yml$/u, [pluginPrerelease]],
  [/^\.github\/workflows\/tui-pty\.yml$/u, [packageAcceptance]],
  [
    /^\.github\/workflows\/openclaw-cross-os-release-checks-reusable\.yml$/u,
    [crossOsReleaseChecks, "openclaw-cross-os-release-workflow", packageAcceptance],
  ],
  [
    /^\.github\/workflows\/openclaw-release-publish\.yml$/u,
    [packageAcceptance, "docker-release-artifacts", "vercel-container-registry-publish"],
  ],
  [/^\.github\/workflows\/package-acceptance\.yml$/u, [packageAcceptance]],
  [
    /^\.github\/workflows\/vercel-container-registry-publish\.yml$/u,
    [
      "container-registry-readback",
      "docker-channel-promote",
      "release-plan-producer",
      "vercel-container-registry-publish",
    ],
  ],
  [
    /^\.github\/workflows\/plugin-clawhub-new\.yml$/u,
    [packageAcceptance, "plugin-clawhub-new-workflow"],
  ],
  [
    /^\.github\/workflows\/openclaw-npm-release\.yml$/u,
    [npmPostpublish, "openclaw-npm-extended-stable-workflow", packageAcceptance],
  ],
  [
    /^\.github\/workflows\/(?:auto-response|clawsweeper-dispatch|labeler|stale)\.yml$/u,
    [workflowGuards],
  ],
  [
    new RegExp(
      [
        "^\\.github\\/workflows\\/mantis-(?:discord-(?:smoke|status-reactions|",
        "thread-attachment)|slack-desktop-smoke)\\.yml$",
      ].join(""),
      "u",
    ),
    [packageAcceptance, workflowGuards],
  ],
  [
    /^\.github\/(?:workflows\/mantis-web-ui-chat-proof\.yml|actions\/mantis-validate-trusted-ref\/action\.yml)$/u,
    ["mantis-web-ui-chat-proof-workflow", packageAcceptance, workflowGuards],
  ],
  [/^\.github\/workflows\/android-release\.yml$/u, [packageAcceptance, workflowGuards]],
  [
    /^\.github\/workflows\/(?:qa-profile-evidence|maturity-scorecard|mantis-discord-(?:status-reactions|thread-attachment))\.yml$/u,
    [workflowEvidence],
  ],
  [
    /^\.github\/(?:actions\/(?:ensure-base-commit|git-owner|publish-generated-pr|mantis-validate-trusted-ref)\/|workflows\/(?:workflow-sanity|qa-profile-evidence|maturity-scorecard|docs-agent|docs-sync-publish|openclaw-performance|linux-app-release|macos-release|npm-placeholder-bootstrap|plugin-clawhub-release|plugin-npm-release|mantis-(?:discord-(?:smoke|status-reactions|thread-attachment)|slack-desktop-smoke|web-ui-chat-proof))\.yml$)/u,
    [
      "ci-git-owner",
      "ci-linux-git",
      "ci-platform-checkout",
      "src/scripts/ci-changed-scope.git-owner.test.ts",
    ],
  ],
  [/^\.github\/actions\/publish-generated-pr\//u, [workflowGuards]],
  [/^tsconfig\.scripts\.json$/u, ["changed-lanes", "test-projects"]],
  [/^scripts\/test-projects\.test-support\.mts$/u, ["test-projects"]],
  [/^scripts\/ci-changed-scope\.mjs$/u, [...changedScopeTests, "control-ui-i18n"]],
  [/^scripts\/check-changed\.(?:mjs|mts)$/u, ["changed-lanes"]],
  [/^scripts\/changed-lanes\.(?:mjs|mts)$/u, ["changed-lanes"]],
  [
    /^scripts\/(?:lib\/tsx-cli-shim|tsx)\.mjs$/u,
    ["direct-run-entrypoints", "lint-status", "local-check-runtime"],
  ],
  [/^scripts\/(?:generate-prompt-snapshots|prompt-snapshot-files)\.ts$/u, ["prompt-snapshots"]],
  [/^scripts\/e2e\/npm-telegram-live-docker\.sh$/u, ["npm-telegram-live"]],
  [
    /^scripts\/package-openclaw-for-docker\.m[jt]s$/u,
    ["test/e2e/qa-lab/runtime/package-openclaw-for-docker.e2e.test.ts"],
  ],
  [/^scripts\/run-node\.(?:mjs|mts)$/u, [runNode]],
  [/^scripts\/ios-write-swift-filelist\.m[jt]s$/u, ["ios-run"]],
  [
    /^scripts\/pr-lib\/(?:merge(?:-outcome)?\.sh|merge-(?:legacy|pre-dispatch)-refusal\.mjs)$/u,
    ["pr-merge", "pr-merge-outcome", "pr-merge-pre-dispatch-refusal", "pr-merge-qualified-refusal"],
  ],
  [/^scripts\/plugin-clawhub-publish\.sh$/u, ["test/plugin-clawhub-release.test.ts"]],
  [/^scripts\/openclaw-npm-postpublish-verify\.ts$/u, [npmPostpublish]],
  [
    /^scripts\/install\.ps1$/u,
    ["install-ps1", "website-installer-sync-workflow", crossOsReleaseChecks, changedScope],
  ],
  [
    /^scripts\/(?:crabbox-wrapper(?:-providers)?|crabbox-routing-policy|testbox-lease-freshness)\.mts$/u,
    ["crabbox-wrapper"],
  ],
  [/^scripts\/crabbox-wrapper\.mjs$/u, ["crabbox-wrapper"]],
  [
    /^scripts\/copy-bundled-plugin-metadata\.(?:mjs|mts)$/u,
    ["src/plugins/copy-bundled-plugin-metadata.test.ts", runNode],
  ],
  [
    /^scripts\/github\/run-openclaw-cross-os-release-checks\.sh$/u,
    ["openclaw-cross-os-release-workflow"],
  ],
  [
    /^scripts\/(?:write-plugin-sdk-entry-dts\.ts|lib\/local-check-runtime\.mts)$/u,
    [
      "test/scripts/write-plugin-sdk-entry-dts.test.ts",
      "build-all",
      "declaration-stage",
      "tsdown-build",
      "prepare-extension-package-boundary-artifacts",
    ],
  ],
  [/^scripts\/pr-lib\/worktree\.sh$/u, ["test/vitest/vitest.tooling.config.ts"]],
  [/^scripts\/dev\/gateway-smoke\.ts$/u, ["test/e2e/qa-lab/runtime/gateway-smoke.e2e.test.ts"]],
  [/^scripts\/e2e\/mock-openai-server\.mjs$/u, ["e2e-mock-config-limits"]],
  [/^apps\/android\/scripts\/build-release-artifacts\.ts$/u, ["android-release-artifacts"]],
  [
    new RegExp(
      [
        "^scripts\\/(?:auth-monitor|mobile-reauth|setup-auth-system|",
        "termux-(?:auth-widget|quick-auth|sync-widget))\\.sh$|",
        "^scripts\\/systemd\\/openclaw-auth-monitor\\.(?:service|timer)$",
      ].join(""),
      "u",
    ),
    ["auth-monitor"],
  ],
  [/^scripts\/native-(?:app-i18n|i18n-inventory)\.ts$/u, ["native-app-i18n", workflowGuards]],
  [
    /^scripts\/github\/(?:dependency-guard|guard-shared)\.mjs$/u,
    ["dependency-guard-script", "security-review-workflow"],
  ],
  [
    /^scripts\/github\/(?:security-sensitive-guard|guard-shared)\.mjs$/u,
    ["security-sensitive-guard-script", "security-review-workflow"],
  ],
  [
    /^\.github\/workflows\/security-review\.yml$/u,
    ["security-review-workflow", "security-review-event", "security-review-script", workflowGuards],
  ],
  [/^scripts\/github\/(?:security-review|schema-floor-guard)\.mjs$/u, ["security-review-script"]],
  [
    /^scripts\/(?:github\/(?:dependency-manifests|guard-review|security-review-policy)|lib\/release-version)\.mjs$/u,
    [
      "dependency-guard-script",
      "security-sensitive-guard-script",
      "security-review-script",
      "security-review-admission",
      "security-review-workflow",
      "pr-merge-prior-ci",
    ],
  ],
  [/^scripts\/github\/guard-shared\.mjs$/u, ["security-review-script", "security-review-event"]],
  [/^scripts\/plugin-clawhub-release-check\.ts$/u, ["release-wrapper-scripts"]],
  [
    /^scripts\/generate-runtime-sidecar-paths-baseline\.ts$/u,
    ["src/plugins/bundled-plugin-metadata.test.ts"],
  ],
  [
    /^scripts\/lib\/guard-inventory-utils\.mjs$/u,
    [
      "test/plugin-extension-import-boundary.test.ts",
      "test/architecture-smells.test.ts",
      "test/test-helper-extension-import-boundary.test.ts",
      "extension-import-boundary-checker",
      "web-fetch-provider-boundary",
      "src/plugins/contracts/plugin-sdk-subpaths.test.ts",
    ],
  ],
  [
    /^scripts\/check-workflows\.mts$/u,
    ["check-composite-action-input-interpolation", "check-no-conflict-markers", workflowGuards],
  ],
  [/^apps\/android\/fastlane\/Fastfile$/u, ["android-release-fastlane-gates"]],
  [
    /^apps\/ios\/fastlane\/Fastfile$/u,
    ["ios-release-fastlane-gates", "ios-release-screenshot-upload"],
  ],
  [/^scripts\/ios-release-cut\.(?:sh|ts)$/u, ["ios-release-plan"]],
  [/^scripts\/ios-release-prepare\.sh$/u, ["ios-release-prepare", "ios-release-wrapper-args"]],
  [
    /^scripts\/lib\/bundled-runtime-sidecar-paths\.json$/u,
    [
      "src/plugins/bundled-plugin-metadata.test.ts",
      "src/infra/update-global.test.ts",
      "src/infra/update-runner.test.ts",
      npmPostpublish,
    ],
  ],
  [/^scripts\/lib\/android-version\.ts$/u, ["android-version"]],
  [
    /^scripts\/lib\/docker-e2e-plan\.(?:mjs|mts)$/u,
    [dockerE2e, "docker-all-scheduler", pluginPrerelease],
  ],
  [
    new RegExp(
      [
        "^scripts\\/lib\\/plugin-sdk-(?:deprecated-barrel-subpaths|entrypoints|",
        "private-local-only-subpaths)\\.json$",
      ].join(""),
      "u",
    ),
    pluginSdkEntryOwners,
  ],
  [
    /^scripts\/lib\/plugin-sdk-deprecated-public-subpaths\.json$/u,
    [
      "check-deprecated-api-usage",
      "src/plugins/contracts/plugin-sdk-package-contract-guardrails.test.ts",
      "plugin-sdk-surface-report",
      "build-all",
    ],
  ],
  [/^scripts\/lib\/plugin-sdk-entries\.(?:mjs|mts)$/u, pluginSdkEntryOwners],
  [
    /^scripts\/lib\/official-external-channel-(?:catalog|seed)\.json$/u,
    [
      "src/plugins/official-external-plugin-catalog.test.ts",
      releaseCheck,
      "test/official-channel-catalog.test.ts",
    ],
  ],
  [
    /^scripts\/lib\/official-external-provider-catalog\.json$/u,
    ["src/plugins/official-external-plugin-catalog.test.ts", releaseCheck],
  ],
  [
    /^scripts\/lib\/official-external-plugin-catalog\.json$/u,
    ["src/plugins/official-external-plugin-catalog.test.ts", releaseCheck],
  ],
  [
    /^scripts\/lib\/workspace-bootstrap-smoke\.mts$/u,
    [releaseCheck, "test/openclaw-npm-release-check.test.ts"],
  ],
  [/^scripts\/lib\/extension-test-plan\.(?:mjs|mts)$/u, ["test-extension"]],
  [
    /^scripts\/lib\/recommended-tool-installs\.json$/u,
    ["src/plugins/recommended-tool-installs.test.ts", releaseCheck],
  ],
  [/^scripts\/docker\/install-sh-common\/version-parse\.sh$/u, [installDocker]],
  [
    /^scripts\/lib\/local-build-metadata(?:-paths)?\.(?:mjs|mts)$/u,
    [
      "src/infra/build-stamp.test.ts",
      "runtime-postbuild-stamp",
      runNode,
      "src/infra/package-dist-inventory.test.ts",
      releaseCheck,
      "test/openclaw-npm-release-check.test.ts",
      "check-gateway-watch-regression",
      "check-openclaw-package-tarball",
      crossOsReleaseChecks,
    ],
  ],
  [
    /^scripts\/lib\/package-dist-imports\.mjs$/u,
    [
      "check-package-dist-imports",
      "check-openclaw-package-tarball",
      "postinstall-bundled-plugins",
      releaseCheck,
    ],
  ],
  [
    /^scripts\/lib\/build-metadata\.sh$/u,
    [
      "test/scripts/docker-setup.test.ts",
      "apple-release-source-check",
      "ios-version",
      "package-mac-app",
      installDocker,
    ],
  ],
  [
    /^scripts\/lib\/(?:mac-disk-image|plistbuddy)\.sh$/u,
    ["create-dmg", "package-mac-app", "package-mac-dist"],
  ],
  [
    /^scripts\/lib\/swift-toolchain\.sh$/u,
    ["package-mac-app", "package-mac-dist", "xcode-test-logs"],
  ],
  [/^scripts\/stage-cua-driver-macos\.sh$/u, ["package-mac-app"]],
  [
    /^scripts\/(stage-cloudflared-macos\.sh|lib\/cloudflared-macos\.json)$/u,
    ["stage-cloudflared-macos", "package-mac-app"],
  ],
  [
    /^scripts\/lib\/npm-publish-plan\.mjs$/u,
    [
      "test/npm-publish-plan.test.ts",
      "test/openclaw-npm-release-check.test.ts",
      npmPostpublish,
      "test/plugin-npm-release.test.ts",
      "test/plugin-clawhub-release.test.ts",
      "release-upgrade-baseline",
      "android-version",
      "ios-version",
      "upgrade-survivor-baselines",
      "upgrade-survivor-config-recipe",
    ],
  ],
  [/^scripts\/lib\/npm-pack-budget\.mts$/u, [releaseCheck, installDocker]],
  [
    /^scripts\/lib\/actions-artifact-archive\.mjs$/u,
    ["full-release-candidate-reuse", "plugin-publication-artifact"],
  ],
  [
    /^scripts\/(?:lib\/)?full-release-candidate-reuse\.(?:mjs|d\.mts)$/u,
    ["full-release-candidate-reuse"],
  ],
  [
    /^scripts\/lib\/static-extension-assets\.(?:mjs|mts)$/u,
    ["bundled-plugin-assets", "runtime-postbuild", runNode, "plugin-npm-runtime-build-args"],
  ],
  [
    /^scripts\/lib\/plugin-npm-runtime-build\.(?:mjs|mts)$/u,
    ["plugin-npm-runtime-build-args", "test/plugin-npm-runtime-build.test.ts"],
  ],
  [/^scripts\/lib\/run-node\.(?:mjs|mts)$/u, [runNode]],
  [
    /^\.agents\/skills\/openclaw-changelog-update\/scripts\/verify-release-notes\.mjs$/u,
    ["release-notes-ledger", "verify-release-notes"],
  ],
  [
    /^scripts\/e2e\/lib\/docker-stats\/assert-resource-ceiling\.mjs$/u,
    ["docker-stats-resource-ceiling"],
  ],
  [
    /^scripts\/e2e\/mcp-channels-docker\.sh$/u,
    [dockerBuild, "docker-e2e-observability", dockerE2e, pluginPrerelease],
  ],
  [
    /^scripts\/e2e\/cron-mcp-cleanup-docker\.sh$/u,
    [dockerBuild, "docker-e2e-observability", dockerE2e, pluginPrerelease],
  ],
  [
    /^scripts\/e2e\/(?:mcp-code-mode-gateway-(?:live-)?docker|lib\/mcp-code-mode\/scenario)\.sh$/u,
    [dockerBuild, dockerE2e, pluginPrerelease, "mcp-code-mode-gateway-client"],
  ],
  [
    /^scripts\/e2e\/agent-bundle-mcp-tools-docker\.sh$/u,
    [
      dockerBuild,
      dockerE2e,
      pluginPrerelease,
      "src/agents/agent-bundle-mcp-runtime.test.ts",
      "src/agents/agent-bundle-mcp-tools.materialize.test.ts",
    ],
  ],
  [/^scripts\/lib\/tsgo-sparse-guard\.(?:mjs|mts)$/u, ["run-tsgo", "changed-lanes"]],
  [
    new RegExp(
      [
        "^(?:scripts\\/materialize-clawhub-cli\\.sh|",
        "\\.github\\/release\\/clawhub-cli\\/package(?:-lock)?\\.json)$",
      ].join(""),
      "u",
    ),
    [packageAcceptance, "plugin-clawhub-new-workflow"],
  ],
  [
    new RegExp(
      [
        "^(?:scripts\\/materialize-vercel-cli\\.sh|",
        "\\.github\\/release\\/vercel-cli\\/package(?:-lock)?\\.json)$",
      ].join(""),
      "u",
    ),
    ["test/scripts/vercel-container-registry-publish.test.ts"],
  ],
  [
    /^scripts\/lib\/generated-text-asset\.mts$/u,
    ["build-diffs-viewer-runtime", "bundled-plugin-assets"],
  ],
  [/^scripts\/check-plugin-npm-runtime-builds\.mts$/u, ["plugin-npm-runtime-build-args"]],
  [
    /^scripts\/install\.sh$/u,
    [
      "install-sh",
      installDocker,
      "website-installer-sync-workflow",
      crossOsReleaseChecks,
      changedScope,
    ],
  ],
  [
    /^scripts\/sparkle-build\.ts$/u,
    ["test/appcast.test.ts", releaseCheck, "package-mac-app", "package-mac-dist"],
  ],
  [
    /^test\/vitest\/vitest\.contracts-paths\.mjs$/u,
    [
      "test-projects",
      "test/vitest-projects-config.test.ts",
      "test/vitest/vitest.contracts-channel-surface.config.ts",
      "test/vitest/vitest.contracts-channel-config.config.ts",
      "test/vitest/vitest.contracts-channel-registry.config.ts",
      "test/vitest/vitest.contracts-channel-session.config.ts",
    ],
  ],
  [/^scripts\/e2e\/openai-chat-tools-docker\.sh$/u, [openaiChatToolsE2e, dockerE2e]],
  [
    /^scripts\/e2e\/session-runtime-context-docker\.sh$/u,
    [
      dockerE2e,
      "src/agents/embedded-agent-runner/run/runtime-context-prompt.test.ts",
      "src/agents/embedded-agent-runner/transcript-rewrite.test.ts",
    ],
  ],
  [
    new RegExp(
      [
        "^scripts\\/e2e\\/(?!(?:config-reload-source|",
        "kitchen-sink-(?:plugin|rpc)|npm-telegram-live|onboard|openai-chat-tools|",
        "plugin-lifecycle-matrix|release-media-memory|session-runtime-context|",
        "update-corrupt-plugin)-docker\\.sh$).+-docker\\.sh$",
      ].join(""),
      "u",
    ),
    [dockerBuild, dockerE2e],
  ],
  [/^scripts\/e2e\/kitchen-sink-rpc-docker\.sh$/u, [dockerBuild, pluginPrerelease]],
  [/^scripts\/e2e\/kitchen-sink-plugin-docker\.sh$/u, [dockerBuild, pluginPrerelease]],
  [/^scripts\/e2e\/plugin-lifecycle-matrix-docker\.sh$/u, [dockerBuild]],
  [
    /^scripts\/e2e\/release-media-memory-docker\.sh$/u,
    [dockerE2e, "release-media-memory-scenario"],
  ],
  [/^scripts\/e2e\/codex-media-path-docker\.sh$/u, ["codex-media-path-client"]],
  [/^scripts\/e2e\/live-plugin-tool-docker\.sh$/u, ["live-plugin-tool-assertions"]],
  [/^scripts\/e2e\/onboard-docker\.sh$/u, [dockerBuild, "openclaw-test-state"]],
  [
    new RegExp(
      [
        "^scripts\\/e2e\\/(?:codex-npm-plugin-live|config-reload-source|",
        "gateway-network|npm-onboard-channel-agent|doctor-install-switch|",
        "update-channel-switch|skill-install|upgrade-survivor|",
        "update-corrupt-plugin|release-(?:plugin-marketplace|typed-onboarding|",
        "upgrade-user-journey|user-journey)|plugin-binding-command-escape)-docker",
        "\\.sh$",
      ].join(""),
      "u",
    ),
    [packageAcceptance],
  ],
  [
    /^scripts\/e2e\/npm-onboard-channel-agent-docker\.sh$/u,
    ["npm-onboard-channel-agent-assertions"],
  ],
  [/^scripts\/docker\/cleanup-smoke\/Dockerfile$/u, [dockerCache, dockerDigests, dockerBuild]],
  [
    /^scripts\/docker\/install-sh-(?:e2e|nonroot|smoke)\/Dockerfile$/u,
    [dockerCache, dockerDigests, installDocker],
  ],
  [
    /^scripts\/docker\/sandbox\/Dockerfile$/u,
    [dockerCache, dockerDigests, "src/dockerfile.test.ts"],
  ],
  [
    /^scripts\/docker\/sandbox\/Dockerfile\.browser$/u,
    [dockerCache, dockerDigests, "src/agents/sandbox/browser.create.test.ts"],
  ],
  [/^scripts\/docker\/sandbox\/Dockerfile\.common$/u, [dockerCache]],
  [/^scripts\/e2e\/Dockerfile$/u, [dockerCache, dockerDigests, dockerBuild, dockerE2e]],
  [
    /^scripts\/e2e\/plugin-binding-command-escape\.Dockerfile$/u,
    [dockerDigests, dockerBuild, dockerE2e],
  ],
  [
    new RegExp(
      [
        "^(?:scripts\\/e2e|test\\/e2e\\/qa-lab\\/runtime)\\/agent-bundle-mcp-tools-doc",
        "ker(?:-client)?\\.(?:sh|ts)$",
      ].join(""),
      "u",
    ),
    [
      "src/agents/agent-bundle-mcp-runtime.test.ts",
      "src/agents/agent-bundle-mcp-tools.materialize.test.ts",
    ],
  ],
  [
    /^test\/e2e\/qa-lab\/runtime\/system-agent-first-run-docker-client\.ts$/u,
    [
      "src/cli/program/register.onboard.test.ts",
      "src/cli/run-main.test.ts",
      "src/cli/run-main.exit.test.ts",
      "src/commands/system-agent-with-inference.test.ts",
      "src/system-agent/assistant.configured.test.ts",
      "src/system-agent/assistant.test.ts",
      "src/system-agent/system-agent.test.ts",
      "src/system-agent/operations.test.ts",
      "src/system-agent/overview.test.ts",
      "src/system-agent/audit.test.ts",
    ],
  ],
  [
    /^scripts\/e2e\/system-agent-first-run-spec\.json$/u,
    ["src/system-agent/operations.test.ts", "src/system-agent/audit.test.ts"],
  ],
  [
    /^scripts\/e2e\/system-agent-rescue-docker-client\.ts$/u,
    [
      "src/system-agent/rescue-policy.test.ts",
      "src/system-agent/rescue-message.test.ts",
      "src/system-agent/operations.test.ts",
      "src/system-agent/audit.test.ts",
    ],
  ],
  [
    /^scripts\/e2e\/session-runtime-context-docker(?:-client)?\.(?:sh|ts)$/u,
    [
      "src/agents/embedded-agent-runner/run/runtime-context-prompt.test.ts",
      "src/agents/embedded-agent-runner/transcript-rewrite.test.ts",
    ],
  ],
  [
    new RegExp(
      [
        "^(?:scripts\\/e2e\\/(?!(?:cron-mcp-cleanup-docker-client\\.ts)$)(?:agent-bu",
        "ndle-mcp-tools|mcp-[^/]+-docker|cron-mcp-cleanup-docker|",
        "bundled-plugin-install-uninstall|plugin-update-unchanged).+|",
        "test\\/e2e\\/qa-lab\\/runtime\\/mcp-channels-docker-client\\.ts)$",
      ].join(""),
      "u",
    ),
    [pluginPrerelease, dockerE2e],
  ],
  [
    new RegExp(
      [
        "^(?:scripts\\/e2e\\/mcp-code-mode-gateway-(?:docker|live-docker|",
        "docker-client).+|scripts\\/mcp-code-mode-gateway-e2e\\.ts)$",
      ].join(""),
      "u",
    ),
    ["mcp-code-mode-gateway-client"],
  ],
  [
    /^scripts\/e2e\/(?:mcp-channels|cron-cli|cron-mcp-cleanup)-docker\.sh$/u,
    ["docker-e2e-observability"],
  ],
  [
    /^scripts\/e2e\/cron-mcp-cleanup-docker-client\.ts$/u,
    [
      "cron-mcp-cleanup-docker-client",
      "src/gateway/server.cron.test.ts",
      "src/gateway/server-methods/agent.test.ts",
      "src/cron/isolated-agent/run.fast-mode.test.ts",
      "src/cron/active-jobs-manual-run.test.ts",
    ],
  ],
  [/^scripts\/e2e\/cron-mcp-cleanup-docker\.sh$/u, ["cron-mcp-cleanup-docker-client"]],
  [
    /^test\/e2e\/qa-lab\/runtime\/mcp-channels\.fixture\.ts$/u,
    ["test/e2e/qa-lab/runtime/mcp-gateway-transport.e2e.test.ts", "cron-mcp-cleanup-docker-client"],
  ],
  [
    /^scripts\/e2e\/lib\/auth-profile-store-assertions\.mjs$/u,
    ["release-scenarios-assertions", "npm-onboard-channel-agent-assertions"],
  ],
  [
    /^scripts\/lib\/plugin-npm-package-manifest\.(?:mjs|mts)$/u,
    ["plugin-npm-package-manifest-args", "test/plugin-npm-package-manifest.test.ts"],
  ],
  [
    /^scripts\/e2e\/lib\/release-assertion-files\.mjs$/u,
    ["release-scenarios-assertions", "release-user-journey-assertions"],
  ],
  [/^scripts\/e2e\/lib\/fixtures\/config\.mjs$/u, ["fixture-config"]],
  [/^scripts\/e2e\/lib\/fixtures\/plugins\.mjs$/u, ["fixture-plugin-commands"]],
  [
    /^scripts\/e2e\/lib\/codex-app-server-fixture\.mjs$/u,
    ["codex-media-path-client", "test/e2e/qa-lab/runtime/codex-auth-product-proof.e2e.test.ts"],
  ],
  [
    /^scripts\/e2e\/lib\/incremental-line-reader\.mjs$/u,
    [
      "incremental-line-reader",
      "config-reload-log-scanner",
      "codex-media-path-client",
      "test/e2e/qa-lab/runtime/codex-auth-product-proof.e2e.test.ts",
    ],
  ],
  [
    /^scripts\/e2e\/lib\/fixture\.mjs$/u,
    ["fixture-config", "fixtures-workspace", "fixture-plugin-commands"],
  ],
  [
    /^test\/e2e\/qa-lab\/runtime\/openai-image-auth-docker-client\.ts$/u,
    [
      "openai-image-auth-docker-client",
      "extensions/openai/image-generation-provider.test.ts",
      "src/image-generation/openai-compatible-image-provider.test.ts",
    ],
  ],
  [
    /^test\/e2e\/qa-lab\/runtime\/codex-auth-app-server\.fixture\.mjs$/u,
    ["test/e2e/qa-lab/runtime/codex-auth-product-proof.e2e.test.ts"],
  ],
  [
    /^scripts\/e2e\/lib\/openai-web-search-minimal\/(?:mock-server\.mjs|scenario\.sh)$/u,
    [
      "test/e2e/qa-lab/runtime/openai-web-search-minimal.e2e.test.ts",
      "test/e2e/qa-lab/runtime/openai-web-search-minimal-assertions.e2e.test.ts",
    ],
  ],
  [
    /^scripts\/e2e\/lib\/openwebui\/http-probe\.mjs$/u,
    ["test/e2e/qa-lab/runtime/openwebui-probe.e2e.test.ts"],
  ],
  [
    /^scripts\/e2e\/(?:browser-cdp-snapshot-docker\.sh|lib\/env-limits\.mjs)$/u,
    ["e2e-helper-env-limits"],
  ],
  [/^scripts\/e2e\/skill-install-docker\.sh$/u, ["e2e-shell-tempfiles"]],
  [/^scripts\/e2e\/npm-onboard-channel-agent-docker\.sh$/u, [pluginPrerelease]],
  [
    /^scripts\/e2e\/lib\/clawhub-fixture-server\.cjs$/u,
    ["clawhub-fixture-server", pluginPrerelease],
  ],
  [
    /^scripts\/e2e\/lib\/codex-media-path\/jsonl-request-tail\.mts$/u,
    ["codex-media-path-client", "test/e2e/qa-lab/runtime/codex-auth-product-proof.e2e.test.ts"],
  ],
  [
    /^scripts\/e2e\/lib\/codex-npm-plugin-live\/assertions\.mjs$/u,
    ["codex-install-assertions", dockerBuild],
  ],
  [
    /^scripts\/e2e\/(?:lib\/openai-chat-tools\/scenario\.sh|openai-chat-tools-docker\.sh)$/u,
    [openaiChatToolsE2e],
  ],
  [/^scripts\/e2e\/lib\/openai-chat-tools\/write-config\.mjs$/u, [openaiChatToolsE2e]],
  [
    /^scripts\/e2e\/openai-web-search-minimal-docker\.sh$/u,
    [
      "test/e2e/qa-lab/runtime/openai-web-search-minimal.e2e.test.ts",
      "test/e2e/qa-lab/runtime/openai-web-search-minimal-assertions.e2e.test.ts",
    ],
  ],
  [
    /^scripts\/e2e\/openwebui-docker\.sh$/u,
    ["test/e2e/qa-lab/runtime/openwebui-probe.e2e.test.ts", "fixture-config"],
  ],
];
