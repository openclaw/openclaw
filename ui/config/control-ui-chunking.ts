import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin, type ResolvedConfig } from "vite";
import { MARKDOWN_MATH_CHUNK } from "../../scripts/lib/control-ui-optional-assets.ts";
import {
  controlUiLocaleErrorNamespaces,
  resolvedLocaleConfigHintsModulePrefix,
  resolvedLocaleNamespaceModulePrefix,
} from "./control-ui-locales.ts";

const configDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(configDir, "../..");
const controlUiBootModules = JSON.parse(
  fs.readFileSync(path.join(configDir, "control-ui-boot-modules.json"), "utf8"),
) as Record<"shared" | "new" | "chat", string[]> & {
  entries: Record<"shared" | "new" | "chat", string[]>;
};

const chatPresentationModules = new Set([
  "ui/src/pages/chat/components/chat-thread-view.tsx",
  "ui/src/pages/chat/components/chat-transcript-layout-solid.tsx",
  "ui/src/pages/chat/components/chat-message-group-view.tsx",
  "ui/src/pages/chat/components/chat-divider.tsx",
  "ui/src/pages/chat/components/chat-composer-dom.ts",
  "ui/src/components/markdown-blocks-owner.ts",
  "ui/src/lib/chat/message-visibility.ts",
  "ui/src/pages/chat/components/chat-tool-card-chrome.tsx",
  "ui/src/pages/chat/components/chat-tool-render-model.ts",
  "ui/src/pages/chat/components/chat-message-bubble-tools.tsx",
  "ui/src/lib/chat/tool-display-identity.ts",
  "ui/src/lib/chat/tool-call-input.ts",
  "src/agents/tool-display-name.ts",
  "ui/src/i18n/locales/en-chat-details.ts",
  "ui/src/pages/chat/components/chat-environment-content.tsx",
]);

const bootEntryRoutes = new Map(
  (["shared", "new", "chat"] as const).flatMap((route) =>
    controlUiBootModules.entries[route].map((id) => [id, route] as const),
  ),
);

export function controlUiBootEntryRoute(id: string) {
  return bootEntryRoutes.get(controlUiBootManifestKey(id));
}

function normalizeModuleId(id: string): string {
  return id.replace(/\\/g, "/");
}

