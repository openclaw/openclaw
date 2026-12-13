// Vitest ui e2e config wires the ui e2e test shard.
import { fileURLToPath } from "node:url";
import { defineConfig, type TestUserConfig } from "vitest/config";
import { intersectIncludePatterns } from "./vitest.include-patterns.ts";
import {
  loadPatternListFromEnv,
  matchesVitestGlob,
  narrowIncludePatternsForCli,
  vitestE2eTestGlob,
} from "./vitest.pattern-file.ts";
import { createVitestProjectCachePlugin } from "./vitest.performance-config.ts";
import { sharedVitestConfig } from "./vitest.shared.config.ts";
import { UiE2eSequencer } from "./vitest.ui-e2e.sequencer.ts";
import {
  controlUiE2eTestGlobs,
  resolveUiTypeScriptPath,
  uiE2eRealGatewayTestFiles,
} from "./vitest.ui-paths.mjs";

const uiE2eIncludePatterns = [
  ...controlUiE2eTestGlobs,
  ...uiE2eRealGatewayTestFiles.filter(
    (file) => !controlUiE2eTestGlobs.some((pattern) => matchesVitestGlob(file, pattern)),
  ),
];

// These files own their server instead of leasing the global production bundle.
// Keep any shared source-module optimizer cache under one worker.
export const uiE2ePrivateServerTestFiles = [
  "ui/src/e2e/access-recovery-uses.e2e.test.ts",
  "ui/src/e2e/activity-run-inspector.real-gateway.e2e.test.ts",
  "ui/src/e2e/agent-file-lifecycle.real-gateway.e2e.test.ts",
  "ui/src/e2e/agents-settings-delete.e2e.test.ts",
  "ui/src/e2e/background-work.real-gateway.e2e.test.ts",
  "ui/src/e2e/boot-module-boundaries.e2e.test.ts",
  "ui/src/e2e/browser-dictation-recovery.real-gateway.e2e.test.ts",
  "ui/src/e2e/browser-pair-code.real-gateway.e2e.test.ts",
  "ui/src/e2e/browser-talk-end-detach.real-gateway.e2e.test.ts",
  "ui/src/e2e/build-info-unicode.e2e.test.ts",
  "ui/src/e2e/chat-agent-avatar.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-attachment-reconnect.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-collaborator-scroll.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-completed-assistant.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-composer-websearch-kill-switch.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-context-ring.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-daybreak.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-files-refresh.e2e.test.ts",
  "ui/src/e2e/chat-github-tool-surface.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-html-csp.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-html-publication.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-incognito-send.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-loading-geometry.e2e.test.ts",
  "ui/src/e2e/chat-loading-performance.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-managed-media-order.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-new-session-readers.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-project-media.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-provider-failure-cause.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-quota-account-identity.e2e.test.ts",
  "ui/src/e2e/chat-reconnect-continuity.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-send-leaf-ancestor.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-session-companion-private.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-session-diff-folding.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-session-file-names.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-steer-deferred-custody.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-steer-send-now.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-stop-compaction.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-stop-external-run.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-stop-finished-run.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-stop-long-turn.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-stop-owned-exec.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-thinking-metadata.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-tts-supplement.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-video-original.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-wait-clock.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-widget-sandbox.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-yield-pending-reply.real-gateway.e2e.test.ts",
  "ui/src/e2e/command-palette-catalog.real-gateway.e2e.test.ts",
  "ui/src/e2e/command-palette-search.real-gateway.e2e.test.ts",
  "ui/src/e2e/composer-draft-store.e2e.test.ts",
  "ui/src/e2e/composer-recovery-fences.e2e.test.ts",
  "ui/src/e2e/composer-skill-highlights.e2e.test.ts",
  "ui/src/e2e/config-form.real-gateway.e2e.test.ts",
  "ui/src/e2e/config-raw-save.e2e.test.ts",
  "ui/src/e2e/connected-apps-settings.e2e.test.ts",
  "ui/src/e2e/control-ui-plugin-cookie.real-gateway.e2e.test.ts",
  "ui/src/e2e/control-ui-shell-routing.e2e.test.ts",
  "ui/src/e2e/cron-duration-save.real-gateway.e2e.test.ts",
  "ui/src/e2e/cron-human-owner.real-gateway.e2e.test.ts",
  "ui/src/e2e/deepseek-search.real-gateway.e2e.test.ts",
  "ui/src/e2e/desktop-resize.real-gateway.e2e.test.ts",
  "ui/src/e2e/device-platform-family.real-gateway.e2e.test.ts",
  "ui/src/e2e/gateway-fresh-visit.real-gateway.e2e.test.ts",
  "ui/src/e2e/guest-owner-filter.real-gateway.e2e.test.ts",
  "ui/src/e2e/hidden-home-landing.real-gateway.e2e.test.ts",
  "ui/src/e2e/initial-connect-splash.e2e.test.ts",
  "ui/src/e2e/labs-graduation.real-gateway.e2e.test.ts",
  "ui/src/e2e/locale-offline-retry.e2e.test.ts",
  "ui/src/e2e/mcp-app-conformance.e2e.test.ts",
  "ui/src/e2e/memory-overview-source.e2e.test.ts",
  "ui/src/e2e/model-add-provider-to-chat.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-api-keys.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-catalog-partial-refresh.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-connection-check.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-key-save-check.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-picker-search.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-provider-auth-order.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-provider-disconnect.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-provider-remove-in-use.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-provider-remove-offline.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-setup-agent.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-setup-provider-errors.real-gateway.e2e.test.ts",
  "ui/src/e2e/mount-recovery.e2e.test.ts",
  "ui/src/e2e/native-notifications-loading.e2e.test.ts",
  "ui/src/e2e/nested-snooze.e2e.test.ts",
  "ui/src/e2e/pinned-snooze.e2e.test.ts",
  "ui/src/e2e/plugin-inline-view.real-gateway.e2e.test.ts",
  "ui/src/e2e/post-deploy-session-entry.e2e.test.ts",
  "ui/src/e2e/presentation-primitives.e2e.test.ts",
  "ui/src/e2e/provider-browser-login-first-model.real-gateway.e2e.test.ts",
  "ui/src/e2e/provider-browser-login-leave.real-gateway.e2e.test.ts",
  "ui/src/e2e/provider-browser-login.real-gateway.e2e.test.ts",
  "ui/src/e2e/quiet-automations.real-gateway.e2e.test.ts",
  "ui/src/e2e/quota-reset-status.real-gateway.e2e.test.ts",
  "ui/src/e2e/required-human-action.real-gateway.e2e.test.ts",
  "ui/src/e2e/session-management.child-failures.e2e.test.ts",
  "ui/src/e2e/session-management.delete.e2e.test.ts",
  "ui/src/e2e/session-management.new-nested.real-gateway.e2e.test.ts",
  "ui/src/e2e/session-progress-runtime.e2e.test.ts",
  "ui/src/e2e/session-roster-request-rate.real-gateway.e2e.test.ts",
  "ui/src/e2e/settings-loading-skeletons.e2e.test.ts",
  "ui/src/e2e/shell-module-loading.e2e.test.ts",
  "ui/src/e2e/sidebar-account-footer.e2e.test.ts",
  "ui/src/e2e/sidebar-publication-tasks.e2e.test.ts",
  "ui/src/e2e/skill-workshop-plugin-enable.real-gateway.e2e.test.ts",
  "ui/src/e2e/stale-build-recovery.production.e2e.test.ts",
  "ui/src/e2e/template-chat-review-source.e2e.test.ts",
  "ui/src/e2e/template-upload.real-gateway.e2e.test.ts",
  "ui/src/e2e/terminal-fonts.e2e.test.ts",
  "ui/src/e2e/terminal-runtime.e2e.test.ts",
  "ui/src/e2e/theme-startup.real-gateway.e2e.test.ts",
  "ui/src/e2e/toast-page-offset.e2e.test.ts",
  "ui/src/e2e/unknown-route.real-gateway.e2e.test.ts",
  "ui/src/pages/plugins/plugins-base-path.e2e.test.ts",
  "ui/src/pages/workboard/workboard-distribution.e2e.test.ts",
].map((file) => resolveUiTypeScriptPath(file));

