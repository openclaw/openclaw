import type { IndexHtmlTransformContext, Plugin } from "vite";
import { CONTROL_UI_ROUTE_PRELOAD_ATTRIBUTE } from "../../src/gateway/control-ui-route-preloads.ts";
import { controlUiBootEntryRoute, controlUiBootManifestKey } from "./control-ui-chunking.ts";

const sharedInteractionEntries = new Set([
  "ui/src/pages/chat/components/chat-composer-mention-menu-engine.ts",
  "ui/src/pages/chat/components/chat-composer-emoji-engine.ts",
  "ui/src/pages/chat/components/chat-composer-slash-menu.tsx",
  "ui/src/pages/chat/components/chat-composer-slash-menu-options.tsx",
  "ui/src/pages/chat/components/chat-composer-skill-menu.tsx",
  "ui/src/pages/chat/components/chat-composer-skill-menu-options.tsx",
  "ui/src/pages/chat/components/chat-composer-mention-menu.tsx",
  "ui/src/pages/chat/components/chat-composer-mention-menu-options.tsx",
  "ui/src/pages/chat/components/chat-composer-emoji.tsx",
  "ui/src/pages/chat/components/chat-composer-emoji-options.tsx",
  "ui/src/components/app-sidebar-online.tsx",
]);
const chatInteractionEntries = new Set([
  "ui/src/pages/chat/chat-composer-capability-host.tsx",
  "ui/src/pages/chat/components/chat-context-breakdown.tsx",
  "ui/src/components/markdown-live.ts",
  "ui/src/pages/chat/components/chat-details-environment-body.tsx",
  "ui/src/pages/chat/chat-pane-session-operations.ts",
  "ui/src/pages/chat/chat-send-delivery.runtime.ts",
  "ui/src/pages/chat/chat-live-events.runtime.ts",
  "ui/src/pages/chat/tool-stream.ts",
  "ui/src/pages/chat/chat-command-dispatch.runtime.ts",
  "ui/src/pages/chat/chat-pane-session-operations.runtime.ts",
]);
const offlineEntries = new Set([
  "ui/src/components/login-gate-solid.tsx",
  "ui/src/lib/protocol-validators.generated/history-state.js",
]);

export function collectControlUiStaticAssets(
  bundle: NonNullable<IndexHtmlTransformContext["bundle"]>,
  file: string,
  assets: Set<string>,
): void {
  if (assets.has(file)) {
    return;
  }
  assets.add(file);
  const chunk = bundle[file];
  if (chunk?.type !== "chunk") {
    return;
  }
  for (const dependency of chunk.imports) {
    collectControlUiStaticAssets(bundle, dependency, assets);
  }
  for (const asset of [
    ...(chunk.viteMetadata?.importedCss ?? []),
    ...(chunk.viteMetadata?.importedAssets ?? []),
  ]) {
    assets.add(asset);
  }
}

