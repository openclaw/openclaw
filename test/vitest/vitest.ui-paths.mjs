import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const inventories = new Map();

/** @param {"literal" | "glob"} [pathspecMode] */
export function getRepositoryFileInventory(directory, selected, pathspecMode = "literal") {
  const cwd = resolve(directory ?? repoRoot);
  const key = JSON.stringify([cwd, selected, pathspecMode]);
  const fullInventory = JSON.stringify([cwd, undefined, "literal"]);
  if (selected && inventories.has(fullInventory)) {
    return inventories.get(fullInventory);
  }
  if (!inventories.has(key)) {
    const prefix = [
      "ls-files",
      "--cached",
      "--others",
      "--deleted",
      "--exclude-standard",
      "-t",
      "-z",
    ];
    const baseArgs = selected ? [...prefix, "--"] : prefix;
    const baseBytes = ["git", ...baseArgs].reduce(
      (total, arg) => total + Buffer.byteLength(arg, "utf8") + 3,
      0,
    );
    const batches = [[...baseArgs]];
    let batchBytes = baseBytes;
    for (const file of selected ?? []) {
      const arg = `:(${pathspecMode})${file}`;
      const bytes = Buffer.byteLength(arg, "utf8") + 3;
      if (batchBytes > baseBytes && batchBytes + bytes > 24 * 1024) {
        batches.push([...baseArgs]);
        batchBytes = baseBytes;
      }
      batches.at(-1).push(arg);
      batchBytes += bytes;
    }
    let files = new Set();
    for (const args of batches) {
      const result = spawnSync("git", args, {
        cwd,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (result.error || result.status !== 0) {
        files = null;
        break;
      }
      const entries = result.stdout.split("\0").filter(Boolean);
      for (const entry of entries) {
        files.add(entry.slice(2));
      }
      for (const entry of entries) {
        if (entry.startsWith("R ")) {
          files.delete(entry.slice(2));
        }
      }
    }
    inventories.set(key, files);
  }
  return inventories.get(key);
}

export function resolveUiTypeScriptPath(file, cwd = repoRoot) {
  if (!/\.tsx?$/u.test(file)) {
    return file;
  }
  const scope = file.startsWith("ui/src/") ? "ui/src" : dirname(file);
  const inventory = getRepositoryFileInventory(cwd, [scope]);
  const exists = (candidate) =>
    inventory ? inventory.has(candidate) : existsSync(resolve(cwd, candidate));
  if (exists(file)) {
    return file;
  }
  const alternate = file.endsWith(".tsx") ? file.slice(0, -1) : `${file}x`;
  return exists(alternate) ? alternate : file;
}

export function uiTypeScriptPathGlob(file) {
  return file.replace(/\.tsx?$/u, ".{ts,tsx}");
}

const uiTimingTestFiles = ["ui/src/components/markdown.progress.node.test.ts"];

export function getUiTimingTestFiles(cwd) {
  return uiTimingTestFiles.map((file) => resolveUiTypeScriptPath(file, cwd));
}

export function matchesUiTypeScriptPath(value, files, cwd) {
  const file = value.replaceAll("\\", "/");
  const normalized = file.replace(/\.tsx$/u, ".ts");
  return files.some(
    (candidate) =>
      candidate.replace(/\.tsx$/u, ".ts") === normalized &&
      resolveUiTypeScriptPath(candidate, cwd) === file,
  );
}

export function isUiTimingTestFile(file, cwd) {
  return matchesUiTypeScriptPath(file, uiTimingTestFiles, cwd);
}

const uiNodeDrivenBrowserTestFiles = [
  "ui/src/pages/chat/chat-responsive.browser.test.ts",
  "ui/src/pages/chat/chat-run-spacing.browser.test.ts",
  "ui/src/pages/chat/chat-rhythm-alignment.browser.test.ts",
  "ui/src/pages/chat/chat-transcript-typography.browser.test.ts",
  "ui/src/pages/chat/chat-search-layout.browser.test.ts",
  "ui/src/pages/chat/chat-footer-layout.browser.test.ts",
  "ui/src/pages/chat/chat-message-footer-actions.browser.test.ts",
  "ui/src/pages/chat/chat-working-indicator.browser.test.ts",
  "ui/src/pages/chat/components/chat-attachment-download-visibility.browser.test.ts",
  "ui/src/components/form-controls.browser.test.ts",
  "ui/src/components/sidebar-footer-layout.browser.test.ts",
  "ui/src/styles/corner-shape.browser.test.ts",
  "ui/src/styles/settings-rhythm.browser.test.ts",
  "ui/src/styles/page-toolbar-rhythm.browser.test.ts",
  "ui/src/styles/cursor-policy.browser.test.ts",
  "ui/src/styles/chat-file-link-presentation.browser.test.ts",
  "ui/src/styles/shimmer.browser.test.ts",
  "ui/src/styles/reduced-motion.browser.test.ts",
  "ui/src/styles/incognito-shade.browser.test.ts",
  "ui/src/styles/forced-colors-indicators.browser.test.ts",
  "ui/src/styles/sr-only.browser.test.ts",
];

export function getUiNodeDrivenBrowserTestFiles(cwd) {
  return uiNodeDrivenBrowserTestFiles.map((file) => resolveUiTypeScriptPath(file, cwd));
}

export function isUiBrowserTestFile(relative) {
  return (
    isUiTestTarget(relative) &&
    !/[*?[\]{}]|[@+!]\(/u.test(relative) &&
    /\.browser\.test\.tsx?$/u.test(relative) &&
    !uiNodeDrivenBrowserTestFiles.some(
      (file) => file.replace(/\.tsx$/u, ".ts") === relative.replace(/\.tsx$/u, ".ts"),
    )
  );
}

export const pluginControlUiPathGlob = "extensions/*/browser/**";
const controlUiRoots = ["ui/src", "extensions/*/browser"];
export const controlUiTestGlobs = controlUiRoots.flatMap((root) =>
  ["ts", "tsx"].map((extension) => `${root}/**/*.test.${extension}`),
);
export const controlUiE2eTestGlobs = controlUiRoots.flatMap((root) =>
  ["ts", "tsx"].map((extension) => `${root}/**/*.e2e.test.${extension}`),
);

/** Browser plugin source and tests share the Control UI owner, regardless of plugin id.
 * @param {string} file
 */
export function isPluginControlUiPath(file) {
  return /^extensions\/[^/]+\/browser(?:\/|$)/u.test(file);
}

/** @param {string} file */
export function isControlUiSourcePath(file) {
  return file.startsWith("ui/src/") || isPluginControlUiPath(file);
}

/** @param {string} relative */
export function isUiTestTarget(relative) {
  return (
    isControlUiSourcePath(relative) &&
    /\.test\.tsx?$/u.test(relative) &&
    !/\.e2e\.test\.tsx?$/u.test(relative)
  );
}

const uiE2eRealGatewayTestFiles = [
  "ui/src/e2e/theme-startup.real-gateway.e2e.test.ts",
  "ui/src/e2e/guest-owner-filter.real-gateway.e2e.test.ts",
  "ui/src/e2e/new-session-personal-recents.real-gateway.e2e.test.ts",
  "ui/src/e2e/new-session-worker-reconnect.real-gateway.e2e.test.ts",
  "ui/src/e2e/browser-dictation-recovery.real-gateway.e2e.test.ts",
  "ui/src/e2e/browser-pair-code.real-gateway.e2e.test.ts",
  "ui/src/e2e/browser-talk-end-detach.real-gateway.e2e.test.ts",
  "ui/src/e2e/template-upload.real-gateway.e2e.test.ts",
  "ui/src/e2e/slack-inline-identity.e2e.test.ts",
  "ui/src/e2e/gateway-fresh-visit.real-gateway.e2e.test.ts",
  "ui/src/e2e/guest-sidebar-pins.real-gateway.e2e.test.ts",
  "ui/src/e2e/guest-typing.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-widget-runtime-error-wake.real-gateway.e2e.test.ts",
  "ui/src/e2e/hidden-home-landing.real-gateway.e2e.test.ts",
  "ui/src/e2e/home-readonly.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-daybreak.real-gateway.e2e.test.ts",
  "ui/src/e2e/plugin-inline-view.real-gateway.e2e.test.ts",
  "ui/src/e2e/config-patch-reconnect.real-gateway.e2e.test.ts",
  "ui/src/e2e/deepseek-search.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-session-companion-private.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-session-diff-folding.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-session-file-names.real-gateway.e2e.test.ts",
  "ui/src/pages/workboard/workboard-distribution.e2e.test.ts",
  "ui/src/e2e/chat-wait-clock.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-yield-pending-reply.real-gateway.e2e.test.ts",
  "ui/src/e2e/background-work.real-gateway.e2e.test.ts",
  "ui/src/e2e/subagent-recovery.real-gateway.e2e.test.ts",
  "ui/src/e2e/automation-notes.real-gateway.e2e.test.ts",
  "ui/src/e2e/automation-session-queue.real-gateway.e2e.test.ts",
  "ui/src/e2e/quiet-automations.real-gateway.e2e.test.ts",
  "ui/src/e2e/activity-run-inspector.real-gateway.e2e.test.ts",
  "ui/src/e2e/session-roster-request-rate.real-gateway.e2e.test.ts",
  "ui/src/e2e/session-management.new-nested.real-gateway.e2e.test.ts",
  "ui/src/e2e/sidebar-running-counts.real-gateway.e2e.test.ts",
  "ui/src/e2e/quota-reset-status.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-api-keys.real-gateway.e2e.test.ts",
  "ui/src/e2e/provider-browser-login-first-model.real-gateway.e2e.test.ts",
  "ui/src/e2e/provider-browser-login-leave.real-gateway.e2e.test.ts",
  "ui/src/e2e/provider-browser-login.real-gateway.e2e.test.ts",
  "ui/src/e2e/required-human-action.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-catalog-partial-refresh.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-add-provider-to-chat.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-connection-check.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-key-save-check.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-flow.catalog-bootstrap.e2e.test.ts",
  "ui/src/e2e/worker-initial-setup.real-gateway.e2e.test.ts",
  "ui/src/e2e/agent-file-lifecycle.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-composer-websearch-kill-switch.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-github-tool-surface.real-gateway.e2e.test.ts",
  "ui/src/e2e/skill-workshop-plugin-enable.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-agent-avatar.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-loading-performance.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-completed-assistant.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-context-ring.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-managed-media-order.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-html-csp.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-html-publication.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-project-media.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-provider-failure-cause.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-queue-control.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-attachment-reconnect.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-reconnect-continuity.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-stop-finished-run.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-stop-long-turn.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-stop-compaction.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-stop-external-run.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-steer-deferred-custody.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-steer-send-now.real-gateway.e2e.test.ts",
  "ui/src/e2e/agent-create-reconnect.real-gateway.e2e.test.ts",
  "ui/src/e2e/organize-reconnect.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-send-again.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-send-leaf-ancestor.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-fork-seq.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-incognito-send.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-file-citations.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-new-command-text.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-new-session-readers.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-stop-owned-exec.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-collaborator-scroll.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-thinking-metadata.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-tts-supplement.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-video-original.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-widget-sandbox.real-gateway.e2e.test.ts",
  "ui/src/e2e/command-palette-catalog.real-gateway.e2e.test.ts",
  "ui/src/e2e/command-palette-search.real-gateway.e2e.test.ts",
  "ui/src/e2e/control-ui-auth-transports.e2e.test.ts",
  "ui/src/e2e/control-ui-plugin-cookie.real-gateway.e2e.test.ts",
  "ui/src/e2e/control-ui-tracing.real-gateway.e2e.test.ts",
  "ui/src/e2e/config-form.real-gateway.e2e.test.ts",
  "ui/src/e2e/labs-graduation.real-gateway.e2e.test.ts",
  "ui/src/e2e/cron-duration-save.real-gateway.e2e.test.ts",
  "ui/src/e2e/cron-human-owner.real-gateway.e2e.test.ts",
  "ui/src/e2e/device-alias-rename.real-gateway.e2e.test.ts",
  "ui/src/e2e/device-platform-family.real-gateway.e2e.test.ts",
  "ui/src/e2e/desktop-resize.real-gateway.e2e.test.ts",
  "ui/src/e2e/dm-access-reconnect.real-gateway.e2e.test.ts",
  "ui/src/e2e/logs-lifecycle.e2e.test.ts",
  "ui/src/e2e/mcp-app-conformance.e2e.test.ts",
  "ui/src/e2e/model-picker-search.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-provider-auth-order.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-provider-disconnect.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-provider-remove-in-use.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-provider-remove-offline.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-setup-agent.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-setup-provider-errors.real-gateway.e2e.test.ts",
  "ui/src/e2e/profile-page.real-gateway.e2e.test.ts",
  "ui/src/e2e/session-pr-reader-lifetime.real-gateway.e2e.test.ts",
  "ui/src/e2e/stale-build-recovery.production.e2e.test.ts",
  "ui/src/e2e/task-pull-requests.real-gateway.e2e.test.ts",
  "extensions/qa-lab/src/session-host-command-state.real-gateway.e2e.test.ts",
  "ui/src/e2e/session-progress-hovercard.real-gateway.e2e.test.ts",
  "ui/src/e2e/unknown-route.real-gateway.e2e.test.ts",
  "ui/src/e2e/usage-sessions-owner-attribution.e2e.test.ts",
  "extensions/qa-lab/src/control-ui-media-transcript.real-gateway.e2e.test.ts",
  "extensions/qa-lab/src/control-ui-openclaw-delegation.real-gateway.e2e.test.ts",
  "extensions/qa-lab/src/control-ui-automation-management.real-gateway.e2e.test.ts",
];

export function getUiE2eRealGatewayTestFiles(cwd) {
  return uiE2eRealGatewayTestFiles.map((file) => resolveUiTypeScriptPath(file, cwd));
}

const uiE2ePrebuiltParallelTestFiles = [
  "ui/src/e2e/activity-run-inspector.real-gateway.e2e.test.ts",
  "ui/src/e2e/agent-file-lifecycle.real-gateway.e2e.test.ts",
  "ui/src/e2e/background-work.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-agent-avatar.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-collaborator-scroll.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-composer-websearch-kill-switch.real-gateway.e2e.test.ts",
  "ui/src/e2e/skill-workshop-plugin-enable.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-completed-assistant.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-context-ring.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-daybreak.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-flow.catalog-bootstrap.e2e.test.ts",
  "ui/src/e2e/chat-html-csp.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-html-publication.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-loading-performance.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-managed-media-order.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-project-media.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-reconnect-continuity.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-session-companion-private.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-session-diff-folding.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-stop-finished-run.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-stop-long-turn.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-stop-compaction.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-incognito-send.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-file-citations.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-new-command-text.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-new-session-readers.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-stop-owned-exec.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-thinking-metadata.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-tts-supplement.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-wait-clock.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-widget-sandbox.real-gateway.e2e.test.ts",
  "ui/src/e2e/command-palette-catalog.real-gateway.e2e.test.ts",
  "ui/src/e2e/command-palette-search.real-gateway.e2e.test.ts",
  "ui/src/e2e/config-form.real-gateway.e2e.test.ts",
  "ui/src/e2e/control-ui-auth-transports.e2e.test.ts",
  "ui/src/e2e/cron-duration-save.real-gateway.e2e.test.ts",
  "ui/src/e2e/cron-human-owner.real-gateway.e2e.test.ts",
  "ui/src/e2e/device-alias-rename.real-gateway.e2e.test.ts",
  "ui/src/e2e/device-platform-family.real-gateway.e2e.test.ts",
  "ui/src/e2e/logs-lifecycle.e2e.test.ts",
  "ui/src/e2e/model-api-keys.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-catalog-partial-refresh.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-add-provider-to-chat.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-connection-check.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-key-save-check.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-provider-auth-order.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-provider-disconnect.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-provider-remove-in-use.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-picker-search.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-setup-provider-errors.real-gateway.e2e.test.ts",
  "ui/src/e2e/profile-page.real-gateway.e2e.test.ts",
  "ui/src/e2e/provider-browser-login.real-gateway.e2e.test.ts",
  "ui/src/e2e/quiet-automations.real-gateway.e2e.test.ts",
  "ui/src/e2e/quota-reset-status.real-gateway.e2e.test.ts",
  "ui/src/e2e/session-pr-reader-lifetime.real-gateway.e2e.test.ts",
  "ui/src/e2e/session-progress-hovercard.real-gateway.e2e.test.ts",
  "ui/src/e2e/session-roster-request-rate.real-gateway.e2e.test.ts",
  "ui/src/e2e/sidebar-running-counts.real-gateway.e2e.test.ts",
  "ui/src/e2e/stale-build-recovery.production.e2e.test.ts",
  "ui/src/e2e/task-pull-requests.real-gateway.e2e.test.ts",
  "ui/src/e2e/unknown-route.real-gateway.e2e.test.ts",
  "ui/src/e2e/usage-sessions-owner-attribution.e2e.test.ts",
  "ui/src/e2e/worker-initial-setup.real-gateway.e2e.test.ts",
  "ui/src/pages/workboard/workboard-distribution.e2e.test.ts",
  "extensions/qa-lab/src/control-ui-media-transcript.real-gateway.e2e.test.ts",
  "extensions/qa-lab/src/session-host-command-state.real-gateway.e2e.test.ts",
  "extensions/qa-lab/src/control-ui-openclaw-delegation.real-gateway.e2e.test.ts",
  "extensions/qa-lab/src/control-ui-automation-management.real-gateway.e2e.test.ts",
];

export function getUiE2ePrebuiltParallelTestFiles(cwd) {
  return uiE2ePrebuiltParallelTestFiles.map((file) => resolveUiTypeScriptPath(file, cwd));
}

export function isUiE2eRealGatewayTestFile(file, cwd) {
  return matchesUiTypeScriptPath(file, uiE2eRealGatewayTestFiles, cwd);
}
