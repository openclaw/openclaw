import fs from "node:fs/promises";
import path from "node:path";
import { Minimatch } from "minimatch";
import { isUnresolvedShellReference } from "../config/state-dir-dotenv.js";
import { hasErrnoCode } from "../infra/errno.js";
import { lstatIfExists } from "../infra/path-existence.js";
import { normalizeWindowsPathSeparators } from "./output.js";
import { resolveDaemonHomeDir } from "./paths.js";
import type {
  GatewayServiceCommandSnapshot,
  GatewayServiceEnv,
  GatewayServiceEnvironmentValueSource,
  GatewayServiceMallocArenaMaxUnset,
} from "./service-types.js";

export type SystemdEnvironmentFileSpec = [pathname: string, optional: boolean];
export type SystemdEnvironmentFilesParams = {
  environmentFileSpecs: SystemdEnvironmentFileSpec[];
  checkDeadline?: () => void;
  failOnUnavailable?: boolean;
  onUnavailable?: () => void;
};

export function expandSystemdSpecifier(input: string, env: GatewayServiceEnv): string {
  return input.replace(/%%|%h/gu, (specifier) =>
    specifier === "%%" ? "%" : normalizeWindowsPathSeparators(resolveDaemonHomeDir(env)),
  );
}

export function parseSystemdEnvironmentFileSpec(
  value: string,
  env: GatewayServiceEnv,
): SystemdEnvironmentFileSpec | undefined {
  const optional = value.startsWith("-");
  const pathname = expandSystemdSpecifier(optional ? value.slice(1) : value, env);
  return path.posix.isAbsolute(pathname) ? [pathname, optional] : undefined;
}

async function expandSystemdEnvironmentFilePattern(
  pattern: string,
  checkDeadline?: () => void,
): Promise<string[]> {
  const [parts] = new Minimatch(pattern, {
    nobrace: true,
    noext: true,
    noglobstar: true,
    platform: "linux",
    optimizationLevel: 0,
  }).set;
  if (!parts) {
    return [];
  }
  if (parts.every((part) => typeof part === "string")) {
    return [parts.join("/")];
  }
  let pathnames = ["/"];
  for (const part of parts.slice(1)) {
    const matches: string[] = [];
    for (const parent of pathnames) {
      const prefix = parent.endsWith("/") ? parent : `${parent}/`;
      if (typeof part === "string") {
        matches.push(`${prefix}${part}`);
        continue;
      }
      checkDeadline?.();
      try {
        for (const entry of await fs.readdir(parent)) {
          if (part instanceof RegExp && part.test(entry)) {
            matches.push(`${prefix}${entry}`);
          }
        }
      } catch (error) {
        if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENOTDIR")) {
          throw error;
        }
      }
    }
    pathnames = matches;
  }
  const existing: string[] = [];
  for (const pathname of pathnames) {
    checkDeadline?.();
    if (await lstatIfExists(pathname)) {
      existing.push(pathname);
    }
  }
  return existing;
}

