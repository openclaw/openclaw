import fs from "node:fs";
import path from "node:path";
import { withTempWorkspace } from "@openclaw/fs-safe/temp";
import { asNullableRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeNullableString as toOptionalTrimmedString } from "@openclaw/normalization-core/string-coerce";
import { withNodeRuntimePath } from "../../node-runtime-env.mjs";
import { readProviderJsonResponse } from "../agents/provider-http-errors.js";
import { runCommandWithTimeout } from "../process/exec.js";
import {
  parsePackageOpenClawSchemaVersions,
  type OpenClawSchemaVersions,
} from "../state/openclaw-schema-versions.js";
import { buildTimeoutAbortSignal } from "../utils/fetch-timeout.js";
import { isExecutableFile } from "./executable-path.js";
import { cancelUnreadResponseBody } from "./http-body.js";
import { tryReadJson } from "./json-files.js";
import { resolveNodeNpm, type NodeNpm } from "./node-npm.js";
import { resolveNpmCommand } from "./npm-command.js";
import { resolvePreferredOpenClawTmpDir } from "./tmp-openclaw-dir.js";
import { UPDATE_NETWORK_TIMEOUT_MS } from "./update-network-budget.js";

type NpmPackageTargetStatus = {
  version: string | null;
  nodeEngine: string | null;
  schemaVersions?: OpenClawSchemaVersions;
  unpackedSize?: number;
  error?: string;
  versionMissing?: boolean;
};

export async function readInstalledPackageTarget(root: string, options?: { maxBytes: number }) {
  const manifest = asNullableRecord(
    await tryReadJson<unknown>(path.join(root, "package.json"), options),
  );
  const version = toOptionalTrimmedString(manifest?.version);
  if (!version) {
    return undefined;
  }
  return {
    version,
    nodeEngine: toOptionalTrimmedString(asNullableRecord(manifest?.engines)?.node),
    schemaVersions: parsePackageOpenClawSchemaVersions(manifest),
  };
}

function readUnpackedSize(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export type NpmMetadataCommandRunner = (
  argv: string[],
  options: {
    timeoutMs: number;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    maxOutputBytes?: number;
    signal?: AbortSignal;
  },
) => Promise<{
  stdout: string;
  stderr: string;
  code: number | null;
  termination?: string;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
}>;

type DirectNpmCommandOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  baseEnv: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
};

