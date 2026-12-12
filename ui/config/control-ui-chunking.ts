// Control UI config module wires control ui chunking behavior.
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
// Fresh /new and /chat captures separate shared boot work from route-only work.
// The generator disables these groups so stale entries cannot feed back into it.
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
  "ui/src/pages/chat/components/chat-details-process-row.tsx",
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
  // Canonical manifest key: vendor modules key from their innermost
  // node_modules entry so pnpm virtual-store paths match; first-party modules
  // key repo-relative.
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
    // Share document CSS without coupling style-only consumers to page chrome or inline CSS text.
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
      // Catalogs load these together; shared category icons must not pull in either page.
      return "plugin-catalog-runtime";
    case "ui/src/components/sandbox-host.ts":
    case "ui/src/components/mcp-app-security.ts":
    case "ui/src/lib/widget-sandbox-host.ts":
    case "ui/src/lib/reactive/window-message.ts":
      // Shared sandbox transport helpers otherwise add a separate HTTP wave to Board.
      return "widget-sandbox-runtime";
    case "ui/src/components/modal-dialog.tsx":
    case "ui/src/components/solid/modal-dialog.tsx":
    case "ui/src/components/solid/modal-dialog.css":
    case "ui/src/components/solid/modal-scroll-lock.css":
      // Dialogs share the existing creation controls without loading the New Session route.
      return "route-controls-runtime";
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
      // Root and subviews share chrome; keep it in the root's compressed chunk.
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
      // Shared readers load with the first CI panel; row copy controls remain independent.
      return "chat-ci-automation-control";
    case "ui/src/styles/agents.css":
    case "ui/src/styles/agent-emoji-picker.css":
    case "ui/src/styles/multi-select.css":
      // Overview always uses these controls; share styles without loading route renderers.
      return "agents-styles";
    case "ui/src/pages/chat/components/chat-details-people.css":
    case "ui/src/pages/chat/components/chat-outputs.css":
    case "ui/src/pages/chat/components/chat-details-environment-desktop.css":
      // Share styles without making Outputs import the Details renderer.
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
      // Draft navigation belongs to the optional template flow.
      return "template-draft-runtime";
    case "src/shared/dedupe-by-key.ts":
      // Config search shares this helper without loading optional session UI.
      return "control-ui-boot-shared";
    case "ui/src/lib/text-diff.ts":
    case "ui/src/pages/chat/components/chat-message-media.ts":
    case "ui/src/pages/chat/components/chat-message-deferred.tsx":
    case "ui/src/pages/chat/components/widget-preview-layout.ts":
    case "ui/src/lib/chat/youtube-video.ts":
    case "ui/src/lib/gateway-client-kind.ts":
    // Activity uses media custody, deferred facades, and client labels, not Chat presentation.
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
    case "ui/src/components/file-kind.ts":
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
    case "ui/src/pages/plugins/plugin-icon-owner.ts":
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
      // Shared owners load together without retaining Chat's renderers on other routes.
      return "deferred-ui-support";
    case "src/agents/core-tool-facts.ts":
    case "ui/src/pages/chat/chat-tool-icon-artwork.ts":
      // Optional artwork loads alongside its metadata; the live row already has its semantic glyph.
      return "plugin-tool-artwork";
    case "ui/src/styles/panel-loading-skeleton.css":
      // Keep the inline string with its renderer so recursive Chat grouping cannot capture it.
      return "deferred-ui-support";
    case "ui/src/components/mcp-app-catalog.tsx":
    case "ui/src/lib/mcp-app-catalog.ts":
      // Apps and discovery-enabled composers share the catalog without loading each other.
      return "mcp-app-catalog";
    case "ui/src/components/mcp-app-pane-events.ts":
    case "ui/src/lib/mcp-app-message-content.ts":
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
      // Shared Board/MCP owners, catalogs, and labels must not load Chat's styles on other routes.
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
    // Agent selection and other route controls use the same picker view. Recovery
    // imports this group too, without needing the New Session composer.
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
      // Creation fetches these together; keep their compression without a whole route.
      return "route-controls-runtime";
    case "ui/src/components/solid/hub-page-header.tsx":
    case "ui/src/components/solid/settings-workspace.tsx":
    case "ui/src/components/solid/settings-select.tsx":
    case "ui/src/lib/timezone-suggestions.ts":
      // Page chrome and its selectors stay separate from shared controls in lazy Chat panels.
      return "route-chrome";
    case "ui/src/lib/phone-layout.ts":
    case "ui/src/lib/reactive/pending-focus.ts":
    case "ui/src/components/solid/menu-trigger.tsx":
    case "ui/src/components/menu-shortcut-activation.ts":
    case "ui/src/components/solid/refresh-button.tsx":
    case "ui/src/components/solid/radio-navigation.ts":
      // Share small navigation helpers without coupling their callers to page renderers.
      return "navigation-helpers";
    case "packages/gateway-protocol/src/theme-builtins.ts":
    case "ui/src/pages/config/config-page.tsx":
      // Theme descriptions are used by Settings, not by the startup branding resolver.
      return "config-page";
    case "ui/src/components/config-form.analyze.ts":
    case "ui/src/components/config-form.shared.ts":
    case "src/config/sensitive-paths.ts":
      // Analysis stays independent of the optional editor's value validator.
      return "config-form-analysis-runtime";
    case "ui/src/lib/config-form-utils.ts":
    case "ui/src/i18n/lib/config-hint-translation.ts":
    case "ui/src/components/config-form.array-items.ts":
      // Lightweight shape readers must not acquire analysis, validation, or Settings copy.
      return "config-form-utils-runtime";
    case "ui/src/components/solid/catalog-discovery.tsx":
    case "ui/src/components/solid/settings-ui.tsx":
    case "ui/src/components/solid/switch.tsx":
    case "ui/src/pages/config/settings-section-header.tsx":
    case "ui/src/lib/reactive/live-checked.ts":
    case "ui/src/lib/reactive/observe-state.ts":
      // Keep the switch with its settings consumers and live binding: no cyclic request.
      return "settings-controls-runtime";
    case "ui/src/lib/gateway-page-binding.ts":
    case "ui/src/lib/reactive/gateway-page.ts":
    case "ui/src/lib/sessions/transcript-search.ts":
      // These readers already load the binding; avoid separate first-visit requests.
      return "gateway-page-runtime";
    case "node_modules/typebox/build/guard/guard.mjs":
    case "node_modules/typebox/build/guard/globals.mjs":
    case "node_modules/typebox/build/guard/index.mjs":
    case "node_modules/typebox/build/guard/unicode/unicode.mjs":
    case "node_modules/typebox/build/guard/unicode/unicode_segment.mjs":
      // Schema consumers own these guards. Chat's bulk read limit is schema-independent.
      return "protocol-guards";
    case "packages/markdown-core/src/assistant-transcript.ts":
    case "packages/markdown-core/src/assistant-transcript-headers.ts":
    case "packages/markdown-core/src/html-tags.ts":
    case "packages/markdown-core/src/ir-metadata.ts":
      // Text annotations also serve plain-text consumers without loading the parser.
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
    // Keep optional compression groups separate from code evaluated by text-only Chat.
    case "ui/src/pages/chat/chat-send-delivery.runtime.ts":
    case "ui/src/pages/chat/chat-send-queue-runtime.ts":
    case "ui/src/pages/chat/chat-model-recovery.runtime.ts":
    case "ui/src/pages/chat/chat-command-dispatch.runtime.ts":
    case "ui/src/pages/chat/chat-pane-session-operations.ts":
    case "ui/src/pages/chat/chat-pane-session-operations.runtime.ts":
      return "chat-interaction-runtime";
    case "ui/src/pages/chat/components/chat-context-breakdown.tsx":
    case "src/shared/context-budget-categories.ts":
    case "ui/src/pages/chat/components/chat-context-report.tsx":
    case "ui/src/pages/chat/components/chat-details-environment-body.tsx":
    case "ui/src/lib/session-context-report.ts":
      return "chat-interaction-runtime";
    case "node_modules/@solidjs/signals/dist/prod/deferred.js":
      // Route readers share this hook below without adding it to eager Solid code.
      return undefined;
    case "ui/src/pages/chat/components/chat-outputs.tsx":
      return "chat-outputs";
    case "packages/media-core/src/base64.ts":
    case "ui/src/pages/chat/chat-editor-attachments.runtime.ts":
      return "chat-editor-attachments";
    case "ui/src/pages/chat/components/chat-attachment-image.ts":
      return "chat-attachment-resize";
    case "ui/src/pages/chat/components/chat-attachment-file.tsx":
    case "ui/src/pages/chat/components/chat-attachment-preview-chip.tsx":
    case "ui/src/pages/chat/components/chat-attachment-preview-strip.tsx":
    case "ui/src/pages/chat/components/chat-comment-preview.tsx":
    case "ui/src/pages/chat/components/chat-composer-pasted-text.tsx":
    case "ui/src/pages/chat/components/chat-pasted-text.tsx":
    case "ui/src/pages/chat/components/chat-selection-annotation-rows.tsx":
      // Keep comment and pasted-text chips with their composer and saved-annotation rows.
      return "chat-attachment-previews";
    case "ui/src/pages/chat/components/chat-details-people-list.tsx":
      return "chat-details-people-list";
    // Defer noble initialization inside this chunk without another cold-boot request.
    case "ui/src/lib/nodes/device-signing.noble.ts":
    case "ui/src/lib/nodes/device-signing.runtime.ts":
      return "device-signing-runtime";
    case "src/shared/assistant-display-content.ts":
    case "ui/src/pages/chat/chat-live-events.runtime.ts":
    case "ui/src/pages/chat/chat-gateway.ts":
    case "ui/src/pages/chat/tool-stream.ts":
    case "ui/src/pages/chat/tool-stream-status.ts":
    case "ui/src/pages/chat/tool-stream-preamble.ts":
      // Chat loads events and media together; keep both out of the route entry.
      return "chat-transcript-runtime";
    case "ui/src/pages/chat/chat-mobile-host.runtime.tsx":
    case "ui/src/pages/chat/chat-mobile-scroll-fades.runtime.ts":
    case "ui/src/pages/chat/components/chat-mobile-people-grid.tsx":
    case "ui/src/pages/chat/components/chat-mobile-people-grid.css":
      // Keep gesture and People implementations separate from retained header chrome.
      return "chat-mobile-runtime";
    case "ui/src/lib/device-pair-setup.ts":
      // Pairing loads on interaction; the earlier boot capture must not pull it into either route.
      return "device-pair-setup-runtime";
    case "ui/src/lib/channels/index.ts":
      // Channel owners load on their first consumer, outside earlier shared boot captures.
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
      // Session actions must not import whole route chunks through earlier boot captures.
      return "session-mutation-runtime";
    case "ui/src/lib/chat/emoji.ts":
      // Typed shortcodes need Markdown context parsing; a visual picker does not.
      return "emoji-runtime";
    case "node_modules/markdown-it-emoji/lib/data/full.mjs":
      return "emoji-catalog-runtime";
    case "ui/src/components/mascot-animator.ts":
      // Only visible mascots request motion; stale boot captures must not keep it eager.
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
      // Share interaction-only rows without four separate preload-map entries.
      return "composer-invocation-menus";
    case "ui/src/app/app-root-focus.ts":
    case "ui/src/app/app-root-focus-view.tsx":
      return "focus-dashboard-runtime";
    case "ui/src/components/solid/gateway-url-confirmation.tsx":
      // A pending target owns this dialog; ordinary boot never requests it.
      return "gateway-confirmation-runtime";
    case "ui/src/pages/chat/route-entry.ts":
      // Pending New Session previews must render while the Chat route entry waits.
      return "chat-route-entry";
    case "ui/src/i18n/locales/en-command-palette.ts":
      return "command-discovery-english";
    case "ui/src/i18n/locales/en-model-accounts.ts":
      return "model-account-settings-english";
    case "ui/src/i18n/locales/en-session-organization.ts":
      // Slash commands use shared labels; management copy loads with its own consumers.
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
      // Skills and Agents already load this presentation and its shared dependencies together.
      return "skills-shared";
    case "ui/src/pages/skills/skills-page.tsx":
    case "ui/src/pages/skills/view.tsx":
    case "ui/src/pages/skills/discovery-view.tsx":
    case "ui/src/pages/skills/skill-page-boundary.tsx":
      // Lists already load these together; skill detail pages keep their lazy imports.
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
      // These shared Cron owners already load together in Cron and Agents.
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
      // These modules already load on first visit; detail/editor views stay lazy.
      return "cron-page";
    case "packages/gateway-protocol/src/clawhub-trust-error-details.ts":
    case "packages/gateway-protocol/src/capability-consent-error-details.ts":
    case "packages/gateway-protocol/src/install-policy-warning-error-details.ts":
    case "packages/gateway-protocol/src/schema/plugin-declared-surface-groups.ts":
      // Shared protocol readers must not pull the lazy Plugins page into chat.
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
      // Parser extensions and sanitization are shared by non-Chat documents.
      return "markdown-runtime";
    case "ui/src/components/markdown-live.ts":
    case "ui/src/components/markdown-streaming.ts":
    case "ui/src/components/markdown-tokens.ts":
      // Only live Chat uses these; static Markdown still loads its own parser.
      return "chat-transcript-runtime";
    case "ui/src/styles/session-panel-rail.css":
      // Inline consumers keep their text; the raw sheet shares the cross-route style group.
      return /[?&]inline(?:[=&]|$)/u.test(id) ? "session-panel-rail-inline" : undefined;
    case "ui/src/pages/chat/session-snapshot-database.ts":
      // Warm boot reads while the Gateway connects; the chat boot group made it wait for the whole route.
      return "session-snapshot-database";
  }

  if (
    moduleIdIncludesPackage(id, "solid-js") ||
    moduleIdIncludesPackage(id, "@solidjs/signals") ||
    moduleIdIncludesPackage(id, "@solidjs/web")
  ) {
    // Keep Solid's eager initializers out of route groups, with one compression dictionary.
    return "solid-runtime";
  }

  if (normalized.startsWith(resolvedLocaleConfigHintsModulePrefix)) {
    return `${controlUiLocaleConfigHintsChunkPrefix}${normalized.slice(resolvedLocaleConfigHintsModulePrefix.length)}`;
  }
  if (normalized.startsWith(resolvedLocaleNamespaceModulePrefix)) {
    const [locale, namespace] = normalized
      .slice(resolvedLocaleNamespaceModulePrefix.length)
      .split("/");
    // The local-error registrar prepares these together. Share their request without
    // pulling them into the locale entry or changing when their copy is installed.
    if (controlUiLocaleErrorNamespaces.includes(namespace!)) {
      return `locale-errors-${locale}`;
    }
    return `locale-namespace-${normalized.slice(resolvedLocaleNamespaceModulePrefix.length).replace("/", "-")}`;
  }

  // Code highlighting is requested by the first completed code block; it must
  // not share the parser/sanitizer chunk used by ordinary transcript prose.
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
    // Keep the parser closure with its lazy consumers, outside stale shared boot captures.
    return "markdown-runtime";
  }

  if (moduleIdIncludesPackage(id, "zod")) {
    return "config-runtime";
  }
  if (moduleIdIncludesPackage(id, "json5")) {
    // Config parsing loads only when a config consumer warms it.
    return "json5-runtime";
  }

  if (moduleIdIncludesPackage(id, "libphonenumber-js")) {
    return "phone-runtime";
  }

  // Keep fallback digests separate so secure contexts only download the signer.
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
        // The connection must evaluate before the application. Do not let a
        // shared dependency pull a later rendering group back into this entry.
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
        // The initial graph is already eager; one dictionary avoids serial h1 requests.
        maxSize: 4096 * 1024,
      },
      ...(options.includeBootGroups === false
        ? []
        : [
            ...(["shared", "new", "chat"] as const).map((route, index) => {
              const modules = new Set(controlUiBootModules[route]);
              if (route === "shared") {
                // Plugin contributions can initialize after the New Session boot capture.
                modules.add("ui/src/plugins/control-ui-actions.ts");
                // Both routes read deferred resources; share their existing boot partition.
                modules.add("node_modules/@solidjs/signals/dist/prod/deferred.js");
                // Callback-backed leaf owners already share the boot projection runtime.
                modules.add("ui/src/lib/reactive/callback-owner.ts");
                // Portal polling must not load optional session controls or a separate chunk.
                modules.add("ui/src/lib/reactive/visible-poll.ts");
                // Opened person cards share labels with New Session, not its composer chunk.
                modules.add("ui/src/lib/platform-label.ts");
                // Keep existing cross-route config writers in their shared boot chunk.
                modules.add("ui/src/lib/config/config-mutation-runner.ts");
                modules.add("ui/src/lib/plugins/index.ts");
                // Settings deep links use reduced-motion scrolling without loading Chat.
                modules.add("ui/src/lib/scroll-behavior.ts");
                // Shared roster and dialog controls copy without loading Chat.
                modules.add("ui/src/lib/clipboard.ts");
                modules.add("ui/src/components/copy-button-state.ts");
                modules.add("ui/src/components/solid/copy-button.tsx");
                // Cross-route labels must not pull the New Session or Chat renderers.
                modules.add("ui/src/i18n/locales/en-chat-welcome.ts");
                modules.add("ui/src/i18n/locales/en-session-people.ts");
                modules.add("ui/src/i18n/locales/en-session-organization-shared.ts");
                // Placement and delivery share retries without importing either route's bundle.
                modules.add("ui/src/pages/chat/chat-outbox-retry.ts");
                // Chat sends and New Session creation quote selections identically.
                modules.add("ui/src/lib/chat/chat-selection-quote.ts");
                // Creation still uses the catalog; Chat constructs its capability owner on demand.
                modules.add("ui/src/pages/chat/composer-capability-catalog.ts");
                modules.add("ui/src/lib/config/mcp-servers.ts");
                modules.add("src/config/patch-replace-paths.ts");
                modules.add("src/infra/plain-object.ts");
                modules.add("src/infra/prototype-keys.ts");
              }
              return {
                name: `control-ui-boot-${route}`,
                test: (id: string) => modules.has(controlUiBootManifestKey(id)),
                // Shared dependencies must be assigned first, or a route group pulls
                // them (and therefore other routes) into its eagerly imported chunk.
                priority: route === "chat" ? 5 : 8 - index,
                includeDependenciesRecursively: true,
                // Keep each measured boot partition together instead of queueing
                // several fragments over HTTP/1.1. Shared and route-only code
                // retain separate groups and their existing lazy boundaries.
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
                // The sidebar owner filter and New Session share the picker skin.
                styles.add("ui/src/styles/select-picker.css");
                // Copy controls also serve dialogs outside the Chat route.
                styles.add("ui/src/styles/copy-button.css");
                // Document styles also serve Agents without loading Chat's visible renderers.
                styles.add("ui/src/styles/sidebar-markdown.css");
                styles.add("ui/src/styles/mcp-app-extensions.css");
                // Terminal renders this rail immediately without needing Chat's stylesheet.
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
                // These optional views share the route's preloaded stylesheet.
                styles.add("ui/src/pages/chat/components/chat-pane-mobile-header.css");
                styles.add("ui/src/pages/chat/components/chat-pane-mobile-composition.css");
                styles.add("ui/src/styles/chat/context-breakdown.css");
                styles.add("ui/src/pages/chat/components/chat-session-activity.css");
                // The child reader's styles compress better in the existing chat sheet.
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
                // One stylesheet per measured route set, without per-page JS facades.
                // Keep it separate from core CSS to preserve its existing size ceiling.
                // Custodian shares presentation, not Chat's pane and composer.
                // Integer priorities keep shared/New Session owners ahead of it.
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
      // noVNC awaits browser codec detection at module scope. In the main graph,
      // that disables Rolldown's facade optimization even for unrelated boot entries.
      // Bundle it unchanged and retain the desktop owner's dynamic import/await.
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
        // Vite emits the desktop importer and this runtime in the same assets directory.
        return `./${path.posix.basename(entry.fileName)}`;
      })();
      return { id: await runtime, external: true };
    },
  };
}