function serializeSystemdEnvironmentFileValue(value: string): string {
  if (!/[\s\\'"`$]/u.test(value)) {
    return value;
  }
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("`", "\\`")
    .replaceAll("$", "\\$");
  return `"${escaped}"`;
}

export function serializeSystemdEnvironmentFile(environment: Record<string, string>): string {
  return Object.entries(environment)
    .map(([key, value]) => `${key}=${serializeSystemdEnvironmentFileValue(value)}`)
    .join("\n");
}

export async function readSystemdEnvironmentFile(pathname: string) {
  const environment: Record<string, string> = {};
  const literalShellReferenceKeys = new Set<string>();
  const content = await fs.readFile(pathname, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmedStart = rawLine.trimStart();
    if (!trimmedStart || trimmedStart.startsWith("#") || trimmedStart.startsWith(";")) {
      continue;
    }
    const eq = trimmedStart.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const key = trimmedStart.slice(0, eq).trim();
    type ParseState =
      | "pre"
      | "unquoted"
      | "unquoted-escape"
      | "single-quoted"
      | "double-quoted"
      | "double-quoted-escape";

    let state: ParseState = "pre";
    let decoded = "";
    let literalDollar = false;
    let trailingWhitespaceStart: number | undefined;
    for (const char of trimmedStart.slice(eq + 1)) {
      const whitespace = char === " " || char === "\t" || char === "\r";
      if (state === "pre") {
        if (whitespace) {
          continue;
        }
        if (char === "'" || char === '"') {
          state = char === "'" ? "single-quoted" : "double-quoted";
          continue;
        }
        if (char === "\\") {
          state = "unquoted-escape";
          continue;
        }
        state = "unquoted";
        decoded += char;
        continue;
      }
      if (state === "unquoted") {
        if (char === "\\") {
          state = "unquoted-escape";
          trailingWhitespaceStart = undefined;
          continue;
        }
        if (whitespace) {
          trailingWhitespaceStart ??= decoded.length;
        } else {
          trailingWhitespaceStart = undefined;
        }
        decoded += char;
        continue;
      }
      if (state === "single-quoted" || state === "double-quoted") {
        const quote = state === "single-quoted" ? "'" : '"';
        if (char === quote) {
          state = "pre";
        } else if (state === "double-quoted" && char === "\\") {
          state = "double-quoted-escape";
        } else {
          literalDollar ||= char === "$";
          decoded += char;
        }
        continue;
      }
      const doubleQuoted: boolean = state === "double-quoted-escape";
      state = doubleQuoted ? "double-quoted" : "unquoted";
      if (doubleQuoted && !['"', "\\", "`", "$"].includes(char)) {
        decoded += "\\";
      }
      literalDollar ||= char === "$";
      decoded += char;
    }
    if (state === "unquoted" && trailingWhitespaceStart !== undefined) {
      decoded = decoded.slice(0, trailingWhitespaceStart);
    }
    environment[key] = decoded;
    if (literalDollar && isUnresolvedShellReference(decoded)) {
      literalShellReferenceKeys.add(key);
    } else {
      literalShellReferenceKeys.delete(key);
    }
  }
  return { environment, literalShellReferenceKeys };
}

export async function resolveSystemdEnvironmentFiles(
  params: SystemdEnvironmentFilesParams,
): Promise<Record<string, string>> {
  const resolved: Record<string, string> = {};
  const failIfUnavailable = (error: unknown, optional: boolean) => {
    if (!optional || !hasErrnoCode(error, "ENOENT")) {
      params.onUnavailable?.();
    }
    if (params.failOnUnavailable && !optional) {
      throw error;
    }
  };
  for (const [pattern, optional] of params.environmentFileSpecs) {
    params.checkDeadline?.();
    let pathnames: string[];
    try {
      pathnames = await expandSystemdEnvironmentFilePattern(pattern, params.checkDeadline);
    } catch (error) {
      failIfUnavailable(error, optional);
      continue;
    }
    pathnames.sort();
    if (!optional && pathnames.length === 0) {
      failIfUnavailable(new Error("Missing systemd environment file"), optional);
    }
    for (const filePath of pathnames) {
      params.checkDeadline?.();
      try {
        Object.assign(resolved, (await readSystemdEnvironmentFile(filePath)).environment);
      } catch (error) {
        failIfUnavailable(error, optional);
        continue;
      }
    }
  }
  return resolved;
}

const MALLOC_ARENA_MAX_KEY = "MALLOC_ARENA_MAX";
const MALLOC_ARENA_MAX_PREFIX = `${MALLOC_ARENA_MAX_KEY}=`;

function extractMallocArenaMaxUnset(
  unsetEnvironment: readonly string[],
): GatewayServiceMallocArenaMaxUnset | undefined {
  const values = new Set<string>();
  for (const assignment of unsetEnvironment) {
    if (assignment === MALLOC_ARENA_MAX_KEY) {
      return "any";
    }
    if (assignment.startsWith(MALLOC_ARENA_MAX_PREFIX)) {
      values.add(assignment.slice(MALLOC_ARENA_MAX_PREFIX.length));
    }
  }
  return values.size > 0 ? [...values] : undefined;
}

export function isMallocArenaMaxUnset(
  unset: GatewayServiceMallocArenaMaxUnset | undefined,
  value: string,
): boolean {
  return unset === "any" || (unset?.includes(value) ?? false);
}

type SystemdCommandSnapshotParams = SystemdEnvironmentFilesParams & {
  programArguments: string[];
  workingDirectory: string;
  inlineEnvironment: Record<string, string>;
  unsetEnvironment: string[];
};

export async function buildSystemdCommandSnapshot(
  params: SystemdCommandSnapshotParams,
): Promise<GatewayServiceCommandSnapshot> {
  let stateIdentityUnverified = false;
  const fileEnvironment = await resolveSystemdEnvironmentFiles({
    ...params,
    onUnavailable: () => {
      stateIdentityUnverified = true;
      params.onUnavailable?.();
    },
  });
  const environment = { ...params.inlineEnvironment, ...fileEnvironment };
  const environmentValueSources: Record<string, GatewayServiceEnvironmentValueSource> =
    Object.fromEntries(Object.keys(params.inlineEnvironment).map((key) => [key, "inline"]));
  for (const key of Object.keys(fileEnvironment)) {
    environmentValueSources[key] = Object.hasOwn(params.inlineEnvironment, key)
      ? "inline-and-file"
      : "file";
  }
  for (const assignment of params.unsetEnvironment) {
    const separator = assignment.indexOf("=");
    const key = separator < 0 ? assignment : assignment.slice(0, separator);
    if (separator < 0 || environment[key] === assignment.slice(separator + 1)) {
      delete environment[key];
      delete environmentValueSources[key];
    }
  }
  const mallocArenaMaxUnset = extractMallocArenaMaxUnset(params.unsetEnvironment);
  return {
    programArguments: params.programArguments,
    ...(params.workingDirectory ? { workingDirectory: params.workingDirectory } : {}),
    ...(Object.keys(environment).length > 0 ? { environment, environmentValueSources } : {}),
    ...(mallocArenaMaxUnset ? { mallocArenaMaxUnset } : {}),
    ...(stateIdentityUnverified ? { stateIdentityUnverified: true } : {}),
  };
}