const GENERATED_SHIM_INVOCATION_RE =
  /^(?:endlocal\s*&\s*goto\s+#_undefined_#\s+2>nul\s*\|\|\s*title\s+%comspec%\s*&\s+)?(?:"(?:%_prog%|%dp0%\\node\.exe|%~dp0\\node\.exe)"|node)\s+"(?:%dp0%|%~dp0)\\([^"\r\n]+\.(?:js|cjs|mjs))"\s+%\*$/iu;

const GENERATED_SHIM_PLUMBING_LINES = new Set([
  "",
  "@echo off",
  "echo off",
  "goto start",
  ":start",
  ":find_dp0",
  "set dp0=%~dp0",
  "exit /b",
  "call :find_dp0",
  "@setlocal",
  "setlocal",
  'if exist "%dp0%\\node.exe" (',
  'if exist "%~dp0\\node.exe" (',
  '@if exist "%~dp0\\node.exe" (',
  'set "_prog=%dp0%\\node.exe"',
  'set "_prog=%~dp0\\node.exe"',
  ") else (",
  'set "_prog=node"',
  "set pathext=%pathext:;.js;=;%",
  "@set pathext=%pathext:;.js;=;%",
  ")",
]);

const STOCK_NPM_LAUNCHER_LINES = new Set([
  "",
  "@echo off",
  "setlocal",
  ":: created by npm, please don't edit.",
  ":: created by npm, please don't edit manually.",
  'set "node_exe=%~dp0\\node.exe"',
  'if not exist "%node_exe%" (',
  'set "node_exe=node"',
  ")",
  'set "npm_prefix_js=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
  'set "npm_cli_js=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"',
  `for /f "delims=" %%f in ('call "%node_exe%" "%npm_prefix_js%"') do (`,
  'set "npm_prefix_npm_cli_js=%%f\\node_modules\\npm\\bin\\npm-cli.js"',
  'if exist "%npm_prefix_npm_cli_js%" (',
  'set "npm_cli_js=%npm_prefix_npm_cli_js%"',
  '"%node_exe%" "%npm_cli_js%" %*',
]);

function isStockNpmLauncher(npmCommand: string): boolean {
  let source: string;
  try {
    source = fs.readFileSync(npmCommand, "utf8");
  } catch {
    return false;
  }
  const lines = source
    .replace(/^\uFEFF/u, "")
    .split(/\r?\n/u)
    .map((line) => line.trim().toLowerCase());
  return (
    lines.some((line) => line.includes("npm-prefix.js")) &&
    lines.every((line) => STOCK_NPM_LAUNCHER_LINES.has(line))
  );
}

function resolveLauncherNode(node: string, npmCommand: string): string {
  const sibling = path.join(path.dirname(npmCommand), "node.exe");
  return fs.existsSync(sibling) ? sibling : node;
}

function resolvePlainGeneratedNpmShimCli(source: string): string | undefined {
  let cli: string | undefined;
  for (const rawLine of source.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (GENERATED_SHIM_PLUMBING_LINES.has(line.toLowerCase())) {
      continue;
    }
    const invocation = GENERATED_SHIM_INVOCATION_RE.exec(line);
    if (!invocation?.[1] || cli) {
      return undefined;
    }
    cli = invocation[1];
  }
  return cli;
}

function resolveGeneratedNpmShimCommand(node: string, npmCommand: string): string[] | undefined {
  let source: string;
  try {
    source = fs.readFileSync(npmCommand, "utf8");
  } catch {
    return undefined;
  }
  const target = resolvePlainGeneratedNpmShimCli(source);
  if (!target) {
    return undefined;
  }
  const cli = path.resolve(path.dirname(npmCommand), target);
  if (!fs.existsSync(cli)) {
    return undefined;
  }
  return [resolveLauncherNode(node, npmCommand), cli];
}

async function resolveStockNpmLauncherCommand(
  node: string,
  npmCommand: string,
  options: DirectNpmCommandOptions,
): Promise<string[] | "timeout" | undefined> {
  const cliDir = path.join(path.dirname(npmCommand), "node_modules", "npm", "bin");
  const launcherNode = resolveLauncherNode(node, npmCommand);
  const prefixScript = path.join(cliDir, "npm-prefix.js");
  if (fs.existsSync(prefixScript)) {
    const result = await runCommandWithTimeout([launcherNode, prefixScript], {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.env ? { env: options.env } : {}),
      baseEnv: options.baseEnv,
      timeoutMs: Math.max(1, options.timeoutMs),
      ...(options.signal ? { signal: options.signal } : {}),
      maxOutputBytes: 64 * 1024,
      killProcessTree: true,
    }).catch(() => undefined);
    if (result?.termination === "timeout" || result?.termination === "no-output-timeout") {
      return "timeout";
    }
    if (result?.code === 0 && !result.killed && !result.signal && result.termination !== "signal") {
      const prefix = result.stdout
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .find(Boolean);
      if (prefix) {
        const cli = path.join(prefix, "node_modules", "npm", "bin", "npm-cli.js");
        if (fs.existsSync(cli)) {
          return [launcherNode, cli];
        }
      }
    }
  }
  const cli = path.join(cliDir, "npm-cli.js");
  return fs.existsSync(cli) ? [launcherNode, cli] : undefined;
}

async function resolveDirectNpmCommand(
  node: string,
  npmCommand: string,
  options: DirectNpmCommandOptions,
): Promise<string[] | "timeout" | undefined> {
  if (process.platform !== "win32") {
    return undefined;
  }
  const basename = path.basename(npmCommand).toLowerCase();
  if (basename === "npm-cli.js") {
    return fs.existsSync(npmCommand) ? [node, npmCommand] : undefined;
  }
  if (basename !== "npm.cmd") {
    return undefined;
  }
  return isStockNpmLauncher(npmCommand)
    ? await resolveStockNpmLauncherCommand(node, npmCommand, options)
    : resolveGeneratedNpmShimCommand(node, npmCommand);
}

