import { statSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { readUiE2eFileTimings } from "../../scripts/lib/ci-test-timings.mts";
import { selectWeightedShard } from "./vitest.weighted-sharding.ts";

const UI_E2E_FILE_SECONDS_HINTS = new Map<string, number>([
  ["agent-file-lifecycle.e2e.test.ts", 35],
  ["appearance-settings-defaults.e2e.test.ts", 19],
  ["board-fixture.e2e.test.ts", 25],
  ["board-mcp-app.e2e.test.ts", 12],
  ["board-split-transcript.e2e.test.ts", 14],
  ["browser-dictation-status.e2e.test.ts", 14],
  ["browser-talk-start-stop.e2e.test.ts", 25],
  ["channels-whatsapp-logout.e2e.test.ts", 11],
  ["chat-code-block-fences.e2e.test.ts", 16],
  ["chat-composer-capability-menu.e2e.test.ts", 22],
  ["chat-composer-catalog.e2e.test.ts", 14],
  ["chat-composer-redesign.e2e.test.ts", 11],
  ["chat-flow.active-run-follow-ups.e2e.test.ts", 24],
  ["chat-flow.clipboard.e2e.test.ts", 50],
  ["chat-flow.history-recovery.e2e.test.ts", 20],
  ["chat-flow.media-files.e2e.test.ts", 19],
  ["chat-flow.messaging.e2e.test.ts", 31],
  ["chat-flow.models-reasoning.e2e.test.ts", 28],
  ["chat-flow.navigation-presentation.e2e.test.ts", 15],
  ["chat-flow.queue-edit.e2e.test.ts", 12],
  ["chat-flow.sidebar-presentation.e2e.test.ts", 12],
  ["chat-flow.streaming.e2e.test.ts", 20],
  ["chat-pull-requests.e2e.test.ts", 14],
  ["chat-rail-columns.e2e.test.ts", 36],
  ["chat-reply-preview-recovery.e2e.test.ts", 15],
  ["chat-retained-pane-hydration.e2e.test.ts", 15],
  ["chat-run-lifecycle.e2e.test.ts", 13],
  ["chat-session-diff.e2e.test.ts", 15],
  ["chat-sidebar-panel-contract.e2e.test.ts", 35],
  ["chat-stream-runtime-budgets.e2e.test.ts", 30],
  ["chat-tool-turn-outcome.e2e.test.ts", 32],
  ["chat-transcript-disclosure-anchor.e2e.test.ts", 40],
  ["claude-sessions.e2e.test.ts", 13],
  ["cloud-workers-settings.e2e.test.ts", 12],
  ["cloud-workspace-conflict.e2e.test.ts", 22],
  ["composer-draft-store.e2e.test.ts", 16],
  ["config-safe-write.e2e.test.ts", 14],
  ["cron-filters.e2e.test.ts", 17],
  ["device-scope-upgrade.e2e.test.ts", 19],
  ["device-token-reconnect.e2e.test.ts", 12],
  ["github-link-hovercard.e2e.test.ts", 11],
  ["initial-connect-splash.e2e.test.ts", 16],
  ["locale-offline-retry.e2e.test.ts", 13],
  ["mobile-pairing.e2e.test.ts", 12],
  ["model-providers.e2e.test.ts", 13],
  ["model-setup.e2e.test.ts", 12],
  ["native-link-routing.e2e.test.ts", 16],
  ["native-nav-sidebar-toggle.e2e.test.ts", 24],
  ["new-session-page.catalog-reconnect.e2e.test.ts", 23],
  ["new-session-page.cloud-dispatch.e2e.test.ts", 38],
  ["new-session-page.device-dispatch.e2e.test.ts", 17],
  ["new-session-page.operator-scopes.e2e.test.ts", 17],
  ["new-session-page.prompt-attachments.e2e.test.ts", 18],
  ["new-session-page.workspace-memory.e2e.test.ts", 21],
  ["new-session-page.workspace-validation.e2e.test.ts", 33],
  ["operator-admin.e2e.test.ts", 12],
  ["question-flow.e2e.test.ts", 24],
  ["service-worker-update.e2e.test.ts", 22],
  ["session-dashboard.e2e.test.ts", 14],
  ["session-management.archive.e2e.test.ts", 16],
  ["session-management.delete.e2e.test.ts", 16],
  ["session-management.group-defaults.e2e.test.ts", 16],
  ["session-management.sidebar.e2e.test.ts", 26],
  ["session-placement.move.e2e.test.ts", 34],
  ["session-progress-hovercard.e2e.test.ts", 19],
  ["settings-prefs-reconnect.e2e.test.ts", 19],
  ["sidebar-account-footer.e2e.test.ts", 17],
  ["sidebar-customization.e2e.test.ts", 17],
  ["sidebar-interactions.e2e.test.ts", 11],
  ["sidebar-transient-surfaces.e2e.test.ts", 13],
  ["theme-muted-contrast.e2e.test.ts", 18],
  ["theme-typography.e2e.test.ts", 15],
  ["update-coalesced.e2e.test.ts", 16],
  ["update-confirmation.e2e.test.ts", 17],
  ["update-lifecycle.e2e.test.ts", 20],
]);

const UI_E2E_FALLBACK_SECONDS_PER_KB = 0.38;
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const UI_E2E_SHARED_WORKER_FILES = new Set([
  "extensions/team-reports/browser/avatar.e2e.test.ts",
  "extensions/team-reports/browser/navigation.e2e.test.ts",
  "extensions/team-reports/browser/return-context.e2e.test.ts",
  "extensions/telegram/browser/portal.e2e.test.ts",
  "ui/src/e2e/chat-background-run-lifecycle.e2e.test.ts",
  "ui/src/e2e/chat-cli-history-redaction.e2e.test.ts",
  "ui/src/e2e/guest-person-identities.e2e.test.ts",
  "ui/src/e2e/mcp-app-standalone-roundtrip.e2e.test.ts",
  "ui/src/e2e/model-providers-profile-outcomes.e2e.test.ts",
  "ui/src/e2e/mount-fallback.e2e.test.ts",
  "ui/src/e2e/plugin-panel-icons.e2e.test.ts",
  "ui/src/e2e/post-deploy-session-entry.e2e.test.ts",
  "ui/src/e2e/question-guest.e2e.test.ts",
  "ui/src/e2e/route-asset-requests.e2e.test.ts",
  "ui/src/e2e/screen-requester-routing.e2e.test.ts",
  "ui/src/e2e/sidebar-publication-tasks.e2e.test.ts",
  "ui/src/e2e/team-scale-cold-load.e2e.test.ts",
]);

function estimateFileSeconds(moduleId: string): number {
  const { fileSeconds, perFileOverheadSeconds } = readUiE2eFileTimings();
  const repoPath = relative(repoRoot, moduleId).replaceAll("\\", "/");
  const seconds =
    fileSeconds[repoPath] ??
    UI_E2E_FILE_SECONDS_HINTS.get(basename(moduleId)) ??
    (statSync(moduleId).size / 1024) * UI_E2E_FALLBACK_SECONDS_PER_KB;
  return seconds + perFileOverheadSeconds;
}

const FRV_UI_OVERFLOW = new Set([
  "ui/src/e2e/chat-widget-sandbox.real-gateway.e2e.test.ts",
  "ui/src/e2e/required-human-action.real-gateway.e2e.test.ts",
]);

export class UiE2eSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    // eslint-disable-next-line unicorn/no-array-sort -- BaseSequencer.sort is Vitest's ordering API.
    const ordered = await super.sort(files);
    const parallel = ordered.filter((file) =>
      [0, 2].includes(file.project.config.sequence.groupOrder),
    );
    if (parallel.some((file) => this.ctx.cache.getTestSpecificationResult(file))) {
      return ordered;
    }
    const seconds = new Map(parallel.map((file) => [file, estimateFileSeconds(file.moduleId)]));
    return ordered.toSorted((left, right) => {
      const groupOrder =
        left.project.config.sequence.groupOrder - right.project.config.sequence.groupOrder;
      if (groupOrder || !seconds.has(left)) {
        return groupOrder;
      }
      return (
        seconds.get(right)! - seconds.get(left)! ||
        left.moduleId.localeCompare(right.moduleId) ||
        left.project.name.localeCompare(right.project.name)
      );
    });
  }

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard!;
    const overflow = process.env.OPENCLAW_FRV_UI_E2E_OVERFLOW === "1";
    const isOverflow = (file: TestSpecification) =>
      file.project.config.sequence.groupOrder === 1 &&
      FRV_UI_OVERFLOW.has(relative(repoRoot, file.moduleId).replaceAll("\\", "/"));
    if (overflow && shard.index === 5 && shard.count === 5) {
      return files.filter(isOverflow);
    }
    const webkitFiles = new Set(
      (process.env.OPENCLAW_UI_E2E_WEBKIT_FILES ?? "")
        .split("\n")
        .filter(Boolean)
        .map((file) => resolve(file)),
    );
    const weights = new Map<TestSpecification, number>();
    let totalWeight = 0;
    let webkitWeight = 0;
    for (const file of files) {
      const weight = estimateFileSeconds(file.moduleId) / effectiveProjectWorkers(file);
      weights.set(file, weight);
      totalWeight += weight;
      if (webkitFiles.has(file.moduleId)) {
        webkitWeight += weight;
      }
    }
    const groupWebkit = webkitWeight <= totalWeight / shard.count;
    const stock = selectWeightedShard(
      files,
      shard,
      (file) => weights.get(file)!,
      (file) => {
        if (
          UI_E2E_SHARED_WORKER_FILES.has(relative(repoRoot, file.moduleId).replaceAll("\\", "/"))
        ) {
          return "compiled-workers";
        }
        return groupWebkit && webkitFiles.has(file.moduleId) ? "webkit" : undefined;
      },
    );
    return overflow && shard.count === 4 ? stock.filter((file) => !isOverflow(file)) : stock;
  }
}

function effectiveProjectWorkers(file: TestSpecification): number {
  const workers = file.project.config.maxWorkers ?? file.project.vitest.config.maxWorkers;
  if (typeof workers !== "number" || !Number.isInteger(workers) || workers < 1) {
    throw new Error(`Control UI E2E project ${file.project.name} needs an explicit worker count`);
  }
  return workers;
}
