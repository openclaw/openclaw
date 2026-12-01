import process from "node:process";
import { format } from "node:util";
import { expectDefined } from "@openclaw/normalization-core/expect";
import {
  detectCurrentSqliteCapabilities,
  nodeRuntimeFailure,
  type SqliteCapabilities,
} from "../../node-sqlite.mjs";
import {
  canRunOpenClawNodeDiagnostics,
  classifyUnsupportedNodeCommand,
  emitNodeSecurityWarning,
  formatUnsupportedNodeDiagnosticWarning,
  isNodeVersionAtLeast,
  MINIMUM_BUN_VERSION,
  parseNodeReleaseVersion,
  SUPPORTED_NODE_VERSION_RANGE,
  type NodeReleaseVersion,
} from "../../node-version.mjs";
import { ExitError, type RuntimeEnv } from "../runtime.js";
import { ensureSqliteLibrarySelected } from "./bun-sqlite-library.js";
import { sqliteRuntimeVersionFailure } from "./sqlite-runtime-version.js";

export { isSupportedOpenClawNodeVersion as isSupportedNodeVersion } from "../../node-version.mjs";

type RuntimeKind = "bun" | "node" | "unknown";

const ENGINE_CLAUSE_RE = /^\s*>=\s*v?(\d+\.\d+\.\d+)(?:\s+<\s*v?(\d+(?:\.\d+\.\d+)?))?\s*$/i;

type RuntimeDetails = {
  kind: RuntimeKind;
  version: string | null;
  execPath: string | null;
  pathEnv: string;
  hasNodeSqlite: boolean;
  sqliteVersion: string | null;
  sqliteSelectionError?: string;
  sqliteProbe?: SqliteCapabilities;
};

const SEMVER_RE = /(\d+)\.(\d+)\.(\d+)/;
let diagnosticWarningPrinted = false;

/** Parses the first major/minor/patch triple from a runtime or package version label. */
export function parseSemver(version: string | null): NodeReleaseVersion | null {
  if (!version) {
    return null;
  }
  const match = version.match(SEMVER_RE);
  if (!match) {
    return null;
  }
  const [, major, minor, patch] = match;
  return {
    major: Number.parseInt(expectDefined(major, "runtime guard major"), 10),
    minor: Number.parseInt(expectDefined(minor, "runtime guard minor"), 10),
    patch: Number.parseInt(expectDefined(patch, "runtime guard patch"), 10),
  };
}

export async function detectRuntime(): Promise<RuntimeDetails> {
  const bunVersion = process.versions?.bun;
  const details: RuntimeDetails = {
    kind: bunVersion ? "bun" : process.versions?.node ? "node" : "unknown",
    version: bunVersion ?? process.versions?.node ?? null,
    execPath: process.execPath ?? null,
    pathEnv: process.env.PATH ?? "(not set)",
    hasNodeSqlite: false,
    sqliteVersion: null,
    sqliteSelectionError: undefined,
    sqliteProbe: undefined,
  };
  try {
    ensureSqliteLibrarySelected();
  } catch (error) {
    details.sqliteSelectionError = error instanceof Error ? error.message : String(error);
    return details;
  }
  try {
    const probe = await detectCurrentSqliteCapabilities();
    details.hasNodeSqlite = probe.available;
    details.sqliteVersion = probe.version;
    details.sqliteProbe = probe;
  } catch {
    return details;
  }
  return details;
}

export function runtimeFailure(details: RuntimeDetails): string | null {
  if (details.sqliteSelectionError) {
    return details.sqliteSelectionError;
  }
  if (details.kind === "node" && details.sqliteProbe) {
    return nodeRuntimeFailure(details.version, details.sqliteProbe);
  }
  if (details.kind === "bun") {
    return bunRuntimeFailure(details.version, details.hasNodeSqlite, details.sqliteVersion);
  }
  return `openclaw requires Node ${SUPPORTED_NODE_VERSION_RANGE.replace(" || ", ", or ")}.`;
}

export async function isCurrentRuntimeSupported(): Promise<boolean> {
  return !runtimeFailure(await detectRuntime());
}

export function isSupportedBunVersion(version: string | null): boolean {
  return isNodeVersionAtLeast(parseSemver(version), MINIMUM_BUN_VERSION);
}

export function bunRuntimeFailure(
  version: string | null,
  hasNodeSqlite: boolean,
  sqliteVersion: string | null,
): string | null {
  return isSupportedBunVersion(version) && hasNodeSqlite
    ? sqliteRuntimeVersionFailure(sqliteVersion)
    : "openclaw requires Bun 1.4.4 or newer with supported node:sqlite.";
}

