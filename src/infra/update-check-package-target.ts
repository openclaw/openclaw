import path from "node:path";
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
import { withInstallWorkspace } from "./install-source-utils.js";
import { tryReadJson } from "./json-files.js";
import { type NodeNpm, resolveNodeNpm } from "./node-npm.js";
import { resolveNpmCommand } from "./npm-command.js";
import { isExactRegistryVersion, parseRegistryNpmSpec } from "./npm-registry-spec.js";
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
}>;

export function createNpmMetadataCommandRunner(
  selected?: NodeNpm,
): NpmMetadataCommandRunner | undefined {
  const npm =
    selected ?? (process.versions.bun ? undefined : resolveNodeNpm(process.execPath, process.env));
  if (!selected && npm && !isExecutableFile(npm.command)) {
    return undefined;
  }
  const baseEnv = withNodeRuntimePath(process.env, npm?.node ?? process.execPath);
  return withFreshNpmMetadata(async (argv, options) => {
    const command = [...(npm ? [npm.command] : resolveNpmCommand([])), ...argv.slice(1)];
    const result = await runCommandWithTimeout(command, {
      ...options,
      env: { ...options.env, npm_config_update_notifier: "false" },
      baseEnv,
    });
    if (result.termination === "timeout") {
      throw new DOMException("request timed out", "TimeoutError");
    }
    return result;
  });
}

function withFreshNpmMetadata(runCommand: NpmMetadataCommandRunner): NpmMetadataCommandRunner {
  return (argv, options) => {
    if (
      argv[1] === "view" &&
      parseRegistryNpmSpec(argv[2] ?? "")?.selectorKind === "exact-version"
    ) {
      return runCommand(argv, options);
    }
    return withInstallWorkspace("openclaw-update-check-", async (cache) => {
      const env: NodeJS.ProcessEnv = {
        ...options.env,
        npm_config_cache: cache,
        NPM_CONFIG_CACHE: cache,
      };
      const startedAt = performance.now();
      if (
        argv[1] === "view" &&
        !options.env?.npm_config_logs_dir &&
        !options.env?.NPM_CONFIG_LOGS_DIR
      ) {
        const config = await runCommand(
          [argv[0] ?? "npm", "config", "get", "cache", "logs-dir", "--global"],
          { ...options, timeoutMs: Math.min(5000, Math.ceil(options.timeoutMs / 2)) },
        ).catch(() => undefined);
        const settings = config?.code === 0 ? config.stdout : "";
        const original = /^cache=(.+)$/mu.exec(settings)?.[1];
        if (original && path.isAbsolute(original) && /^logs-dir=null$/mu.test(settings)) {
          env.npm_config_logs_dir = path.join(original, "_logs");
          env.NPM_CONFIG_LOGS_DIR = env.npm_config_logs_dir;
        }
      }
      return runCommand(argv, {
        ...options,
        timeoutMs: Math.max(1, options.timeoutMs - (performance.now() - startedAt)),
        env,
      });
    });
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
  const target =
    params.target.startsWith("v") && isExactRegistryVersion(params.target)
      ? params.target.slice(1)
      : params.target;
  const url = new URL(
    `${encodeURIComponent(packageName)}/${encodeURIComponent(target)}`,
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
  const raw = (reason ? [code, reason].filter(Boolean) : lines.slice(-3))
    .join("\n")
    .replace(/(:\/\/)[^/@\s]+@/gu, "$1");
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
    const runCommand = params.runCommand ?? withFreshNpmMetadata(runCommandWithTimeout);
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
