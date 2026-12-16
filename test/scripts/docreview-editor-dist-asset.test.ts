import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  collectPackageDistImportErrors,
  collectPackageDistImports,
} from "../../scripts/lib/package-dist-imports.mjs";
import { resolvePackageStaticAssetEntries } from "../../scripts/lib/static-extension-assets.mts";

const EXTENSION_DIST_DIR = "dist/extensions/docreview";
const ENTRY = `${EXTENSION_DIST_DIR}/index.js`;

// The review router reads the editor with new URL(\"./editor.js\", import.meta.url)
// when no editor path is passed. Bundled into the extension entry, that URL
// resolves relative to dist/extensions/docreview/, so the package must ship the
// editor there too; the CI dist-closure check counts the URL as an import edge.
it("ships the OpenReview editor where the bundled fallback URL resolves", () => {
  const packageDir = fileURLToPath(new URL("../../extensions/docreview/", import.meta.url));
  const router = fs.readFileSync(path.join(packageDir, "src", "ui", "router.ts"), "utf8");
  const fallback = /new URL\(\s*"(\.[^"]+)"\s*,\s*import\.meta\.url\s*\)/u.exec(router);
  expect(fallback?.[1], "the review router keeps a module-relative editor fallback").toBe(
    "./editor.js",
  );

  const probe = `new URL("${fallback![1]}", import.meta.url);`;
  const edges = collectPackageDistImports({ files: [ENTRY], readText: () => probe });
  expect(edges.map((edge) => edge.importedPath)).toEqual([`${EXTENSION_DIST_DIR}/editor.js`]);

  const declared = resolvePackageStaticAssetEntries(
    JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8")) as Record<
      string,
      unknown
    >,
  ).map((entry) => `${EXTENSION_DIST_DIR}/${entry.output}`);
  expect(declared).toContain(`${EXTENSION_DIST_DIR}/editor.js`);

  expect(
    collectPackageDistImportErrors({
      files: [ENTRY, ...declared],
      readText: (file) => (file === ENTRY ? probe : ""),
    }),
  ).toEqual([]);
});
