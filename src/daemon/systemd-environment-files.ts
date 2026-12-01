import fs from "node:fs/promises";
import path from "node:path";
import { Minimatch } from "minimatch";
import { isUnresolvedShellReference } from "../config/state-dir-dotenv.js";
import { hasErrnoCode } from "../infra/errno.js";
import { lstatIfExists } from "../infra/path-existence.js";
import { normalizeWindowsPathSeparators } from "./output.js";
import { resolveDaemonHomeDir } from "./paths.js";
import { assertServiceInspectionFallbackAllowed } from "./service-inspection-error.js";
import type {
  GatewayServiceCommandSnapshot,
  GatewayServiceEnv,
  GatewayServiceEnvironmentValueSource,
} from "./service-types.js";

export type SystemdEnvironmentFileSpec = [pathname: string, optional: boolean];
export type SystemdEnvironmentFilesParams = {
  environmentFileSpecs: SystemdEnvironmentFileSpec[];
  managerVersion?: number | (() => Promise<number>);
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
  // Native systemd ignores relative declarations rather than resolving them beside the unit.
  return path.posix.isAbsolute(pathname) ? [pathname, optional] : undefined;
}

async function expandSystemdEnvironmentFilePattern(pattern: string): Promise<string[]> {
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
  // Node's fs.glob treats backslashes as separators. Match the parsed POSIX
  // components instead, preserving escaped literals and symlink-sensitive parent segments.
  let pathnames = ["/"];
  for (const part of parts.slice(1)) {
    const matches: string[] = [];
    for (const parent of pathnames) {
      const prefix = parent.endsWith("/") ? parent : `${parent}/`;
      if (typeof part === "string") {
        matches.push(`${prefix}${part}`);
        continue;
      }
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
    if (await lstatIfExists(pathname)) {
      existing.push(pathname);
    }
  }
  return existing;
}

function serializeSystemdEnvironmentFileValue(value: string): string {
  // Quote only systemd's supported escapes so credential bytes survive EnvironmentFile parsing.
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

class UnknownSystemdCommentSyntax extends Error {
  constructor() {
    super(
      "Cannot interpret a continued EnvironmentFile comment without the selected systemd manager's version.",
    );
  }
}

export function createSystemdManagerVersionReader(read: () => Promise<unknown>) {
  let version: Promise<number> | undefined;
  return () =>
    (version ??= read()
      .catch((error: unknown) => {
        assertServiceInspectionFallbackAllowed(error);
        return undefined;
      })
      .then((release) => {
        const major = typeof release === "string" ? Number.parseInt(release, 10) : Number.NaN;
        if (!Number.isFinite(major)) {
          throw new UnknownSystemdCommentSyntax();
        }
        return major;
      }));
}

export async function readSystemdEnvironmentFile(
  pathname: string,
  managerVersion?: SystemdEnvironmentFilesParams["managerVersion"],
) {
  const environment: Record<string, string> = {};
  const literalShellReferenceKeys = new Set<string>();
  const content = await fs.readFile(pathname, "utf8");
  // A header starts a physical line; only the value parser knows which newline ends it.
  const header = /(?:^|[\r\n])[ \t]*(?:([#;])|([^#;= \t\r\n][^=\r\n]*)=)/gu;
  for (let match = header.exec(content); match; match = header.exec(content)) {
    if (match[1]) {
      // Before systemd v254, COMMENT_ESCAPE consumed even a newline. Consume escaped
      // characters in pairs so a literal backslash or the LF of CRLF still ends the line.
      let pos = header.lastIndex;
      while (pos < content.length && content[pos] !== "\n" && content[pos] !== "\r") {
        if (content[pos++] !== "\\") {
          continue;
        }
        const escaped = content[pos];
        if (escaped === "\n" || escaped === "\r") {
          if (
            pos + 1 === content.length ||
            content[pos + 1] === "\n" ||
            content[pos + 1] === "\r"
          ) {
            break;
          }
          if (managerVersion === undefined) {
            throw new UnknownSystemdCommentSyntax();
          }
          if (typeof managerVersion !== "number") {
            managerVersion = await managerVersion();
          }
          if (managerVersion >= 254) {
            break;
          }
        }
        pos++;
      }
      header.lastIndex = pos;
      continue;
    }
    const key = match[2]!.trimEnd();
    type ParseState =
      | "pre"
      | "unquoted"
      | "unquoted-escape"
      | "single-quoted"
      | "double-quoted"
      | "double-quoted-escape";

    // Match systemd parse_env_file_internal: closing quotes return to pre ("foo"bar -> foobar).
    let state: ParseState = "pre";
    let decoded = "";
    let literalDollar = false;
    let trailingWhitespaceStart: number | undefined;
    let pos = header.lastIndex;
    for (; pos < content.length; pos++) {
      const char = content[pos]!;
      const newline = char === "\r" || char === "\n";
      if (newline && (state === "pre" || state === "unquoted")) {
        break;
      }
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
      if (doubleQuoted ? char === "\n" : newline) {
        continue;
      }
      if (doubleQuoted && !['"', "\\", "`", "$"].includes(char)) {
        decoded += "\\";
      }
      literalDollar ||= char === "$";
      decoded += char;
    }
    header.lastIndex = pos;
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
    assertServiceInspectionFallbackAllowed(error);
    if (!optional || !hasErrnoCode(error, "ENOENT")) {
      params.onUnavailable?.();
    }
    if (params.failOnUnavailable && (!optional || error instanceof UnknownSystemdCommentSyntax)) {
      throw error;
    }
  };
  for (const [pattern, optional] of params.environmentFileSpecs) {
    let pathnames: string[];
    try {
      pathnames = await expandSystemdEnvironmentFilePattern(pattern);
    } catch (error) {
      failIfUnavailable(error, optional);
      continue;
    }
    pathnames.sort();
    if (!optional && pathnames.length === 0) {
      failIfUnavailable(new Error("Missing systemd environment file"), optional);
    }
    for (const filePath of pathnames) {
      try {
        Object.assign(
          resolved,
          (await readSystemdEnvironmentFile(filePath, params.managerVersion)).environment,
        );
      } catch (error) {
        failIfUnavailable(error, optional);
        // Diagnostics skip unavailable files, including non-optional ones.
        continue;
      }
    }
  }
  return resolved;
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
  applySystemdUnsetEnvironment(environment, params.unsetEnvironment, environmentValueSources);
  return {
    programArguments: params.programArguments,
    ...(params.workingDirectory ? { workingDirectory: params.workingDirectory } : {}),
    ...(Object.keys(environment).length > 0 ? { environment, environmentValueSources } : {}),
    ...(stateIdentityUnverified ? { stateIdentityUnverified: true } : {}),
  };
}

export function applySystemdUnsetEnvironment(
  environment: Record<string, string>,
  assignments: string[],
  sources?: Record<string, GatewayServiceEnvironmentValueSource>,
) {
  for (const assignment of assignments) {
    const separator = assignment.indexOf("=");
    const key = separator < 0 ? assignment : assignment.slice(0, separator);
    if (separator < 0 || environment[key] === assignment.slice(separator + 1)) {
      delete environment[key];
      if (sources) {
        delete sources[key];
      }
    }
  }
}