export function controlUiBootManifestKey(id: string): string {
  const stripped = id.replace(/[?#].*$/u, "");
  const normalized = normalizeModuleId(stripped);
  const vendorIndex = normalized.lastIndexOf("/node_modules/");
  if (vendorIndex !== -1) {
    return `node_modules/${normalized.slice(vendorIndex + "/node_modules/".length)}`;
  }
  return normalizeModuleId(path.relative(repoRoot, stripped));
}

function moduleIdIncludesPackage(id: string, packageName: string): boolean {
  const normalized = normalizeModuleId(id);
  return (
    normalized.includes(`/node_modules/${packageName}/`) ||
    normalized.includes(`/openclaw-pnpm-node-modules/${packageName}/`)
  );
}

export const controlUiLocaleConfigHintsChunkPrefix = "locale-config-hints-";

export function controlUiStableChunkName(id: string): string | undefined {
  const normalized = normalizeModuleId(id);

  if (
    normalized.endsWith("/ui/src/styles/settings.css") ||
    normalized.endsWith("/ui/src/styles/hub-tabs.css") ||
    normalized.endsWith("/ui/src/components/solid/model-settings-rows.css")
  ) {
    return "route-chrome-styles";
  }

  switch (controlUiBootManifestKey(id)) {
    case "node_modules/katex/src/symbols.ts":
      return "markdown-math-symbols";
    case "ui/src/components/markdown-math.runtime.ts":
    case "ui/src/components/markdown-math-sanitizer.ts":
      return MARKDOWN_MATH_CHUNK;
    case "ui/src/components/solid/registry-category-icon.tsx":
    case "ui/src/pages/plugins/catalog-grid.tsx":
    case "ui/src/pages/plugins/plugin-card.tsx":
    case "ui/src/pages/plugins/catalog-skeleton.tsx":
    case "ui/src/components/solid/middle-truncated.tsx":
    case "ui/src/pages/plugins/plugin-icon-owner.ts":
      return "plugin-catalog-runtime";
    case "ui/src/components/sandbox-host.ts":
    case "ui/src/components/mcp-app-security.ts":
    case "ui/src/lib/widget-sandbox-host.ts":
    case "ui/src/lib/reactive/window-message.ts":
      return "widget-sandbox-runtime";
    case "ui/src/components/modal-dialog.tsx":
    case "ui/src/components/solid/modal-dialog.tsx":
    case "ui/src/components/solid/modal-dialog.css":
    case "ui/src/components/solid/modal-scroll-lock.css":
      return "route-controls-runtime";
    case "ui/src/app/control-ui-environment-presentation.runtime.ts":
      return "control-ui-environment-presentation";
    case "ui/src/pages/chat/chat-view-notices-content.tsx":
    case "ui/src/pages/chat/chatgpt-usage-limit.tsx":
      return "chat-notices-runtime";
    case "ui/src/pages/chat/components/chat-transcript-search-content.tsx":
      return "chat-search-runtime";
    case "ui/src/pages/chat/composer-library-session.ts":
    case "ui/src/pages/chat/components/chat-composer-plus-menu-content.tsx":
    case "ui/src/pages/chat/components/chat-composer-plus-menu-body.tsx":
    case "ui/src/pages/chat/components/chat-composer-plus-menu-frame.tsx":
    case "ui/src/pages/chat/components/chat-composer-menu-rows.tsx":
    case "ui/src/pages/chat/components/chat-camera-capture.tsx":
    case "ui/src/pages/chat/components/chat-attachment-picker-policy.ts":
    case "ui/src/i18n/locales/en-chat-camera.ts":
      return "chat-composer-plus-menu-content";
    case "ui/src/pages/chat/chat-composer-capability-host.tsx":
      return "chat-interaction-runtime";
    case "ui/src/pages/chat/components/chat-ci-automation-control.tsx":
    case "ui/src/pages/chat/components/chat-ci-automation.tsx":
    case "ui/src/pages/chat/components/chat-ci-details.tsx":
    case "ui/src/pages/chat/components/chat-ci-disclosure.ts":
    case "ui/src/pages/chat/components/chat-ci-gateway-updates.ts":
    case "ui/src/i18n/locales/en-chat-ci.ts":
    case "ui/src/lib/session-pr-automation.ts":
    case "ui/src/lib/session-pr-automation-spec.ts":
      return "chat-ci-automation-control";
    case "ui/src/styles/agents.css":
    case "ui/src/styles/agent-emoji-picker.css":
    case "ui/src/styles/multi-select.css":
      return "agents-styles";
    case "ui/src/pages/chat/components/chat-details-people.css":
    case "ui/src/pages/chat/components/chat-outputs.css":
    case "ui/src/pages/chat/components/chat-details-environment-desktop.css":
      return "chat-details-styles";
    case "node_modules/@tanstack/virtual-core/dist/esm/index.js":
    case "node_modules/@tanstack/virtual-core/dist/esm/lazy-measurements.js":
    case "node_modules/@tanstack/virtual-core/dist/esm/utils.js":
      return "virtual-core-runtime";
    case "ui/src/pages/templates/creator-flow.ts":
    case "ui/src/pages/templates/creator-sign-in.ts":
    case "ui/src/i18n/locales/en-template-creator.ts":
      return "template-creator-runtime";
    case "ui/src/pages/templates/draft-navigation.ts":
    case "ui/src/i18n/locales/en-agents-home.ts":
      return "template-draft-runtime";
    case "src/shared/dedupe-by-key.ts":
      return "control-ui-boot-shared";
    case "ui/src/lib/text-diff.ts":
    case "ui/src/pages/chat/components/chat-message-media.ts":
    case "ui/src/pages/chat/components/chat-message-deferred.tsx":
    case "ui/src/pages/chat/components/widget-preview-layout.ts":
    case "ui/src/lib/chat/youtube-video.ts":
    case "ui/src/lib/gateway-client-kind.ts":
    case "ui/src/components/session-git-diff.tsx":
    case "ui/src/lib/sessions/usage.ts":
    case "src/shared/weak-owner-map.ts":
    case "src/shared/agent-run-status.ts":
    case "ui/src/app/assistant-media.ts":
    case "ui/src/lib/image-download.ts":
    case "ui/src/lib/download.ts":
    case "src/shared/html-escape.ts":
    case "src/utils/message-channel-constants.ts":
    case "src/utils/string-readers.ts":
    // Shared path helpers must stay neutral or settings pull in the chat bundle.
    case "ui/src/components/file-kind.ts":
    case "ui/src/lib/shortest-suffix-labels.ts":
    case "ui/src/lib/reactive/application-native.ts":
    case "ui/src/lib/chat/follow-up-mode.ts":
    case "ui/src/lib/sessions/session-archive-reason.ts":
    case "ui/src/lib/sessions/session-message-subscriptions.runtime.ts":
    case "packages/gateway-client/src/session-subscriptions.ts":
    case "ui/src/i18n/locales/en-session-skill-library.ts":
    case "ui/src/pages/plugins/detail-tabs.ts":
    case "ui/src/components/confirm-dialog.ts":
    case "ui/src/components/confirm-dialog-loading.tsx":
    case "ui/src/components/menu-surface.ts":
    case "ui/src/components/session-menu-data.ts":
    case "ui/src/components/session-placement-action.ts":
    case "ui/src/lib/editor-links.ts":
    case "ui/src/lib/sessions/session-menu-navigation.ts":
    case "src/config/required-worker-profile.ts":
    case "ui/src/app/native-editor-locality.runtime.ts":
    case "ui/src/app/native-gateways.runtime.ts":
    case "ui/src/pages/plugins/icon-loader.ts":
    case "ui/src/components/desktop/desktop-source.ts":
    case "ui/src/components/solid/panel-loading-skeleton.tsx":
    case "ui/src/components/solid/sanitized-html.tsx":
    case "ui/src/components/solid/checkbox.tsx":
    case "ui/src/lib/session-progress-cards.ts":
    case "ui/src/pages/templates/creator-publication.ts":
    case "src/shared/plugin-inline-view.ts":
    case "ui/src/components/terminal/terminal-controller-lifecycle.ts":
    case "ui/src/components/terminal/terminal-pending-actions.ts":
    case "ui/src/components/terminal/terminal-session-storage.ts":
    case "ui/src/components/terminal/terminal-tab-readiness.ts":
      return "deferred-ui-support";
    case "src/agents/core-tool-facts.ts":
    case "ui/src/pages/chat/chat-tool-icon-artwork.ts":
      return "plugin-tool-artwork";
    case "ui/src/styles/panel-loading-skeleton.css":
      return "deferred-ui-support";
    case "ui/src/lib/mcp-app-confirm-text.ts":
    case "ui/src/lib/mcp-app-message.ts":
    case "ui/src/lib/mcp-app-new-conversation.ts":
    case "ui/src/lib/mcp-app-message-content.ts":
      return "mcp-app-preview";
    case "ui/src/components/mcp-app-catalog.tsx":
    case "ui/src/lib/mcp-app-catalog.ts":
      return "mcp-app-catalog";
    case "ui/src/components/mcp-app-pane-events.ts":
    case "ui/src/lib/protocol-validators.generated/board.js":
    case "ui/src/lib/board/provider.ts":
    case "ui/src/lib/board/gateway-provider.ts":
    case "ui/src/lib/board/provider-helpers.ts":
    case "ui/src/lib/board/provider-signals.ts":
    case "ui/src/lib/board/mcp-app-view-cache.ts":
    case "ui/src/lib/board/widget-names.ts":
    case "ui/src/lib/board/widget-ticket-lifetime.ts":
    case "ui/src/i18n/locales/en-mcp-app.ts":
    case "ui/src/lib/reactive/format.ts":
    case "ui/src/lib/permission-error.ts":
    case "ui/src/i18n/locales/en-permission-errors.ts":
    case "ui/src/components/mcp-app-launch.ts":
    case "ui/src/lib/sessions/session-create-params.ts":
      return "deferred-ui-support";
    case "ui/src/lib/page-request.ts":
    case "ui/src/lib/checkout-snapshot.ts":
    case "ui/src/lib/worktrees/create-worktree.ts":
    case "ui/src/pages/new-session/rejected-initial-turn.ts":
    case "ui/src/lib/model-catalog-reader.ts":
    case "ui/src/components/lobster-pet-contract.ts":
    case "ui/src/lib/mac-form-factor.ts":
    case "ui/src/pages/new-session/draft-preference-state.ts":
    case "ui/src/pages/new-session/preferences.ts":
    case "ui/src/pages/new-session/model-location.ts":
    case "ui/src/components/select-picker-view.tsx":
    case "ui/src/components/select-picker-presentation.tsx":
    case "ui/src/components/select-picker-search.ts":
    case "ui/src/components/select-picker-phone-sheet.tsx":
    case "ui/src/components/solid/header-search.tsx":
    case "ui/src/components/solid/phone-sheet-layout.ts":
    case "ui/src/components/agent-select.tsx":
    case "ui/src/components/agent-select-registration.ts":
    case "ui/src/lib/sessions/session-placement-recovery.ts":
    case "ui/src/components/cloud-profile-icon-data.ts":
    case "ui/src/components/solid/cloud-profile-icon.tsx":
      return "route-controls-runtime";
    case "ui/src/components/solid/hub-page-header.tsx":
    case "ui/src/components/solid/settings-workspace.tsx":
    case "ui/src/components/solid/settings-select.tsx":
    case "ui/src/lib/timezone-suggestions.ts":
      return "route-chrome";
    case "ui/src/lib/phone-layout.ts":
    case "ui/src/lib/reactive/pending-focus.ts":
    case "ui/src/components/solid/menu-trigger.tsx":
    case "ui/src/components/menu-shortcut-activation.ts":
    case "ui/src/components/solid/refresh-button.tsx":
    case "ui/src/components/solid/radio-navigation.ts":
      return "navigation-helpers";
    case "packages/gateway-protocol/src/theme-builtins.ts":
    case "ui/src/pages/config/config-page.tsx":
      return "config-page";
    case "ui/src/components/config-form.analyze.ts":
    case "ui/src/components/config-form.shared.ts":
    case "src/config/sensitive-paths.ts":
      return "config-form-analysis-runtime";
    case "ui/src/lib/config-form-utils.ts":
    case "ui/src/i18n/lib/config-hint-translation.ts":
    case "ui/src/components/config-form.array-items.ts":
      return "config-form-utils-runtime";
    case "ui/src/components/solid/catalog-discovery.tsx":
    case "ui/src/components/solid/settings-ui.tsx":
    case "ui/src/components/solid/switch.tsx":
    case "ui/src/pages/config/settings-section-header.tsx":
    case "ui/src/lib/reactive/live-checked.ts":
    case "ui/src/lib/reactive/observe-state.ts":
      return "settings-controls-runtime";
    case "ui/src/lib/gateway-page-binding.ts":
    case "ui/src/lib/reactive/gateway-page.ts":
    case "ui/src/lib/sessions/transcript-search.ts":
      return "gateway-page-runtime";
    case "node_modules/typebox/build/guard/guard.mjs":
    case "node_modules/typebox/build/guard/globals.mjs":
    case "node_modules/typebox/build/guard/index.mjs":
    case "node_modules/typebox/build/guard/unicode/unicode.mjs":
    case "node_modules/typebox/build/guard/unicode/unicode_segment.mjs":
      return "protocol-guards";
    case "packages/markdown-core/src/assistant-transcript.ts":
    case "packages/markdown-core/src/assistant-transcript-headers.ts":
    case "packages/markdown-core/src/html-tags.ts":
    case "packages/markdown-core/src/ir-metadata.ts":
      return "deferred-ui-support";
    case "ui/src/pages/chat/components/chat-image-preview-size.ts":
    case "ui/src/pages/chat/components/chat-image-rendition.ts":
    case "ui/src/pages/chat/components/chat-message-image-open.ts":
    case "ui/src/pages/chat/components/chat-message-images-solid.tsx":
    case "ui/src/pages/chat/components/chat-image-actions.tsx":
    case "ui/src/pages/chat/components/chat-message-local-media.ts":
    case "ui/src/pages/chat/components/chat-message-attachment-availability.ts":
    case "ui/src/pages/chat/components/chat-media-playback.ts":
    case "ui/src/pages/chat/components/chat-message-image-loading.ts":
      return "chat-transcript-runtime";
    case "ui/src/pages/chat/chat-provider-review-controller.tsx":
      return "chat-provider-review";
    case "ui/src/pages/chat/chat-command-dispatch.runtime.ts":
    case "ui/src/i18n/locales/en-chat-command-results.ts":
      return "chat-command-dispatch";
    case "ui/src/pages/chat/chat-send-delivery.runtime.ts":
    case "ui/src/pages/chat/chat-send-queue-runtime.ts":
    case "ui/src/pages/chat/chat-model-recovery.runtime.ts":
      return "chat-interaction-runtime";
    case "ui/src/pages/chat/components/chat-context-breakdown.tsx":
    case "src/shared/context-budget-categories.ts":
    case "ui/src/pages/chat/components/chat-context-report.tsx":
    case "ui/src/lib/session-context-report.ts":
      return "chat-context-breakdown";
    case "node_modules/@solidjs/signals/dist/prod/deferred.js":
      return undefined;
    case "ui/src/pages/chat/components/chat-outputs.tsx":
      return "chat-outputs";
    case "ui/src/pages/chat/components/chat-attachment-file.tsx":
    case "ui/src/pages/chat/components/chat-attachment-preview-chip.tsx":
    case "ui/src/pages/chat/components/chat-attachment-preview-strip.tsx":
    case "ui/src/pages/chat/components/chat-comment-preview.tsx":
    case "ui/src/pages/chat/components/chat-composer-pasted-text.tsx":
    case "ui/src/pages/chat/components/chat-pasted-text.tsx":
    case "ui/src/pages/chat/components/chat-selection-annotation-rows.tsx":
      return "chat-attachment-previews";
    case "ui/src/pages/chat/components/chat-details-people-list.tsx":
      return "chat-details-people-list";
    case "ui/src/lib/nodes/device-signing.noble.ts":
    case "ui/src/lib/nodes/device-signing.runtime.ts":
      return "device-signing-runtime";
    case "src/shared/assistant-display-content.ts":
    case "ui/src/pages/chat/chat-live-events.runtime.ts":
    case "ui/src/pages/chat/chat-gateway.ts":
    case "ui/src/pages/chat/tool-stream.ts":
    case "ui/src/pages/chat/tool-stream-status.ts":
    case "ui/src/pages/chat/tool-stream-preamble.ts":
      return "chat-transcript-runtime";
    case "ui/src/pages/chat/chat-mobile-host.runtime.tsx":
    case "ui/src/pages/chat/chat-mobile-scroll-fades.runtime.ts":
    case "ui/src/pages/chat/components/chat-mobile-people-grid.tsx":
    case "ui/src/pages/chat/components/chat-mobile-people-grid.css":
      return "chat-mobile-runtime";
    case "ui/src/lib/device-pair-setup.ts":
      return "device-pair-setup-runtime";
    case "ui/src/lib/channels/index.ts":
      return "channels-runtime";
    case "ui/src/pages/chat/talk/conversation.ts":
      return "talk-conversation-runtime";
    case "ui/src/pages/chat/chat-goal-operations.runtime.ts":
      return "chat-goal-operations-runtime";
    case "ui/src/pages/chat/chat-export.runtime.ts":
    case "ui/src/pages/chat/export.ts":
      return "chat-export-runtime";
    case "ui/src/lib/sessions/session-mutation-operations.runtime.ts":
    case "ui/src/lib/sessions/create.ts":
    case "ui/src/lib/sessions/session-patch-row-facts.ts":
    case "src/shared/session-unread.ts":
    case "ui/src/lib/sessions/session-delete-operation.ts":
      return "session-mutation-runtime";
    case "ui/src/lib/chat/emoji.ts":
      return "emoji-runtime";
    case "node_modules/markdown-it-emoji/lib/data/full.mjs":
      return "emoji-catalog-runtime";
    case "ui/src/components/mascot-animator.ts":
      return "mascot-motion-runtime";
    case "ui/src/components/emoji-search-panel.tsx":
    case "ui/src/styles/emoji-search-panel.css":
      return "emoji-search-panel";
    case "ui/src/pages/chat/components/chat-composer-emoji-options.tsx":
    case "ui/src/pages/chat/components/chat-composer-emoji-engine.ts":
    case "ui/src/pages/chat/components/chat-composer-mention-menu-engine.ts":
    case "ui/src/components/textarea-token-anchor.ts":
    case "ui/src/pages/chat/components/chat-composer-emoji.tsx":
    case "ui/src/pages/chat/components/chat-composer-mention-menu-options.tsx":
    case "ui/src/pages/chat/components/chat-composer-mention-menu.tsx":
    case "ui/src/pages/chat/components/chat-composer-menu.tsx":
    case "ui/src/pages/chat/components/chat-composer-skill-menu-options.tsx":
    case "ui/src/pages/chat/components/chat-composer-skill-menu.tsx":
    case "ui/src/pages/chat/components/chat-composer-slash-menu-options.tsx":
    case "ui/src/pages/chat/components/chat-composer-slash-menu-dom.tsx":
    case "ui/src/pages/chat/components/chat-composer-slash-menu-values.ts":
    case "ui/src/pages/chat/components/chat-composer-slash-menu.tsx":
      return "composer-invocation-menus";
    case "ui/src/app/app-root-focus.ts":
    case "ui/src/app/app-root-focus-view.tsx":
      return "focus-dashboard-runtime";
    case "ui/src/components/solid/gateway-url-confirmation.tsx":
      return "gateway-confirmation-runtime";
    case "ui/src/pages/chat/route-entry.ts":
      return "chat-route-entry";
    case "ui/src/i18n/locales/en-command-palette.ts":
      return "command-discovery-english";
    case "ui/src/i18n/locales/en-model-accounts.ts":
      return "model-account-settings-english";
    case "ui/src/i18n/locales/en-session-organization.ts":
      return "session-management-english";
    case "ui/src/pages/devices/devices-page.tsx":
      return "devices-page";
    case "ui/src/pages/plugins/plugins-page.tsx":
      return "plugins-page";
    case "ui/src/lib/skills-shared.ts":
    case "ui/src/lib/skills-grouping.ts":
    case "ui/src/lib/skills/index.ts":
    case "ui/src/i18n/locales/en-skill-library.ts":
    case "ui/src/i18n/locales/en-skills-browser.ts":
    case "ui/src/pages/skills/skill-status.tsx":
      return "skills-shared";
    case "ui/src/pages/skills/skills-page.tsx":
    case "ui/src/pages/skills/view.tsx":
    case "ui/src/pages/skills/discovery-view.tsx":
    case "ui/src/pages/skills/skill-page-boundary.tsx":
      return "skills-page";
    case "src/config/cron-limits.ts":
    case "src/cron/store/delivery-codec.ts":
    case "src/cron/stagger.ts":
    case "src/shared/iso-time.ts":
    case "src/infra/format-time/parse-offsetless-zoned-datetime.ts":
    case "ui/src/lib/cron/decimal.ts":
    case "ui/src/lib/cron/form.ts":
    case "ui/src/lib/cron/form-schedule.ts":
    case "ui/src/lib/cron/index.ts":
    case "ui/src/lib/cron/jobs-full.ts":
    case "ui/src/lib/cron/payload.ts":
    case "ui/src/lib/cron/run-feedback.ts":
    case "ui/src/lib/cron/runs.ts":
    case "ui/src/lib/cron/scope.ts":
    case "ui/src/lib/cron/webhook-url.ts":
      return "cron-domain";
    case "ui/src/styles/cron.css":
    case "ui/src/pages/cron/cron-page.tsx":
    case "ui/src/pages/cron/cron-page-state.ts":
    case "ui/src/pages/cron/cron-page-presentation.ts":
    case "ui/src/pages/cron/delivery-conversations.ts":
    case "ui/src/pages/cron/event-editor.ts":
    case "ui/src/pages/cron/event-source.ts":
    case "ui/src/pages/cron/human-owner.ts":
    case "ui/src/pages/cron/route-model.ts":
    case "ui/src/pages/cron/view-props.ts":
    case "ui/src/pages/cron/view-controls.tsx":
    case "ui/src/pages/cron/view-job-status.tsx":
    case "ui/src/pages/cron/view-runs.tsx":
    case "ui/src/pages/cron/view.tsx":
    case "src/cron/run-link.ts":
      return "cron-page";
    case "packages/gateway-protocol/src/clawhub-trust-error-details.ts":
    case "packages/gateway-protocol/src/capability-consent-error-details.ts":
    case "packages/gateway-protocol/src/install-policy-warning-error-details.ts":
    case "packages/gateway-protocol/src/schema/plugin-declared-surface-groups.ts":
      return "plugin-contracts-runtime";
    case "ui/src/components/login-gate-solid.tsx":
    case "ui/src/components/login-gate-feedback.ts":
    case "ui/src/i18n/locales/en-login.ts":
    case "ui/src/lib/gateway-secret-shape.ts":
      return "login-runtime";
    case "ui/src/components/sidebar-update-card.tsx":
    case "ui/src/styles/sidebar-update-card.css":
      return "sidebar-update-runtime";
    case "ui/src/components/solid/markdown-html.tsx":
    case "ui/src/components/markdown-parser.ts":
    case "ui/src/components/markdown.ts":
    case "ui/src/components/github-link-target.ts":
    case "ui/src/components/markdown-assistant-transcript.ts":
    case "ui/src/components/markdown-block-presentation.ts":
    case "ui/src/components/markdown-code-blocks.ts":
    case "ui/src/components/markdown-copy.ts":
    case "ui/src/components/markdown-details.ts":
    case "ui/src/components/markdown-file-links.ts":
    case "ui/src/components/markdown-github-refs.ts":
    case "ui/src/components/markdown-human-mentions.ts":
    case "ui/src/components/markdown-icon.ts":
    case "ui/src/components/markdown-json.ts":
    case "ui/src/components/markdown-link-boundary.ts":
    case "ui/src/components/markdown-link-display.ts":
    case "ui/src/components/markdown-raw-content.ts":
    case "ui/src/components/markdown-render-options.ts":
    case "ui/src/components/markdown-sanitizer.ts":
    case "ui/src/components/markdown-session-links.ts":
    case "ui/src/components/markdown-streaming-state.ts":
    case "ui/src/components/markdown-tables.ts":
    case "ui/src/components/markdown-text-replacements.ts":
    case "ui/src/components/markdown-text.ts":
    case "ui/src/components/markdown-windows-paths.ts":
    case "ui/src/lib/markdown-content.ts":
    case "ui/src/i18n/locales/en-chat-media.ts":
    case "ui/src/i18n/locales/en-code-blocks.ts":
    case "ui/src/i18n/locales/en-file-preview.ts":
    case "src/shared/text/citation-control-markers.ts":
      return "markdown-runtime";
    case "ui/src/components/markdown-live.ts":
    case "ui/src/components/markdown-streaming.ts":
    case "ui/src/components/markdown-tokens.ts":
      return "chat-transcript-runtime";
    case "ui/src/styles/session-panel-rail.css":
      return /[?&]inline(?:[=&]|$)/u.test(id) ? "session-panel-rail-inline" : undefined;
    case "ui/src/pages/chat/session-snapshot-database.ts":
      return "session-snapshot-database";
  }

  if (
    moduleIdIncludesPackage(id, "solid-js") ||
    moduleIdIncludesPackage(id, "@solidjs/signals") ||
    moduleIdIncludesPackage(id, "@solidjs/web")
  ) {
    return "solid-runtime";
  }

  if (normalized.startsWith(resolvedLocaleConfigHintsModulePrefix)) {
    return `${controlUiLocaleConfigHintsChunkPrefix}${normalized.slice(resolvedLocaleConfigHintsModulePrefix.length)}`;
  }
  if (normalized.startsWith(resolvedLocaleNamespaceModulePrefix)) {
    const [locale, namespace] = normalized
      .slice(resolvedLocaleNamespaceModulePrefix.length)
      .split("/");
    if (controlUiLocaleErrorNamespaces.includes(namespace!)) {
      return `locale-errors-${locale}`;
    }
    return `locale-namespace-${normalized.slice(resolvedLocaleNamespaceModulePrefix.length).replace("/", "-")}`;
  }

  if (moduleIdIncludesPackage(id, "highlight.js")) {
    return "markdown-highlight-runtime";
  }
  if (moduleIdIncludesPackage(id, "katex")) {
    return MARKDOWN_MATH_CHUNK;
  }
  if (moduleIdIncludesPackage(id, "remend")) {
    return "chat-transcript-runtime";
  }
  if (
    moduleIdIncludesPackage(id, "dompurify") ||
    moduleIdIncludesPackage(id, "markdown-it") ||
    moduleIdIncludesPackage(id, "markdown-it-cjk-friendly") ||
    moduleIdIncludesPackage(id, "get-east-asian-width") ||
    moduleIdIncludesPackage(id, "jsonc-parser") ||
    moduleIdIncludesPackage(id, "entities") ||
    moduleIdIncludesPackage(id, "linkify-it") ||
    moduleIdIncludesPackage(id, "mdurl") ||
    moduleIdIncludesPackage(id, "punycode.js") ||
    moduleIdIncludesPackage(id, "uc.micro")
  ) {
    return "markdown-runtime";
  }

  if (moduleIdIncludesPackage(id, "zod")) {
    return "config-runtime";
  }
  if (moduleIdIncludesPackage(id, "json5")) {
    return "json5-runtime";
  }

  if (moduleIdIncludesPackage(id, "libphonenumber-js")) {
    return "phone-runtime";
  }

  if (moduleIdIncludesPackage(id, "@noble/ed25519")) {
    return "device-signing-runtime";
  }

  return undefined;
}

export function createControlUiCodeSplitting(options: { includeBootGroups?: boolean } = {}) {
  return {
    includeDependenciesRecursively: false,
    groups: [
      {
        name: "control-ui-connection",
        test: (id: string) => controlUiBootManifestKey(id) === "ui/src/main.ts",
        priority: 21,
        includeDependenciesRecursively: true,
      },
      {
        name: (id: string) => controlUiStableChunkName(id) ?? null,
        test: (id: string) => controlUiStableChunkName(id) !== undefined,
        priority: 20,
      },
      {
        name: "control-ui-core",
        test: () => true,
        tags: ["$initial"] as ["$initial"],
        priority: 10,
        maxSize: 4096 * 1024,
      },
      ...(options.includeBootGroups === false
        ? []
        : [
            ...(["shared", "new", "chat"] as const).map((route, index) => {
              const modules = new Set(controlUiBootModules[route]);
              if (route === "shared") {
                modules.add("ui/src/plugins/control-ui-actions.ts");
                modules.add("node_modules/@solidjs/signals/dist/prod/deferred.js");
                modules.add("ui/src/lib/reactive/callback-owner.ts");
                modules.add("ui/src/lib/reactive/visible-poll.ts");
                modules.add("ui/src/lib/platform-label.ts");
                modules.add("ui/src/lib/config/config-mutation-runner.ts");
                modules.add("ui/src/lib/plugins/index.ts");
                modules.add("ui/src/lib/scroll-behavior.ts");
                modules.add("ui/src/lib/clipboard.ts");
                modules.add("ui/src/components/copy-button-state.ts");
                modules.add("ui/src/components/solid/copy-button.tsx");
                modules.add("ui/src/i18n/locales/en-chat-welcome.ts");
                modules.add("ui/src/i18n/locales/en-session-people.ts");
                modules.add("ui/src/i18n/locales/en-session-organization-shared.ts");
                modules.add("ui/src/pages/chat/chat-outbox-retry.ts");
                modules.add("ui/src/lib/chat/chat-selection-quote.ts");
                modules.add("ui/src/pages/chat/composer-capability-catalog.ts");
                modules.add("ui/src/lib/config/mcp-servers.ts");
                modules.add("src/config/patch-replace-paths.ts");
                modules.add("src/infra/plain-object.ts");
                modules.add("src/infra/prototype-keys.ts");
              }
              return {
                name: `control-ui-boot-${route}`,
                test: (id: string) => modules.has(controlUiBootManifestKey(id)),
                priority: route === "chat" ? 5 : 8 - index,
                includeDependenciesRecursively: true,
                minSize: (route === "chat" ? 384 : 128) * 1024,
                maxSize: (route === "shared" || route === "chat" ? 5120 : 1408) * 1024,
              };
            }),
            ...(["shared", "new", "chat"] as const).map((route) => {
              const styles = new Set(
                controlUiBootModules[route].filter((id) => id.endsWith(".css")),
              );
              if (route === "shared") {
                styles.add("ui/src/components/solid/text-overflow.css");
                styles.add("ui/src/styles/select-picker.css");
                styles.add("ui/src/styles/copy-button.css");
                styles.add("ui/src/styles/sidebar-markdown.css");
                styles.add("ui/src/styles/mcp-app-extensions.css");
                styles.add("ui/src/styles/session-panel-rail.css");
              }
              if (route === "new") {
                styles.delete("ui/src/styles/select-picker.css");
              }
              if (route === "chat") {
                styles.delete("ui/src/components/solid/text-overflow.css");
                styles.delete("ui/src/styles/copy-button.css");
                styles.delete("ui/src/styles/sidebar-markdown.css");
                styles.delete("ui/src/styles/mcp-app-extensions.css");
                styles.delete("ui/src/styles/session-panel-rail.css");
                styles.add("ui/src/pages/chat/components/chat-pane-mobile-header.css");
                styles.add("ui/src/pages/chat/components/chat-pane-mobile-composition.css");
                styles.add("ui/src/styles/chat/context-breakdown.css");
                styles.add("ui/src/pages/chat/components/chat-session-activity.css");
                styles.add("ui/src/pages/chat/components/chat-subagents-mobile.css");
                styles.add("ui/src/pages/chat/components/chat-subagents-panel-desktop.css");
                styles.add("ui/src/pages/chat/components/chat-subagents-working.css");
                styles.add("ui/src/pages/chat/components/chat-details-processes.css");
              }
              return {
                name: `control-ui-boot-${route}-styles`,
                test: (id: string) =>
                  !/[?&]inline(?:[=&]|$)/u.test(id) &&
                  (styles.has(controlUiBootManifestKey(id)) ||
                    (route === "chat" &&
                      chatPresentationModules.has(controlUiBootManifestKey(id))) ||
                    (route === "shared" &&
                      controlUiBootManifestKey(id) === "ui/src/components/solid/text-overflow.ts")),
                priority: route === "chat" ? 6 : 9,
                includeDependenciesRecursively: route === "chat",
              };
            }),
          ]),
    ],
  };
}

export const controlUiCodeSplitting = createControlUiCodeSplitting();

export function controlUiIsolatedDesktopRuntimePlugin(): Plugin {
  let config: ResolvedConfig;
  let runtime: Promise<string> | undefined;
  return {
    name: "control-ui-isolated-desktop-runtime",
    apply: "build",
    enforce: "pre",
    configResolved(resolved) {
      config = resolved;
    },
    buildStart() {
      runtime = undefined;
    },
    async resolveDynamicImport(source, importer) {
      if (source !== "@novnc/novnc") {
        return null;
      }
      runtime ??= (async () => {
        const resolved = await this.resolve(source, importer);
        if (!resolved) {
          return this.error("Cannot resolve the Control UI desktop runtime");
        }
        const result = await build({
          configFile: false,
          root: config.root,
          publicDir: false,
          logLevel: "silent",
          build: {
            write: false,
            outDir: config.build.outDir,
            minify: config.build.minify,
            target: config.build.target,
            sourcemap: config.build.sourcemap,
            rolldownOptions: {
              input: resolved.id,
              preserveEntrySignatures: "strict",
              output: {
                entryFileNames: `${config.build.assetsDir}/novnc-[hash].js`,
                strictExecutionOrder: true,
                codeSplitting: false,
              },
            },
          },
        });
        if (Array.isArray(result) || !("output" in result)) {
          return this.error("Expected one Control UI desktop runtime build");
        }
        const entry = result.output.find((output) => output.type === "chunk" && output.isEntry);
        if (!entry) {
          return this.error("Control UI desktop runtime build has no entry");
        }
        for (const output of result.output) {
          this.emitFile(
            output.type === "chunk"
              ? {
                  type: "prebuilt-chunk",
                  fileName: output.fileName,
                  code: output.code,
                  exports: output.exports,
                  map: output.map ?? undefined,
                }
              : { type: "asset", fileName: output.fileName, source: output.source },
          );
        }
        return `./${path.posix.basename(entry.fileName)}`;
      })();
      return { id: await runtime, external: true };
    },
  };
}
