import { resolveUiTypeScriptPath } from "./vitest.ui-paths.mjs";

// The shared UI runner reuses its module graph across fresh jsdom registries.
// Tests in this list depend on module singletons or custom-element registration
// matching the current registry, so they need a fresh graph in the isolated lane.
export const uiIsolatedTestFiles = [
  "ui/src/app/app-host.server-prefs.test.ts",
  "ui/src/app/bootstrap.gateway-credentials.test.ts",
  "ui/src/app/bootstrap.test.ts",
  "ui/src/app/early-gateway.test.ts",
  // The rejected update card import must not poison the shared module registry.
  "ui/src/app/navigation-surface-view.stale-build.test.tsx",
  "ui/src/app/router-outlet.test.tsx",
  "ui/src/components/app-sidebar-native-gateways.test.ts",
  // The cold-view proof holds imports that other sidebar suites already load.
  "ui/src/components/app-sidebar-lazy-views.test.tsx",
  // Captured native frame functions must belong to this file's JSDOM window.
  "ui/src/components/app-sidebar.catalog-events.test.ts",
  // The catalog suite exceeds the CI deadline in a shared Bun worker.
  "ui/src/components/app-sidebar.catalog.test.ts",
  // The held MCP renderer import must not be preloaded by another suite.
  "ui/src/components/board/board-widget-cell-mcp-app.test.tsx",
  // Holds the report chunk before first import to prove the cold widget boundary.
  "ui/src/components/board/board-widget-cell-plugin.test.ts",
  "ui/src/components/board/core-board-widget.test.tsx",
  "ui/src/components/gateway-url-confirmation.test.ts",
  "ui/src/components/link-reader-title-tooltip.test.ts",
  // Import rejection fixtures must not poison the shared module registry.
  "ui/src/components/lazy-entry-feedback.test.tsx",
  "ui/src/components/sidebar-attention-lazy-failure.test.ts",
  "ui/src/components/markdown-tables.test.ts",
  "ui/src/components/mcp-app-bridge.test.ts",
  "ui/src/components/mcp-app-panel.test.tsx",
  "ui/src/components/mcp-app-view-lifecycle.test.ts",
  "ui/src/components/mcp-app-view-resize.test.ts",
  "ui/src/components/mcp-app-view.test.ts",
  "ui/src/components/promise-modal-host-loading.test.ts",
  "ui/src/components/resizable-divider.test.ts",
  "ui/src/components/sidebar-update-card.test.ts",
  "ui/src/components/tooltip-loading.test.ts",
  "ui/src/components/viewer-facepile.test.ts",
  "ui/src/pages/agents/memory/memory-panel.test.ts",
  // Holds quota metrics before first open to prove the synchronous focus boundary.
  "ui/src/pages/chat/chat-composer-context-retention.test.tsx",
  // A failed optional icon import must not poison the shared module registry.
  "ui/src/pages/chat/chat-provider-icon-lazy.test.tsx",
  // Retired wire bodies must collect while the cold progress import is still held.
  "ui/src/pages/chat/chat-history-progress-loading.test.ts",
  // Tail retirement holds the first import; prior chat suites must not preload it.
  "ui/src/pages/chat/chat-history-tail-loading.test.ts",
  // Prefetch owns cancellation and retry while its shared packet runtime loads.
  "ui/src/pages/chat/session-prefetch-loading.test.ts",
  // Holds the live dispatcher import before another chat suite can preload it.
  "ui/src/pages/chat/chat-live-events.test.ts",
  "ui/src/pages/chat/chat-outbox-recovery-owner.test.ts",
  "ui/src/pages/chat/chat-outbox-recovery.test.ts",
  "ui/src/pages/chat/chat-page-attachment-handoff.test.ts",
  "ui/src/pages/chat/chat-page-draft-commit.test.ts",
  "ui/src/pages/chat/chat-page-session-refresh.test.ts",
  "ui/src/pages/chat/chat-page.test.ts",
  "ui/src/pages/chat/chat-pane-attachment-handoff.test.ts",
  "ui/src/pages/chat/chat-pane-board.test.ts",
  "ui/src/pages/chat/chat-pane-catalog.test.ts",
  // The retained Files owner must use this suite's view mock and fresh module graph.
  "ui/src/pages/chat/chat-pane-files-retirement.test.tsx",
  "ui/src/pages/chat/chat-pane-history-packets.test.ts",
  // Cold paging imports must not reuse a prior suite's resolved runtime.
  "ui/src/pages/chat/chat-pane-history-runtime-failure.test.ts",
  "ui/src/pages/chat/chat-pane-history-runtime-loading.test.ts",
  "ui/src/pages/chat/chat-pane-history.test.ts",
  "ui/src/pages/chat/chat-pane-identity.test.ts",
  "ui/src/pages/chat/chat-pane-keyboard-focus.test.ts",
  "ui/src/pages/chat/chat-pane-lifecycle.test.ts",
  // Holds mobile chrome before first paint to verify its reserved layout slots.
  "ui/src/pages/chat/chat-pane-mobile-chrome-loading.test.tsx",
  "ui/src/pages/chat/chat-pane-pull-requests.test.ts",
  "ui/src/pages/chat/chat-pane-retained-presentation.test.ts",
  "ui/src/pages/chat/chat-pane-retention.test.ts",
  "ui/src/pages/chat/chat-pane-swarm-startup.test.ts",
  "ui/src/pages/chat/chat-pane.read-marker.test.ts",
  "ui/src/pages/chat/chat-pane.session-discussion.test.ts",
  "ui/src/pages/chat/chat-pane.test.ts",
  "ui/src/pages/chat/chat-pane-tool-icons.test.tsx",
  // Holds the editor import before first use; other comment suites load it eagerly.
  "ui/src/pages/chat/components/chat-annotation-lazy.test.ts",
  "ui/src/pages/chat/components/chat-selection-popup-lazy.test.ts",
  // The cold widget placeholder proof holds the renderer import.
  "ui/src/pages/chat/components/chat-message-deferred.test.tsx",
  // Holds the rich-message import before first use by any other transcript suite.
  "ui/src/pages/chat/components/chat-rich-message-lazy.test.tsx",
  "ui/src/pages/chat/components/chat-transcript-controller.test.ts",
  "ui/src/pages/chat/components/chat-transcript-geometry.test.ts",
  "ui/src/pages/chat/components/chat-transcript-invalidation.test.ts",
  "ui/src/pages/chat/components/chat-receipt-fanout.test.ts",
  "ui/src/pages/chat/components/chat-transcript-message-reveal.test.ts",
  // Deferred widget module mocks must not poison later lazy consumers.
  "ui/src/pages/chat/components/widget-registration.test.tsx",
  "ui/src/pages/config/config-page.custom-theme.test.ts",
  "ui/src/pages/config/memory-mutation-owner.test.ts",
  "ui/src/pages/config/memory-page.test.ts",
  "ui/src/pages/new-session/draft-persistence.test.ts",
  "ui/src/pages/new-session/new-session-attachment-lazy.test.ts",
  "ui/src/pages/sessions/sessions-page.archived.test.ts",
].map((file) => resolveUiTypeScriptPath(file));

const uiIsolatedTestFileSet = new Set(uiIsolatedTestFiles);

export function isUiIsolatedTestFile(value) {
  return uiIsolatedTestFileSet.has(value.replaceAll("\\", "/"));
}
