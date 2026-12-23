// @vitest-environment node
import { build } from "vite";
import { expect, it } from "vitest";
import { controlUiNavigationPreloadsPlugin } from "../../config/control-ui-navigation-preloads.ts";

it("describes the emitted static JS/CSS graph without importing optional dynamic code", async () => {
  const modules: Record<string, string> = {
    "/entry.js":
      'import { shared } from "/shared.js"; globalThis.shared = shared; globalThis.page = () => import("/fixture/ui/src/pages/templates/page.tsx"); globalThis.plusMenu = () => import("/fixture/ui/src/pages/chat/components/chat-composer-plus-menu-content.tsx");',
    "/fixture/ui/src/pages/templates/page.tsx":
      'import "/page.css"; import { shared } from "/shared.js"; export const render = () => shared; export const dialog = () => import("/dialog.js");',
    "/page.css": ".templates-page { color: red; }",
    "/shared.js": 'export const shared = "shared";',
    "/dialog.js": "globalThis.dialogLoaded = true;",
    "/fixture/ui/src/pages/chat/route-entry.ts":
      'import "/chat.css"; export { render } from "/chat-view.js";',
    "/chat-view.js":
      'import { shared } from "/shared.js"; export const render = () => shared; export const dialog = () => import("/chat-dialog.js");',
    "/chat.css": ".chat-page { color: blue; }",
    "/chat-dialog.js": "globalThis.chatDialogLoaded = true;",
    "/fixture/ui/src/pages/chat/components/chat-composer-plus-menu-content.tsx":
      'import "/plus.css"; export const subview = () => import("/plus-subview.js");',
    "/plus.css": ".plus-menu { color: green; }",
    "/plus-subview.js": "globalThis.plusSubviewLoaded = true;",
    "/fixture/ui/src/components/sidebar-menus-render.tsx":
      'import "/sidebar.css"; export { shared } from "/shared.js";',
    "/fixture/ui/src/pages/chat/components/chat-header-session-menu-content.tsx":
      'import "/header.css"; export { shared } from "/shared.js";',
    "/header.css": ".header-menu { color: blue; }",
    "/fixture/ui/src/pages/chat/components/chat-model-picker-panel.tsx": "export const model = 1;",
    "/fixture/ui/src/pages/chat/components/chat-effort-picker-panel.tsx":
      "export const effort = 1;",
    "/sidebar.css": ".sidebar-menu { color: red; }",
  };
  const built = await build({
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "navigation-fixture",
        resolveId: (id) => (id in modules ? id : undefined),
        load: (id) => modules[id],
        generateBundle: {
          order: "pre",
          handler(_options, bundle) {
            const pluginAsset = "assets/plugin-island.js";
            this.emitFile({
              type: "asset",
              fileName: pluginAsset,
              source: "globalThis.plugin = true;",
            });
            for (const chunk of Object.values(bundle)) {
              if (
                chunk.type === "chunk" &&
                "/fixture/ui/src/pages/templates/page.tsx" in chunk.modules
              ) {
                expect(chunk.viteMetadata).toBeDefined();
                chunk.viteMetadata!.importedAssets.add(pluginAsset);
              }
            }
          },
        },
      },
      controlUiNavigationPreloadsPlugin(),
    ],
    build: {
      write: false,
      rolldownOptions: {
        input: {
          entry: "/entry.js",
          page: "/fixture/ui/src/pages/templates/page.tsx",
          chat: "/fixture/ui/src/pages/chat/route-entry.ts",
          header: "/fixture/ui/src/pages/chat/components/chat-header-session-menu-content.tsx",
          model: "/fixture/ui/src/pages/chat/components/chat-model-picker-panel.tsx",
          effort: "/fixture/ui/src/pages/chat/components/chat-effort-picker-panel.tsx",
          sidebar: "/fixture/ui/src/components/sidebar-menus-render.tsx",
        },
        preserveEntrySignatures: "allow-extension",
        output: {
          strictExecutionOrder: true,
          codeSplitting: {
            groups: [{ name: "shared-page", test: /(?:page\.tsx|chat-view\.js|shared\.js)$/u }],
          },
        },
      },
    },
  });
  if (Array.isArray(built) || !("output" in built)) {
    throw new Error("Expected one production bundle");
  }
  const descriptor = built.output.find(
    (file) => file.type === "asset" && file.names.includes("navigation-preloads.json"),
  );
  if (!descriptor || descriptor.type !== "asset") {
    throw new Error("Missing navigation descriptor");
  }
  const manifest: Record<string, string[]> = JSON.parse(String(descriptor.source));
  const page = built.output.find(
    (file) =>
      file.type === "chunk" && file.facadeModuleId === "/fixture/ui/src/pages/templates/page.tsx",
  );
  const dialog = built.output.find((file) => file.type === "chunk" && "/dialog.js" in file.modules);
  expect(manifest.templates).toContain(page?.fileName);
  expect(manifest.templates?.some((file) => file.endsWith(".css"))).toBe(true);
  expect(manifest.templates).not.toContain(dialog?.fileName);
  expect(manifest.templates).not.toContain("assets/plugin-island.js");
  expect(manifest["templates-next"]).toEqual(manifest.templates);
  const chat = built.output.find(
    (file) =>
      file.type === "chunk" && file.facadeModuleId === "/fixture/ui/src/pages/chat/route-entry.ts",
  );
  const chatView = built.output.find(
    (file) => file.type === "chunk" && "/chat-view.js" in file.modules,
  );
  const chatDialog = built.output.find(
    (file) => file.type === "chunk" && "/chat-dialog.js" in file.modules,
  );
  expect(chat?.fileName).not.toBe(chatView?.fileName);
  expect(manifest["roster-next"]).toContain(chat?.fileName);
  expect(manifest["roster-next"]).toContain(chatView?.fileName);
  expect(manifest["roster-next"]?.some((file) => file.endsWith(".css"))).toBe(true);
  expect(manifest["roster-next"]).not.toContain(chatDialog?.fileName);
  const plus = built.output.find(
    (file) =>
      file.type === "chunk" &&
      file.facadeModuleId?.endsWith("/chat-composer-plus-menu-content.tsx"),
  );
  const plusSubview = built.output.find(
    (file) => file.type === "chunk" && "/plus-subview.js" in file.modules,
  );
  expect(plusSubview).toBeDefined();
  expect(manifest["chat-next"]).toContain(plus?.fileName);
  expect(manifest["chat-next"]?.some((file) => file.endsWith(".css"))).toBe(true);
  expect(manifest["chat-next"]).not.toContain(plusSubview?.fileName);
  for (const name of ["header", "sidebar", "model", "effort"]) {
    const entry = built.output.find((file) => file.type === "chunk" && file.name === name);
    expect(entry).toBeDefined();
    expect(manifest["chat-next"]).toContain(entry?.fileName);
    if (name === "header" || name === "sidebar") {
      expect(entry?.viteMetadata?.importedCss.size).toBe(1);
      expect(manifest["chat-next"]).toEqual(
        expect.arrayContaining([...entry!.viteMetadata!.importedCss]),
      );
    }
  }
  expect(manifest["roster-next"]).not.toContain("assets/plugin-island.js");
  expect(descriptor.fileName).toMatch(/^assets\/navigation-preloads-[\w-]+\.json$/u);
});