export function collectControlUiBootAssets(
  bundle: NonNullable<IndexHtmlTransformContext["bundle"]>,
) {
  const chunks = Object.values(bundle).filter((output) => output.type === "chunk");
  const initial = new Set<string>();
  for (const chunk of chunks.filter((entry) => entry.isEntry)) {
    collectControlUiStaticAssets(bundle, chunk.fileName, initial);
  }
  const routes = { chat: new Set(initial), new: new Set(initial) };
  const interactions = { chat: new Set<string>(), new: new Set<string>() };
  const offline = new Set(initial);
  for (const chunk of chunks) {
    if (
      Object.keys(chunk.modules).some(
        (id) => controlUiBootManifestKey(id) === "ui/src/lib/nodes/device-signing.runtime.ts",
      )
    ) {
      for (const assets of Object.values(routes)) {
        collectControlUiStaticAssets(bundle, chunk.fileName, assets);
      }
    }
  }
  for (const [route, entry] of [
    ["chat", "ui/src/pages/chat/route-entry.ts"],
    ["new", "ui/src/pages/new-session/new-session-page-entry.ts"],
  ] as const) {
    const chunk = chunks.find((candidate) =>
      [candidate.facadeModuleId, ...Object.keys(candidate.modules)].some(
        (id) => id && controlUiBootManifestKey(id) === entry,
      ),
    );
    if (chunk) {
      collectControlUiStaticAssets(bundle, chunk.fileName, routes[route]);
    }
  }
  for (const chunk of chunks) {
    const entries = chunk.facadeModuleId ? [chunk.facadeModuleId] : Object.keys(chunk.modules);
    if (entries.some((id) => offlineEntries.has(controlUiBootManifestKey(id)))) {
      collectControlUiStaticAssets(bundle, chunk.fileName, offline);
    }
    for (const route of ["chat", "new"] as const) {
      if (
        entries.some((id) => {
          const key = controlUiBootManifestKey(id);
          if (key === "ui/src/app/session-placement-startup.runtime.ts") {
            return route === "new";
          }
          const owner = controlUiBootEntryRoute(id);
          return owner === "shared" || owner === route;
        })
      ) {
        collectControlUiStaticAssets(bundle, chunk.fileName, routes[route]);
      }
      if (
        entries.some((id) => {
          const key = controlUiBootManifestKey(id);
          return (
            sharedInteractionEntries.has(key) ||
            (route === "chat" && chatInteractionEntries.has(key))
          );
        })
      ) {
        collectControlUiStaticAssets(bundle, chunk.fileName, interactions[route]);
      }
    }
  }
  for (const assets of [...Object.values(routes), ...Object.values(interactions), offline]) {
    let added;
    do {
      added = false;
      for (const chunk of chunks) {
        if (
          !assets.has(chunk.fileName) &&
          chunk.isDynamicEntry &&
          chunk.moduleIds.length === 0 &&
          chunk.imports.length > 0 &&
          chunk.imports.every((file) => assets.has(file))
        ) {
          collectControlUiStaticAssets(bundle, chunk.fileName, assets);
          added = true;
        }
      }
    } while (added);
  }
  const interactionOnly = { chat: new Set<string>(), new: new Set<string>() };
  for (const route of ["chat", "new"] as const) {
    for (const file of interactions[route]) {
      if (!routes[route].has(file)) {
        interactionOnly[route].add(file);
        routes[route].add(file);
      }
    }
  }
  return { initial, ...routes, offline, interactionOnly };
}

export function controlUiBootPreloadsPlugin(): Plugin {
  return {
    name: "control-ui-boot-preloads",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html, context) {
        const bundle = context.bundle;
        if (!bundle) {
          return html;
        }
        const assets = collectControlUiBootAssets(bundle);
        const importedStyles = new Set<string>();
        for (const output of Object.values(bundle)) {
          if (output.type === "chunk") {
            for (const file of output.viteMetadata?.importedCss ?? []) {
              importedStyles.add(file);
            }
          }
        }
        const templates = (["chat", "new"] as const).map((route) => {
          const links = [...assets[route]]
            .filter(
              (file) =>
                !assets.initial.has(file) &&
                (bundle[file]?.type === "chunk" || importedStyles.has(file)),
            )
            .map((file) => ({
              tag: "link",
              attrs: file.endsWith(".css")
                ? {
                    rel: "preload",
                    as: "style",
                    crossorigin: "",
                    ...(assets.interactionOnly[route].has(file) ? { fetchpriority: "low" } : {}),
                    href: `./${file}`,
                  }
                : {
                    ...(assets.interactionOnly[route].has(file)
                      ? { rel: "preload", as: "script", fetchpriority: "low" }
                      : { rel: "modulepreload" }),
                    crossorigin: "",
                    href: `./${file}`,
                  },
            }));
          return {
            tag: "template",
            attrs: { [CONTROL_UI_ROUTE_PRELOAD_ATTRIBUTE]: route },
            children: links,
            injectTo: "head" as const,
          };
        });
        return { html, tags: templates };
      },
    },
  };
}