export function isolatedNpmStatusEnv(
  dir: string,
  env: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv {
  return {
    ...env,
    npm_config_cache: dir,
    npm_config_logs_dir: path.join(dir, "logs"),
    npm_config_update_notifier: "false",
  };
}

export async function withIsolatedNpmStatusWorkspace<T>(
  prefix: string,
  run: (dir: string) => Promise<T>,
): Promise<T> {
  return await withTempWorkspace(
    { rootDir: resolvePreferredOpenClawTmpDir(), prefix },
    async ({ dir }) => {
      fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
      return await run(dir);
    },
  );
}

export function createNpmMetadataCommandRunner(
  params: {
    npm?: NodeNpm;
    node?: string;
    env?: NodeJS.ProcessEnv;
    requireBundledNpm?: boolean;
    isolateArtifacts?: boolean;
  } = {},
): NpmMetadataCommandRunner | undefined {
  const node = params.node ?? process.execPath;
  const baseEnv = withNodeRuntimePath(params.env ?? process.env, params.npm?.node ?? node);
  let npmNode = node;
  let npmCommand: string | undefined;
  let bundled: string[] | undefined;
  if (params.npm) {
    npmNode = params.npm.node;
    npmCommand = params.npm.command;
  } else if (process.versions.bun) {
    try {
      bundled = resolveNpmCommand([]);
    } catch (err) {
      if (params.requireBundledNpm) {
        throw err;
      }
      return undefined;
    }
  } else {
    const resolved = resolveNodeNpm(node, baseEnv);
    if (!isExecutableFile(resolved.command, { env: baseEnv })) {
      return undefined;
    }
    npmNode = resolved.node;
    npmCommand = resolved.command;
  }
  let directCommand: Promise<string[] | "timeout" | undefined> | undefined;
  return async (argv, options) => {
    const startedAt = Date.now();
    const direct = bundled
      ? bundled
      : await (directCommand ??= resolveDirectNpmCommand(npmNode, npmCommand!, {
          ...(options.cwd ? { cwd: options.cwd } : {}),
          ...(options.env ? { env: options.env } : {}),
          baseEnv,
          timeoutMs: options.timeoutMs,
          ...(options.signal ? { signal: options.signal } : {}),
        }));
    if (direct === "timeout") {
      return { stdout: "", stderr: "", code: null, killed: true, termination: "timeout" };
    }
    const command = direct ?? [npmCommand!];
    const invoke = async (env: NodeJS.ProcessEnv | undefined) =>
      await runCommandWithTimeout([...command, ...argv.slice(1)], {
        ...options,
        env,
        timeoutMs: Math.max(1, options.timeoutMs - (Date.now() - startedAt)),
        baseEnv,
      });
    if (params.isolateArtifacts !== true) {
      return await invoke(options.env);
    }
    return await withIsolatedNpmStatusWorkspace(
      "openclaw-npm-metadata-",
      async (dir) => await invoke(isolatedNpmStatusEnv(dir, options.env)),
    );
  };
}

function parseNpmPackageTargetMetadata(
  raw: string,
  packageName: string,
): Omit<NpmPackageTargetStatus, "error"> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim()) as unknown;
  } catch (err) {
    throw new Error(`npm view returned invalid JSON: ${String(err)}`, { cause: err });
  }
  const entry = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return { version: null, nodeEngine: null };
  }
  const rec = entry as Record<string, unknown>;
  const engines = rec.engines && typeof rec.engines === "object" ? rec.engines : null;
  const nodeEngine =
    toOptionalTrimmedString(rec["engines.node"]) ??
    (engines ? toOptionalTrimmedString((engines as Record<string, unknown>).node) : null);
  const schemaVersions = parsePackageOpenClawSchemaVersions({
    name: packageName,
    version: rec.version,
    openclaw: Object.hasOwn(rec, "openclaw.schemaVersions")
      ? { schemaVersions: rec["openclaw.schemaVersions"] }
      : rec.openclaw,
  });
  const unpackedSize = readUnpackedSize(
    rec["dist.unpackedSize"] ?? (isRecord(rec.dist) ? rec.dist.unpackedSize : undefined),
  );
  return {
    version: toOptionalTrimmedString(rec.version),
    nodeEngine,
    ...(schemaVersions ? { schemaVersions } : {}),
    ...(unpackedSize ? { unpackedSize } : {}),
  };
}

const PUBLIC_NPM_REGISTRY_URL = "https://registry.npmjs.org/";
const PUBLIC_NPM_PACKAGE_NAME = "openclaw";

class NpmRegistryHttpError extends Error {}