export const uiE2eRuntimeBudgetTestFile = resolveUiTypeScriptPath(
  "ui/src/e2e/chat-stream-runtime-budgets.e2e.test.ts",
);

// These independent fixture/build owners do not share the source optimizer cache.
// New files stay bundled unless they own every UI server they use.
export const uiE2eProductionArtifactTestFiles = [
  "ui/src/e2e/gateway-fresh-visit.http.e2e.test.ts",
  "ui/src/e2e/service-worker-update.e2e.test.ts",
  "ui/src/e2e/phone-stale-build-recovery.e2e.test.ts",
  "ui/src/e2e/template-chat-review.e2e.test.ts",
].map((file) => resolveUiTypeScriptPath(file));

const uiE2eStandaloneTestFiles = [
  ...uiE2eProductionArtifactTestFiles,
  "ui/src/e2e/board-fixture.e2e.test.ts",
  "ui/src/e2e/boot-module-boundaries.e2e.test.ts",
  "ui/src/e2e/control-ui-build-publication.e2e.test.ts",
  "ui/src/e2e/control-ui-stale-build-reload.e2e.test.ts",
  "ui/src/e2e/post-deploy-session-entry.e2e.test.ts",
  "ui/src/lib/openclaw-id/onepassword-save.retention.e2e.test.ts",
].map((file) => resolveUiTypeScriptPath(file));

