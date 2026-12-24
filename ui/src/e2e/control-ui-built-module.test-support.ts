import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { parseSync } from "vite";
import { inject } from "vitest";
import { selectControlUiRoutePreloads } from "../../../src/gateway/control-ui-route-preloads.ts";
import { extractControlUiStartupAssetPaths } from "../../config/control-ui-startup-assets.ts";

export async function failControlUiModuleForDocuments(
  page: Page,
  module: RegExp,
  failedDocumentCount = 1,
) {
  let documentSequence = 0;
  const requestedDocuments = new Set<number>();
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      documentSequence += 1;
    }
  });
  await page.route("**/index.html", async (route) => {
    if (
      route.request().headers()["x-openclaw-reachability-probe"] !== "1" ||
      requestedDocuments.size === 0
    ) {
      await route.fallback();
      return;
    }
    await route.fulfill({
      contentType: "text/html",
      body: '<script>globalThis.OPENCLAW_CONTROL_UI_BUILD_INFO={"buildId":"replacement-test-build"};</script>',
    });
  });
  await page.route(module, async (route) => {
    requestedDocuments.add(documentSequence);
    if (requestedDocuments.size <= failedDocumentCount) {
      await route.abort("internetdisconnected");
      return;
    }
    await route.fallback();
  });
  return { documentCount: () => requestedDocuments.size };
}

function builtAssetRequest(files: string[]): RegExp {
  if (files.length === 0) {
    throw new Error("Expected at least one built Control UI asset");
  }
  const names = files.map((file) => path.basename(file).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  return new RegExp(`/assets/(?:${names.join("|")})(?:\\?.*)?$`, "u");
}

function buildPaths(buildRoot: string | undefined) {
  if (!buildRoot) {
    throw new Error("Built Control UI requests require the bundled Control UI E2E server");
  }
  return { assetsDir: path.join(buildRoot, "assets"), html: path.join(buildRoot, "index.html") };
}

// Each isolated test file serves one immutable preview at a time. Keep only its source names.
let sourceMaps: { assetsDir: string; entries: { file: string; sources: string[] }[] } | undefined;

function readModuleSources(assetsDir: string) {
  if (sourceMaps?.assetsDir !== assetsDir) {
    const entries = readdirSync(assetsDir)
      .filter((file) => file.endsWith(".js.map"))
      .map((file) => {
        const map: { sources: string[] } = JSON.parse(
          readFileSync(path.join(assetsDir, file), "utf8"),
        );
        return { file, sources: map.sources.map((entry) => entry.replaceAll("\\", "/")) };
      });
    sourceMaps = { assetsDir, entries };
  }
  return sourceMaps.entries;
}

export function controlUiE2eBuiltModuleRequest(
  modulePath: string,
  buildRoot = inject("controlUiE2eBuildRoot"),
): RegExp {
  const { assetsDir } = buildPaths(buildRoot);
  const source = modulePath.replaceAll("\\", "/");
  const maps = readModuleSources(assetsDir);
  const findChunks = (id: string) =>
    maps
      .filter(({ sources }) => sources.some((entry) => entry.endsWith(`/${id}`)))
      .map(({ file }) => file);
  let chunks = findChunks(source);
  if (chunks.length === 0 && source.endsWith(".ts")) {
    const file = new URL(`../../../${source}`, import.meta.url);
    const { module } = parseSync(source, readFileSync(file, "utf8"));
    const exports = module.staticExports
      .flatMap((item) => item.entries)
      .filter((item) => !item.isType);
    const target = exports.length === 1 ? exports[0]?.moduleRequest?.value : undefined;
    if (target?.startsWith(".")) {
      chunks = findChunks(path.posix.join(path.posix.dirname(source), target));
    }
  }
  if (chunks.length !== 1) {
    throw new Error(`Expected one built chunk for ${modulePath}, found ${chunks.length}`);
  }
  return builtAssetRequest([chunks[0]!.slice(0, -".map".length)]);
}

export function controlUiE2eBuiltAssetRequest(
  sourcePath: string,
  buildRoot = inject("controlUiE2eBuildRoot"),
): RegExp {
  const { assetsDir } = buildPaths(buildRoot);
  const source = readFileSync(sourcePath);
  const assets = readdirSync(assetsDir).filter(
    (file) =>
      path.extname(file) === path.extname(sourcePath) &&
      readFileSync(path.join(assetsDir, file)).equals(source),
  );
  if (assets.length !== 1) {
    throw new Error(`Expected one built asset for ${sourcePath}, found ${assets.length}`);
  }
  return builtAssetRequest(assets);
}

export function controlUiE2eRouteStylesheetRequest(
  route: "chat" | "new",
  loadedRoute: "chat" | "new",
): RegExp {
  const html = readFileSync(buildPaths(inject("controlUiE2eBuildRoot")).html, "utf8");
  const loaded = new Set(
    extractControlUiStartupAssetPaths(selectControlUiRoutePreloads(html, loadedRoute)),
  );
  return builtAssetRequest(
    extractControlUiStartupAssetPaths(selectControlUiRoutePreloads(html, route)).filter(
      (file) => file.endsWith(".css") && !loaded.has(file),
    ),
  );
}
