import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolveStateDir } from "../../config/paths.js";
import { isSqliteCorruptionError } from "../../infra/sqlite-error-diagnostics.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";

const CORRUPTION_MESSAGE_PATTERN =
  /database disk image is malformed|database (?:disk )?image is malformed|file is not a database|database is corrupt/i;

type StateDatabaseCandidate = {
  path: string;
  role: string;
};

type StateDatabaseProbe = {
  candidate: StateDatabaseCandidate;
  verdict: "ok" | "corrupt" | "unreadable" | "missing";
  detail?: string;
};

function errorChain(error: unknown, maxDepth = 4): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  while (current !== undefined && chain.length < maxDepth) {
    chain.push(current);
    current =
      typeof current === "object" && current !== null && "cause" in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return chain;
}

/**
 * SQLite corruption can cross the state worker boundary as a hydrated error whose
 * message is the only surviving context, so classify both the result code and the
 * canonical SQLite wording.
 */
export function isUpdateStateCorruptionError(error: unknown): boolean {
  return errorChain(error).some((entry) => {
    if (isSqliteCorruptionError(entry)) {
      return true;
    }
    const message = entry instanceof Error ? entry.message : String(entry ?? "");
    return CORRUPTION_MESSAGE_PATTERN.test(message);
  });
}

function collectStateDatabaseCandidates(env: NodeJS.ProcessEnv): StateDatabaseCandidate[] {
  // The failure surfaces through the shared state worker, so the update boundary
  // probes the one database it can identify without loading the full config.
  return [{ path: resolveOpenClawStateSqlitePath(env), role: "shared OpenClaw state" }];
}

function probeDatabase(candidate: StateDatabaseCandidate): StateDatabaseProbe {
  if (!fs.existsSync(candidate.path)) {
    return { candidate, verdict: "missing" };
  }
  try {
    const database = new DatabaseSync(candidate.path, { readOnly: true });
    try {
      const row = database.prepare("PRAGMA quick_check(1)").get();
      const result = row ? Object.values(row)[0] : undefined;
      const text = typeof result === "string" ? result.trim() : String(result ?? "");
      return text === "ok"
        ? { candidate, verdict: "ok" }
        : { candidate, verdict: "corrupt", detail: text || "integrity check failed" };
    } finally {
      database.close();
    }
  } catch (error) {
    return {
      candidate,
      verdict: "unreadable",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Renders actionable diagnostics for an update failure caused by damaged local
 * state. Returns undefined when the failure is not a state-corruption error so
 * the caller keeps the existing single-line rendering.
 */
export function formatUpdateCommandStateCorruptionDiagnosis(
  error: unknown,
  env: NodeJS.ProcessEnv = process.env,
): string[] | undefined {
  if (!isUpdateStateCorruptionError(error)) {
    return undefined;
  }
  const candidates = collectStateDatabaseCandidates(env);
  const probes = candidates.map(probeDatabase);
  const stateDir = resolveStateDir(env);
  const lines: string[] = [
    "The update could not read a local OpenClaw state database and stopped before installing anything.",
  ];
  const damaged = probes.filter((probe) => probe.verdict === "corrupt" || probe.verdict === "unreadable");
  if (damaged.length > 0) {
    for (const probe of damaged) {
      const reason =
        probe.verdict === "corrupt"
          ? `failed SQLite integrity check (${probe.detail})`
          : `could not be opened (${probe.detail})`;
      lines.push(`Affected database: ${probe.candidate.path} (${probe.candidate.role}) — ${reason}.`);
    }
  } else {
    const shared = candidates[0];
    lines.push(
      shared
        ? `Suspected database: ${shared.path} (shared OpenClaw state).`
        : "Suspected database: the shared OpenClaw state database.",
    );
  }
  lines.push(
    "Recovery: stop the Gateway, then run `openclaw doctor` to inspect and repair the database.",
    `If doctor cannot repair it, restore the affected database from the newest backup under ${stateDir}/backups (see \`openclaw triage --run\` for automated diagnostics).`,
    "Retry `openclaw update` afterwards. The previous installation remains in place.",
  );
  return lines;
}
