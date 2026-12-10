import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  getEmbeddedStandaloneRuntimeRoot,
  readStandaloneRuntimeManifest,
  resolveOpenClawCliInvocation,
} from "../../cli-invocation.mjs";
import { isBunRuntime } from "../daemon/runtime-binary.js";
import { resolveOpenClawPackageRootSync } from "./openclaw-root.js";
import { resolveExternalPackageRuntimeEntrypointUrl } from "./runtime-process-url.js";
import { resolveRuntimeArgs, runtimeNeedsTypeScriptLoader } from "./runtime-worker-url.js";
import { tryProcessCwd } from "./safe-cwd.js";

const requireFromHere = createRequire(import.meta.url);
const OPENCLAW_CLI_ENTRY_BASENAMES = new Set(["openclaw", "openclaw.mjs"]);
const OPENCLAW_PACKAGE_ENTRY_PATHS = new Set([
  path.join("dist", "entry.js"),
  path.join("dist", "entry.mjs"),
  path.join("dist", "index.js"),
  path.join("dist", "index.mjs"),
  path.join("src", "entry.ts"),
]);

/** Keep parent runtime flags, pin its known TSX preload, and leave debugger ownership behind. */
export function filterOpenClawChildExecArgv(
  execArgv: readonly string[],
  sourceRoot?: string,
): string[] {
  const filtered: string[] = [];
  for (let index = 0; index < execArgv.length; index += 1) {
    const arg = execArgv[index] ?? "";
    if (/^--inspect(?:-brk|-wait|-port)?(?:=|$)/.test(arg)) {
      const next = execArgv[index + 1];
      if (!arg.includes("=") && typeof next === "string" && !next.startsWith("-")) {
        index += 1;
      }
      continue;
    }
    // Runtimes resolve bare preloads from the child cwd. Pin only our known TSX
    // spelling; unrelated parent import hooks retain their own semantics.
    const bareTsx = arg === "tsx" && execArgv[index - 1] === "--import";
    filtered.push(
      sourceRoot && (bareTsx || arg === "--import=tsx")
        ? `${bareTsx ? "" : "--import="}${pathToFileURL(requireFromHere.resolve("tsx", { paths: [sourceRoot] })).href}`
        : arg,
    );
  }
  return filtered;
}

function buildPackageRootCliArgs(packageRoot: string, execPath: string): string[] {
  const sourceEntryUrl = resolveExternalPackageRuntimeEntrypointUrl("sourceCli", packageRoot);
  const sourceEntry = fileURLToPath(sourceEntryUrl);
  if (fs.existsSync(sourceEntry)) {
    try {
      const runtimeArgs = runtimeNeedsTypeScriptLoader(sourceEntry, execPath)
        ? ["--import", import.meta.resolve("tsx")]
        : resolveRuntimeArgs(execPath);
      return [...runtimeArgs, sourceEntry];
    } catch {
      // A checkout without TSX can still use its built package launcher.
    }
  }
  return [
    ...resolveRuntimeArgs(execPath),
    fileURLToPath(resolveExternalPackageRuntimeEntrypointUrl("cliLauncher", packageRoot)),
  ];
}

export function resolveOpenClawCliEntryPath(argv1: string | undefined): string | undefined {
  const entry = argv1?.trim();
  if (!entry) {
    return entry;
  }
  try {
    // Pin argv and package discovery before an installation selector can move.
    return fs.realpathSync(entry);
  } catch {
    // Missing entries retain the caller's existing fallback.
    return entry;
  }
}

export function resolveCurrentOpenClawCliInvocation(
  args: readonly string[],
  options: {
    moduleUrl?: string;
  } = {},
): Readonly<{
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
}> {
  const execPath = process.execPath;
  const embeddedRoot = getEmbeddedStandaloneRuntimeRoot();
  const manifest = embeddedRoot ? undefined : readStandaloneRuntimeManifest(execPath);
  const standaloneRoot =
    embeddedRoot ??
    (manifest ? path.resolve(path.dirname(execPath), manifest.runtime.path) : undefined);
  if (standaloneRoot) {
    return { ...resolveOpenClawCliInvocation({ execPath, args }), cwd: standaloneRoot };
  }

  // Only loose installations need entry discovery and source-loader preparation.
  const entry = resolveOpenClawCliEntryPath(process.argv[1]);
  const cwd = tryProcessCwd();
  const entryPackageRoot = entry ? resolveOpenClawPackageRootSync({ argv1: entry }) : null;
  const packageRoot =
    entryPackageRoot ??
    resolveOpenClawPackageRootSync({
      argv1: entry,
      cwd,
      moduleUrl: options.moduleUrl ?? import.meta.url,
    });
  const invocationCwd =
    packageRoot ?? cwd ?? (entry ? path.dirname(path.resolve(entry)) : path.dirname(execPath));
  const sourceEntry = packageRoot ? path.join(packageRoot, "src", "entry.ts") : undefined;

  const currentEntry =
    entry &&
    entry !== execPath &&
    entryPackageRoot &&
    (OPENCLAW_CLI_ENTRY_BASENAMES.has(path.basename(entry)) ||
      OPENCLAW_PACKAGE_ENTRY_PATHS.has(
        path.relative(path.resolve(entryPackageRoot), path.resolve(entry)),
      ))
      ? entry
      : undefined;
  const cliArgs = currentEntry
    ? [
        ...filterOpenClawChildExecArgv(
          process.execArgv,
          currentEntry === sourceEntry ? (packageRoot ?? undefined) : undefined,
        ),
        currentEntry,
      ]
    : packageRoot
      ? buildPackageRootCliArgs(packageRoot, execPath)
      : entry && entry !== execPath
        ? [entry]
        : [];
  // TSX resolves workspace aliases from cwd unless the source invocation carries
  // its own config. Callers may preserve their workspace cwd without rediscovery.
  const env =
    packageRoot && !isBunRuntime(execPath) && cliArgs.at(-1) === sourceEntry
      ? { TSX_TSCONFIG_PATH: path.join(packageRoot, "tsconfig.json") }
      : undefined;
  return {
    ...resolveOpenClawCliInvocation({
      execPath,
      entryPath: cliArgs.at(-1),
      execArgv: cliArgs.slice(0, -1),
      args,
    }),
    cwd: invocationCwd,
    ...(env ? { env } : {}),
  };
}