export async function fetchRegistryPackageDocument<T = unknown>(params: {
  target: string;
  registryUrl?: string;
  packageName?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  label?: string;
  operation?: string;
  bodyTimeoutMs?: number;
}): Promise<T> {
  const registry = params.registryUrl ?? PUBLIC_NPM_REGISTRY_URL;
  const packageName = params.packageName ?? PUBLIC_NPM_PACKAGE_NAME;
  const url = new URL(
    `${encodeURIComponent(packageName)}/${encodeURIComponent(params.target)}`,
    registry.endsWith("/") ? registry : `${registry}/`,
  ).toString();
  const { signal, cleanup } = buildTimeoutAbortSignal({
    timeoutMs: Math.max(1, params.timeoutMs ?? UPDATE_NETWORK_TIMEOUT_MS),
    signal: params.signal,
    operation: params.operation ?? "npm-registry-update-check",
    url,
    logTimeout: false,
  });
  let res: Response | undefined;
  try {
    res = await fetch(url, { signal });
    if (!res.ok) {
      throw new NpmRegistryHttpError(`HTTP ${res.status}`);
    }
    return await readProviderJsonResponse<T>(
      res,
      params.label ?? "npm package target status",
      params.bodyTimeoutMs === undefined
        ? undefined
        : { signal, chunkTimeoutMs: params.bodyTimeoutMs },
    );
  } finally {
    await cancelUnreadResponseBody(res);
    cleanup();
  }
}

const UNPUBLISHED_NPM_VERSION =
  /^(?:npm (?:ERR!|error) (?:404|notarget) )?No (?:match found for version|matching version found for) /u;

function parseNpmViewFailure(
  stdout: string,
  stderr: string,
): Pick<NpmPackageTargetStatus, "error" | "versionMissing"> {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {}
  const jsonError = isRecord(json) && isRecord(json.error) ? json.error : undefined;
  const summary = toOptionalTrimmedString(jsonError?.summary);
  const lines = (stderr.trim() || stdout.trim())
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const reason = summary ?? lines.find((line) => UNPUBLISHED_NPM_VERSION.test(line));
  const code = summary
    ? toOptionalTrimmedString(jsonError?.code)
    : lines.find((line) => /^npm (?:ERR!|error) code E(?:404|TARGET)\b/u.test(line));
  const raw = (reason ? [code, reason].filter(Boolean) : lines.slice(-3)).join("\n");
  return {
    error: raw ? `npm view failed: ${raw}` : "npm view failed",
    ...(reason && UNPUBLISHED_NPM_VERSION.test(reason) ? { versionMissing: true } : {}),
  };
}

export async function fetchNpmPackageTargetStatus(params: {
  target: string;
  timeoutMs?: number;
  spec?: string;
  command?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  runCommand?: NpmMetadataCommandRunner;
  registryUrl?: string;
  packageName?: string;
  signal?: AbortSignal;
}): Promise<NpmPackageTargetStatus> {
  const timeoutMs = params.timeoutMs ?? UPDATE_NETWORK_TIMEOUT_MS;
  try {
    if (!params.command && !params.runCommand) {
      const json = await fetchRegistryPackageDocument<{
        version?: unknown;
        engines?: { node?: unknown };
        openclaw?: { schemaVersions?: unknown };
        dist?: { unpackedSize?: unknown };
      }>(params);
      const schemaVersions = parsePackageOpenClawSchemaVersions({
        ...json,
        name: params.packageName ?? PUBLIC_NPM_PACKAGE_NAME,
      });
      const unpackedSize = readUnpackedSize(json.dist?.unpackedSize);
      return {
        version: toOptionalTrimmedString(json.version),
        nodeEngine: toOptionalTrimmedString(json.engines?.node),
        ...(schemaVersions ? { schemaVersions } : {}),
        ...(unpackedSize ? { unpackedSize } : {}),
      };
    }
    const runCommand = params.runCommand ?? runCommandWithTimeout;
    const spec = params.spec?.trim() || `openclaw@${params.target.trim() || "latest"}`;
    const res = await runCommand(
      [
        params.command ?? "npm",
        "view",
        spec,
        "version",
        "engines.node",
        "openclaw.schemaVersions",
        "dist.unpackedSize",
        "--json",
        "--global",
      ],
      {
        timeoutMs: Math.max(1, timeoutMs),
        cwd: params.cwd,
        env: params.env,
        maxOutputBytes: 1024 * 1024,
        signal: params.signal,
      },
    );
    if (res.code !== 0) {
      if (res.termination === "timeout" || res.termination === "no-output-timeout") {
        return { version: null, nodeEngine: null, error: "TimeoutError: request timed out" };
      }
      return {
        version: null,
        nodeEngine: null,
        ...parseNpmViewFailure(res.stdout, res.stderr),
      };
    }
    return parseNpmPackageTargetMetadata(
      res.stdout,
      spec === "openclaw" || /^openclaw@[^:/]+$/.test(spec) ? "openclaw" : "",
    );
  } catch (err) {
    return {
      version: null,
      nodeEngine: null,
      error: err instanceof NpmRegistryHttpError ? err.message : String(err),
    };
  }
}
