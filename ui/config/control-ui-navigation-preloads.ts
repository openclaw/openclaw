import type { IndexHtmlTransformContext, Plugin } from "vite";
import { collectControlUiStaticAssets } from "./control-ui-boot-preloads.ts";

const entries = {
  "new-session": [
    "pages/new-session/route-loader.ts",
    "pages/new-session/new-session-page-entry.ts",
    "pages/new-session/creation-composer-render.tsx",
  ],
  templates: ["pages/templates/page.tsx"],
  "templates-next": ["pages/templates/page.tsx"],
  dashboards: ["pages/dashboards/dashboards-page.tsx", "components/board/board-document.tsx"],
  usage: ["pages/usage/usage-page.tsx", "pages/usage/route-loader.ts"],
  cron: ["pages/cron/cron-page-entry.tsx", "pages/cron/cron-page.tsx"],
  sessions: ["pages/sessions/sessions-page.tsx"],
  systems: ["pages/systems/systems-route-view.tsx"],
  activity: ["pages/activity/activity-route.tsx"],
  "activity-next": ["components/image-lightbox-content.tsx"],
  meetings: ["pages/meetings/meetings-page.tsx"],
  plugins: ["pages/plugins/plugins-page.tsx"],
  apps: ["pages/apps/apps-page.tsx"],
  portals: ["pages/portals/portals-page.tsx"],
  palette: ["components/command-palette.tsx"],
  "model-picker": ["pages/chat/components/chat-model-picker-panel.tsx"],
  "chat-next": [
    "pages/chat/components/chat-composer-queue.tsx",
    "pages/chat/components/chat-effort-picker-panel.tsx",
    "pages/chat/components/chat-composer-plus-menu-content.tsx",
    "pages/chat/components/chat-header-panel-menu-content.tsx",
    "pages/chat/components/chat-sidebar-region.runtime.tsx",
  ],
  profile: ["pages/profile/profile-page.tsx", "components/settings-sidebar-shell.tsx"],
  appearance: [
    "pages/config/config-page.tsx",
    "components/settings-sidebar-shell.tsx",
    "app/theme-catalog.ts",
  ],
  "advanced-next": ["pages/config/security.tsx"],
  "roster-next": ["pages/chat/route-entry.ts"],
  shortcuts: ["components/keyboard-shortcuts-dialog.tsx"],
  debug: [
    "pages/debug/debug-overlay.ts",
    "pages/debug/debug-overlay-content.ts",
    "pages/debug/debug-overlay-frame.ts",
    "pages/debug/debug-overlay-layout.runtime.ts",
  ],
};

const intentEntries = {
  "chat-session-menu": "pages/chat/components/chat-header-session-menu-content.tsx",
  "sidebar-menus": "components/sidebar-menus-render.tsx",
};

export function collectControlUiNavigationPreloads(
  bundle: NonNullable<IndexHtmlTransformContext["bundle"]>,
): Record<string, string[]> {
  const chunks = Object.values(bundle).filter((output) => output.type === "chunk");
  const findChunk = (source: string) => {
    const modulePath = `/ui/src/${source}`;
    return (
      chunks.find((candidate) => candidate.facadeModuleId?.endsWith(modulePath)) ??
      chunks.find((candidate) =>
        Object.keys(candidate.modules).some((id) => id.endsWith(modulePath)),
      )
    );
  };
  const result: Record<string, string[]> = {};
  for (const [name, sources] of Object.entries(entries)) {
    const assets = new Set<string>();
    for (const source of sources) {
      const chunk = findChunk(source);
      if (chunk) {
        collectControlUiStaticAssets(bundle, chunk.fileName, assets);
      }
    }
    if (assets.size) {
      result[name] = [...assets].filter(
        (file) => bundle[file]?.type === "chunk" || file.endsWith(".css"),
      );
    }
  }
  for (const [name, source] of Object.entries(intentEntries)) {
    const chunk = findChunk(source);
    if (chunk) {
      result[name] = [chunk.fileName];
    }
  }
  return result;
}

export function controlUiNavigationPreloadsPlugin(): Plugin {
  let fileName: string | undefined;
  return {
    name: "control-ui-navigation-preloads",
    apply: "build",
    generateBundle: {
      order: "pre",
      handler(_options, bundle) {
        const manifest = collectControlUiNavigationPreloads(bundle);
        if (Object.keys(manifest).length) {
          fileName = this.getFileName(
            this.emitFile({
              type: "asset",
              name: "navigation-preloads.json",
              source: JSON.stringify(manifest),
            }),
          );
        }
      },
    },
    transformIndexHtml: {
      order: "post",
      handler() {
        return fileName
          ? [
              {
                tag: "meta",
                attrs: { id: "openclaw-navigation-preloads", content: fileName },
                injectTo: "head",
              },
            ]
          : [];
      },
    },
  };
}
