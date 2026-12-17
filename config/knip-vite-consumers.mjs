import fs from "node:fs";
import path from "node:path";
import { listDirectoryTreeStrictSync } from "../src/infra/directory-walk.ts";

/**
 * @param {string} source
 * @param {string} filePath
 * @returns {string}
 */
export function compileViteConfigConsumers(source, filePath) {
  // Vite config is excluded from Knip's production graph. Model its real
  // runnerImport property reads here without disabling Vite's alias discovery.
  const imports = [];
  const controlUiVitePath = path.resolve("ui/vite.config.ts");
  const controlUiViteSource = fs.readFileSync(controlUiVitePath, "utf8");
  const controlUiChunkingPath = path.resolve("ui/config/control-ui-chunking.ts");
  // The script-export pass deliberately excludes the UI workspace. Preserve
  // imports from the build configs without pulling the UI source tree into it.
  for (const [configPath, configSource] of [
    [controlUiVitePath, controlUiViteSource],
    [controlUiChunkingPath, fs.readFileSync(controlUiChunkingPath, "utf8")],
  ]) {
    for (const [, names, specifier] of configSource.matchAll(
      /^\s*import\s*\{([^}]+)\}\s*from\s*["']((?:\.\.\/)+scripts\/[^"'\r\n]+)["'];?/gmu,
    )) {
      const target = path.resolve(path.dirname(configPath), specifier);
      const relative = path
        .relative(path.dirname(path.resolve(filePath)), target)
        .replaceAll("\\", "/");
      imports.push(`import {${names}} from ${JSON.stringify(relative)};`);
    }
  }
  for (const [sourcePath, moduleSpecifier] of [
    ["ui/vite.config.ts", "./src/app-route-paths.ts"],
    ["ui/config/control-ui-locales.ts", "../../scripts/lib/control-ui-i18n-catalog.ts"],
  ]) {
    const vitePath = path.resolve(sourcePath);
    const viteSource =
      vitePath === controlUiVitePath ? controlUiViteSource : fs.readFileSync(vitePath, "utf8");
    for (const [, alias, specifier] of viteSource.matchAll(
      /\bconst\s+\{\s*module(?:\s*:\s*(\w+))?(?:\s*,\s*dependencies(?:\s*:\s*\w+)?)?\s*\}\s*=\s*await\s+runnerImport<\s*typeof import\("([^"\r\n]+)"\)\s*>/gu,
    )) {
      if (specifier !== moduleSpecifier) {
        continue;
      }
      const binding = alias ?? "module";
      const members = new Set(
        [...viteSource.matchAll(new RegExp(`\\b${binding}\\.(\\w+)`, "gu"))].flatMap(
          ([, member]) => (member ? [member] : []),
        ),
      );
      if (members.size === 0) {
        continue;
      }
      const target = path.resolve(path.dirname(vitePath), specifier);
      const relative = path
        .relative(path.dirname(path.resolve(filePath)), target)
        .replaceAll("\\", "/");
      const names = [...members].map(
        (name, index) => `${name} as __vite${imports.length}_${index}`,
      );
      imports.push(`import { ${names.join(", ")} } from ${JSON.stringify(relative)};`);
    }
  }
  const documentThemePath = path.resolve("ui/config/control-ui-document-theme.ts");
  const documentThemeSource = fs.readFileSync(documentThemePath, "utf8");
  for (const [, specifier] of documentThemeSource.matchAll(
    /\bentryPoints:\s*\[\s*fileURLToPath\(new URL\("([^"\r\n]+)", import\.meta\.url\)\)\s*\]/gu,
  )) {
    const relative = path
      .relative(
        path.dirname(path.resolve(filePath)),
        path.resolve(path.dirname(documentThemePath), specifier),
      )
      .replaceAll("\\", "/");
    imports.push(`import ${JSON.stringify(relative)};`);
  }
  // Solid's named lazy export is selected by a string rather than a property
  // read. Derive the edges from every live production loader in the UI so
  // deleting a loader stays detectable and a new loader needs no registration.
  const lazyLoaderPattern =
    /\blazy\(\s*\(\) => import\("([^"\r\n]+)"\),\s*\{\s*export:\s*"(\w+)"/gu;
  for (const { dirent: entry, relativePath } of listDirectoryTreeStrictSync("ui/src")) {
    if (!entry.isFile() || !/\.tsx?$/u.test(entry.name) || /\.test\.tsx?$/u.test(entry.name)) {
      continue;
    }
    const lazyPath = path.resolve("ui/src", relativePath);
    const lazySource = fs.readFileSync(lazyPath, "utf8");
    if (!lazySource.includes("export:")) {
      continue;
    }
    for (const [, specifier, name] of lazySource.matchAll(lazyLoaderPattern)) {
      const relative = path
        .relative(
          path.dirname(path.resolve(filePath)),
          path.resolve(path.dirname(lazyPath), specifier),
        )
        .replaceAll("\\", "/");
      imports.push(
        `import { ${name} as __solidLazy${imports.length} } from ${JSON.stringify(relative)};`,
      );
    }
  }
  return `${source}\n${imports.join("\n")}`;
}