// Real Gateways never overlap the parallel phase when the CI skip is absent.
export const uiE2eSerialTestFiles = [
  ...new Set([
    ...uiE2ePrivateServerTestFiles.filter((file) => !uiE2eStandaloneTestFiles.includes(file)),
    ...uiE2eRealGatewayTestFiles,
    // Native paste spans multiple gestures; sibling contexts share Chromium's clipboard.
    resolveUiTypeScriptPath("ui/src/e2e/chat-pasted-text-show-in-text-field.e2e.test.ts"),
    // The WebKit flick advances once per animation frame and can time out under CPU contention.
    resolveUiTypeScriptPath("ui/src/e2e/chat-scroll-tool-rows.e2e.test.ts"),
    resolveUiTypeScriptPath("ui/src/e2e/chat-reading-position.e2e.test.ts"),
    uiE2eRuntimeBudgetTestFile,
  ]),
].toSorted();

export function createUiE2eVitestConfig(
  env: Record<string, string | undefined> = process.env,
  argv: string[] = process.argv,
) {
  const base = {
    ...sharedVitestConfig,
    plugins: sharedVitestConfig.plugins.map((plugin) =>
      plugin.name === "openclaw:vitest-project-cache"
        ? createVitestProjectCachePlugin(fileURLToPath(import.meta.url))
        : plugin,
    ),
  } as Record<string, unknown>;
  const baseTest = sharedVitestConfig.test ?? {};
  const maxWorkers = Math.min(2, baseTest.maxWorkers);
  const baseSequence = (baseTest as { sequence?: object }).sequence;
  const realGatewayExclude =
    env.OPENCLAW_UI_E2E_SKIP_REAL_GATEWAY === "1" ? uiE2eRealGatewayTestFiles : [];
  const exclude = [
    ...(baseTest.exclude ?? []).filter((pattern) => pattern !== vitestE2eTestGlob),
    ...realGatewayExclude,
    ...(env.OPENCLAW_UI_E2E_SKIP_PRODUCTION_ARTIFACT === "1"
      ? uiE2eProductionArtifactTestFiles
      : []),
  ];
  const includeFromEnv = loadPatternListFromEnv("OPENCLAW_VITEST_INCLUDE_FILE", env);
  const selectedInclude =
    includeFromEnv ??
    narrowIncludePatternsForCli(uiE2eIncludePatterns, argv) ??
    uiE2eIncludePatterns;
  // ui-e2e-production-artifact-contract-v1: older frozen targets keep these tests in ordinary shards.
  const include = env.OPENCLAW_UI_E2E_PRODUCTION_ARTIFACT_ROOT
    ? (intersectIncludePatterns(
        uiE2eProductionArtifactTestFiles,
        selectedInclude,
        matchesVitestGlob,
      ) ?? [])
    : selectedInclude;
  const serialInclude = (
    intersectIncludePatterns(uiE2eSerialTestFiles, include, matchesVitestGlob) ?? []
  ).toSorted();
  const chromiumSetup = "test/vitest/vitest.ui-e2e.global-setup.ts";
  // Vitest resolves dependency directories per project even though ProjectConfig
  // narrows that type. Keep the shared cached dependency roots intact.
  const projectTest: TestUserConfig = {
    ...baseTest,
    environment: "node",
    // Polls await Chromium renders; all projects retain the loaded-CI budget.
    expect: { poll: { interval: 100, timeout: 15_000 } },
    globalSetup: [chromiumSetup],
    isolate: true,
    // Pin the root cap explicitly; native CLI overrides still apply to every project.
    maxWorkers,
    pool: "forks",
    runner: undefined,
    setupFiles: [],
    includeTaskLocation: true,
  };
  const bundledSetup = {
    globalSetup: [chromiumSetup, "test/vitest/vitest.ui-e2e.bundled.global-setup.ts"],
    setupFiles: ["test/vitest/vitest.ui-e2e.setup.ts"],
  };
  const serialScheduling = {
    fileParallelism: false,
    maxWorkers: 1,
    sequence: { ...baseSequence, groupOrder: 1 },
  };

  return defineConfig({
    ...base,
    cacheDir: ".artifacts/vite-ui-e2e",
    test: {
      ...baseTest,
      exclude,
      // Only a selected bundle consumer acquires the invocation's shared preview.
      globalSetup: [],
      // Keep the root inventory visible to config discovery. Vitest runs only
      // the inline projects when `projects` is present.
      include,
      maxWorkers,
      // A partial plan containing only delegated fixtures legitimately has no
      // ordinary tests; all other empty selections retain Vitest's failure.
      passWithNoTests:
        env.OPENCLAW_UI_E2E_SKIP_PRODUCTION_ARTIFACT === "1" &&
        include.length > 0 &&
        include.every((file) => uiE2eProductionArtifactTestFiles.includes(file)),
      // ui-e2e-projects-contract-v1: frozen-target preflight may select these projects.
      // Each project already composes the complete shared config and must not inherit it again.
      projects: [
        {
          ...base,
          // Each resource owner supplies its complete inventory and setup.
          extends: false,
          cacheDir: ".artifacts/vite-ui-e2e-bundled",
          test: {
            ...projectTest,
            ...bundledSetup,
            exclude: [...exclude, ...uiE2eSerialTestFiles, ...uiE2eStandaloneTestFiles],
            include,
            name: "ui-e2e-bundled",
            sequence: { ...baseSequence, groupOrder: 0 },
          },
        },
        {
          ...base,
          extends: false,
          cacheDir: ".artifacts/vite-ui-e2e-standalone",
          test: {
            ...projectTest,
            exclude,
            include:
              intersectIncludePatterns(uiE2eStandaloneTestFiles, include, matchesVitestGlob) ?? [],
            name: "ui-e2e-standalone",
            sequence: { ...baseSequence, groupOrder: 0 },
          },
        },
        {
          ...base,
          extends: false,
          cacheDir: ".artifacts/vite-ui-e2e-serial",
          test: {
            ...projectTest,
            ...bundledSetup,
            ...serialScheduling,
            exclude,
            include: serialInclude.filter((file) => !uiE2ePrivateServerTestFiles.includes(file)),
            name: "ui-e2e-serial",
          },
        },
        {
          ...base,
          extends: false,
          cacheDir: ".artifacts/vite-ui-e2e-serial-standalone",
          test: {
            ...projectTest,
            ...serialScheduling,
            exclude,
            include: serialInclude.filter((file) => uiE2ePrivateServerTestFiles.includes(file)),
            name: "ui-e2e-serial-standalone",
          },
        },
      ],
      // Refit needs native file totals; verbose still reports cases to the output watchdog.
      reporters: [
        ...baseTest.reporters,
        "default",
        ...(env.OPENCLAW_UI_E2E_DIAGNOSTIC_DIR
          ? ["./scripts/lib/vitest-resource-reporter.mts"]
          : []),
      ],
      sequence: { ...baseSequence, sequencer: UiE2eSequencer },
    },
  });
}

export default createUiE2eVitestConfig();