/** Returns whether a Node version satisfies a supported engine range, or null if unsupported. */
export function nodeVersionSatisfiesEngine(
  version: string | null,
  engine: string | null,
): boolean | null {
  if (!engine) {
    return null;
  }
  const parsed = parseNodeReleaseVersion(version);
  if (!parsed) {
    return false;
  }

  const clauses = engine.split("||");
  let satisfied = false;
  for (const clause of clauses) {
    const match = clause.match(ENGINE_CLAUSE_RE);
    if (!match) {
      return null;
    }
    const clauseMinimum = parseSemver(match[1] ?? null);
    const upperRaw = match[2];
    const upper = upperRaw
      ? parseSemver(upperRaw.includes(".") ? upperRaw : `${upperRaw}.0.0`)
      : null;
    if (!clauseMinimum || (upperRaw && !upper)) {
      return null;
    }
    if (
      isNodeVersionAtLeast(parsed, clauseMinimum) &&
      (!upper || !isNodeVersionAtLeast(parsed, upper))
    ) {
      satisfied = true;
    }
  }
  return satisfied;
}

export async function assertSupportedRuntime(
  providedRuntime?: RuntimeEnv,
  providedDetails?: RuntimeDetails,
  argv?: readonly string[],
  emitDiagnosticWarning = true,
  recoveryEnv?: NodeJS.ProcessEnv,
): Promise<void> {
  const details = providedDetails ?? (await detectRuntime());
  const writeNotice = (message: string) =>
    providedRuntime ? providedRuntime.error(message) : process.stderr.write(`${message}\n`);
  const requirement = runtimeFailure(details);
  if (!requirement) {
    if (details.kind === "node" && emitDiagnosticWarning) {
      emitNodeSecurityWarning(details.version, writeNotice);
    }
    return;
  }
  // Only startup callers with a pre-dotenv snapshot may select another runtime.
  if (details.kind === "node" && argv && recoveryEnv) {
    const { recoverNodeRuntime } = await import("../../node-runtime-recovery.mjs");
    if (await recoverNodeRuntime({ env: recoveryEnv })) {
      // The replacement finished; this unsupported parent must not continue startup.
      throw new ExitError(Number(process.exitCode ?? 0));
    }
  }
  if (
    details.kind === "node" &&
    canRunOpenClawNodeDiagnostics(details.version, details.hasNodeSqlite) &&
    argv &&
    classifyUnsupportedNodeCommand(argv)
  ) {
    if (emitDiagnosticWarning && !diagnosticWarningPrinted) {
      const warning = formatUnsupportedNodeDiagnosticWarning(
        details.version,
        details.sqliteProbe ? requirement : undefined,
      );
      writeNotice(warning);
      diagnosticWarningPrinted = true;
    }
    return;
  }
  let runtime = providedRuntime;
  // Healthy starts need no diagnostic graph; a supplied runtime already owns its error sink.
  if (!runtime) {
    const { formatConsoleDiagnosticBlock } = await import("../logging/json-console-line.js");
    runtime = {
      log: (...args) => console.log(...args),
      error: (...args) => {
        const message = format(...args);
        process.stderr.write(formatConsoleDiagnosticBlock({ message: `${message}\n` }));
      },
      exit: (code) => {
        throw new ExitError(code);
      },
    };
  }

  const versionLabel = details.version ?? "unknown";
  const runtimeLabel =
    details.kind === "unknown" ? "unknown runtime" : `${details.kind} ${versionLabel}`;
  const execLabel = details.execPath ?? "unknown";
  if (details.sqliteSelectionError) {
    runtime.error(
      `${details.sqliteSelectionError}\nDetected: ${runtimeLabel} (exec: ${execLabel}).`,
    );
    runtime.exit(1);
    return;
  }
  const retryHint =
    details.kind === "bun"
      ? "Upgrade Bun or run OpenClaw with a supported Node release."
      : "Upgrade Node and re-run openclaw.";

  runtime.error(
    [
      requirement,
      `Detected: ${runtimeLabel} (exec: ${execLabel}).`,
      ...(details.kind === "bun"
        ? [`Detected SQLite: ${details.sqliteVersion ?? "unavailable"}.`]
        : []),
      `PATH searched: ${details.pathEnv}`,
      details.kind === "bun"
        ? "Install Bun: https://bun.com/docs/installation"
        : "Install Node: https://nodejs.org/en/download",
      retryHint,
    ].join("\n"),
  );
  runtime.exit(1);
}
