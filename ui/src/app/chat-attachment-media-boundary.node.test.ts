// @vitest-environment node
import { isBuiltin } from "node:module";
import path from "node:path";
import { build, normalizePath } from "vite";
import { expect, it } from "vitest";
import { controlUiSolidPlugin } from "../../config/control-ui-solid.ts";
import controlUiViteConfig from "../../vite.config.ts";

it("bundles Chat attachment metadata without Node built-ins", async () => {
  const entries = [
    "lib/chat/message-extract.ts",
    "lib/chat/message-normalizer.ts",
    "lib/mcp-app-message-content.ts",
    "pages/chat/attachment-api.ts",
    "pages/chat/attachment-restoration.ts",
    "pages/chat/chat-history-actions.ts",
    "pages/chat/chat-pending-input-display.ts",
    "pages/chat/components/chat-audio-recorder.ts",
    "pages/chat/components/chat-text-attachment.tsx",
  ].map((file) => normalizePath(path.resolve(import.meta.dirname, "..", file)));
  const mediaImporters = new Set<string>();
  const builtins = new Set<string>();
  await build({
    configFile: false,
    publicDir: false,
    plugins: controlUiSolidPlugin(),
    logLevel: "silent",
    resolve: controlUiViteConfig({ command: "build" }).resolve,
    build: {
      write: false,
      rolldownOptions: {
        input: entries,
        external(id, importer) {
          if (isBuiltin(id)) {
            builtins.add(id);
          }
          // Isolate the media edges of each UI entry, then follow all their dependencies.
          if (importer && entries.includes(importer)) {
            const source = normalizePath(id);
            if (!source.includes("/packages/media-core/src/") && !source.includes("/src/media/")) {
              return id !== "@openclaw/media-core" && !id.startsWith("@openclaw/media-core/");
            }
            mediaImporters.add(importer);
          }
          return false;
        },
      },
    },
  });
  expect(mediaImporters).toEqual(new Set(entries));
  expect(builtins).toEqual(new Set());
});
