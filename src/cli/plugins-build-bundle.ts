import { createRequire, isBuiltin } from "node:module";
import { dirname, join, resolve } from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { parse } from "acorn";
import type { BuildOptions, BuildResult, PluginBuild } from "esbuild";
import { pluginStateOperationStem } from "../plugins/package-entrypoints.js";
import { ExpectedCliError, throwExpectedCliError } from "./expected-cli-error.js";
import { createSolidControlUiBuildPlugin } from "./plugins-build-solid.js";

const moduleLocationImport = "openclaw-plugin-bundle:module-location";
const runtimeFilesImport = "openclaw-plugin-bundle:runtime-files";
const loadDiagnostics = {
  "unsupported-require-call": "error",
  "indirect-require": "error",
} satisfies BuildOptions["logOverride"];

type PluginBundleOptions = Omit<
  BuildOptions,
  | "bundle"
  | "format"
  | "write"
  | "metafile"
  | "logLevel"
  | "logOverride"
  | "inject"
  | "plugins"
  | "minifySyntax"
> & { platform: "node" | "browser"; absWorkingDir: string };

function isPluginBundleHostImport(specifier: string): boolean {
  return isBuiltin(specifier) || specifier === "openclaw" || specifier.startsWith("openclaw/");
}

export async function buildPluginBundle(options: PluginBundleOptions) {
  const require = createRequire(join(options.absWorkingDir, "package.json"));
  let builder: typeof import("esbuild");
  try {
    // SAFETY: Resolve the compiler installed by the author in the plugin package.
    builder = require("esbuild") as typeof import("esbuild");
  } catch (cause) {
    const message =
      "Install esbuild in this plugin's devDependencies, then run plugins build again.";
    throw new ExpectedCliError({ message, humanOutput: message, machineOutput: message, cause });
  }
  const backend = options.platform === "node";
  const recovery = backend
    ? "Use literal import or require paths and embed runtime resources, or use the regular package-install flow."
    : "Use literal browser imports, or provide prebuilt browser assets without package.json openclaw.controlUi.";
  const bindings = backend
    ? 'metadata as "import.meta", directory as __dirname, filename as __filename, resolve as "require.resolve"'
    : 'resolve as "require.resolve"';
  let result: BuildResult<{ write: false; metafile: true }>;
  try {
    result = await builder.build({
      ...options,
      bundle: true,
      format: "esm",
      write: false,
      metafile: true,
      minifySyntax: true,
      logLevel: "silent",
      logOverride: {
        ...loadDiagnostics,
        "unsupported-dynamic-import": "silent",
      },
      inject: [moduleLocationImport],
      plugins: [
        ...(!backend ? [createSolidControlUiBuildPlugin(options.absWorkingDir)] : []),
        {
          name: "plugin-bundle",
          setup(build: PluginBuild) {
            build.onResolve({ filter: /^openclaw-plugin-bundle:module-location$/ }, () => ({
              path: "module-location",
              namespace: "plugin-bundle",
              sideEffects: false,
            }));
            build.onLoad({ filter: /.*/, namespace: "plugin-bundle" }, () => ({
              contents: [
                `export { ${bindings} } from "${runtimeFilesImport}";`,
                ...(backend
                  ? [
                      'import { createRequire } from "node:module"; export default createRequire(import.meta.url);',
                    ]
                  : []),
              ].join("\n"),
              loader: "js",
            }));
            build.onResolve({ filter: /^openclaw-plugin-bundle:runtime-files$/ }, () => ({
              path: runtimeFilesImport,
              external: true,
              sideEffects: false,
            }));
            if (backend) {
              build.onResolve({ filter: /.*/ }, ({ path, kind }) =>
                kind === "require-call" && isPluginBundleHostImport(path)
                  ? { path, namespace: "plugin-bundle-host" }
                  : undefined,
              );
              build.onLoad({ filter: /.*/, namespace: "plugin-bundle-host" }, ({ path }) => ({
                contents: isBuiltin(path)
                  ? `import load from "${moduleLocationImport}"; module.exports = load(${JSON.stringify(path)});`
                  : `import * as host from ${JSON.stringify(path)}; module.exports = host;`,
                loader: "js",
              }));
            }
          },
        },
      ],
    });
  } catch (cause) {
    if (
      cause instanceof Error &&
      "errors" in cause &&
      Array.isArray(cause.errors) &&
      cause.errors.some(
        (diagnostic: unknown) =>
          isRecord(diagnostic) &&
          typeof diagnostic.id === "string" &&
          Object.hasOwn(loadDiagnostics, diagnostic.id),
      )
    ) {
      const message = `${cause.message}\n${recovery}`;
      throw new ExpectedCliError({ message, humanOutput: message, machineOutput: message, cause });
    }
    throw cause;
  }
  const outputs = result.metafile.outputs;
  const imports = Object.values(outputs).flatMap((output) => output.imports);
  if (imports.some((item) => item.path === runtimeFilesImport)) {
    const reason = backend
      ? "Plugin artifacts cannot use module-relative runtime files or require.resolve."
      : "Control UI builds cannot use require.resolve.";
    throwExpectedCliError(`${reason} ${recovery}`);
  }
  const outputPaths = new Set(
    Object.keys(outputs).map((file) => resolve(options.absWorkingDir, file)),
  );
  if (
    imports.some((item) =>
      item.external
        ? !backend || !isPluginBundleHostImport(item.path)
        : !outputPaths.has(resolve(options.absWorkingDir, item.path)),
    ) ||
    (backend && result.outputFiles.some((file) => !file.path.endsWith(".js")))
  ) {
    throwExpectedCliError(
      backend
        ? "Plugin artifact must bundle all dependencies into its JavaScript runtime files."
        : "Control UI builds must bundle their browser dependencies.",
    );
  }
  for (const file of result.outputFiles) {
    if (
      file.path.endsWith(".js") &&
      hasUnbundledReference(
        parse(file.text, { ecmaVersion: "latest", sourceType: "module" }),
        backend,
        (specifier) =>
          (backend && isPluginBundleHostImport(specifier)) ||
          ((specifier.startsWith("./") || specifier.startsWith("../")) &&
            outputPaths.has(resolve(dirname(file.path), specifier))),
      )
    ) {
      throwExpectedCliError(
        `Dynamic imports in plugin builds must use bundled literal paths; a retained import expression in ${file.path} will not be bundled. ${recovery}`,
      );
    }
  }
  return result.outputFiles.toSorted((left, right) => left.path.localeCompare(right.path));
}

function hasUnbundledReference(
  node: unknown,
  backend: boolean,
  isBundled: (specifier: string) => boolean,
): boolean {
  const pending: unknown[] = [node];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!isRecord(current)) {
      continue;
    }
    if (
      backend &&
      current.type === "Property" &&
      isRecord(current.key) &&
      ((!current.computed && current.key.name === "moduleName") ||
        current.key.value === "moduleName") &&
      isRecord(current.value) &&
      typeof current.value.value === "string"
    ) {
      const name = current.value.value;
      const stem = pluginStateOperationStem(name);
      if (stem && !isBundled(`./${stem}.js`)) {
        throwExpectedCliError(
          `Missing plugin state operation module ${name}. Build it beside the backend entry before packing.`,
        );
      }
    }
    if (current.type === "ImportExpression") {
      const source = current.source;
      if (
        !isRecord(source) ||
        source.type !== "Literal" ||
        typeof source.value !== "string" ||
        !isBundled(source.value)
      ) {
        return true;
      }
    }
    for (const value of Object.values(current)) {
      for (const child of Array.isArray(value) ? value : [value]) {
        pending.push(child);
      }
    }
  }
  return false;
}
