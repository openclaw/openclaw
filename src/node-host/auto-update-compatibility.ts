import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeNullableString } from "@openclaw/normalization-core/string-coerce";
import { resolveOpenClawCliInvocation } from "../../cli-invocation.mjs";
import { listAgentIds } from "../agents/agent-roster.js";
import { preparePhysicalSessionStorePath } from "../config/sessions/session-store-path.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { tryReadJson } from "../infra/json-files.js";
import { statIfExists } from "../infra/path-existence.js";
import { resolveExternalPackageRuntimeEntrypointUrl } from "../infra/runtime-process-url.js";
import { resolveRuntimeArgs } from "../infra/runtime-worker-url.js";
import {
  resolveSqliteInspectionBudget,
  runSqliteReadOnlyWorker,
} from "../infra/sqlite-readonly-worker.js";
import { inspectSqliteSchemaHeaderInProcess } from "../infra/sqlite-schema-header-inspection.js";
import { prepareSqliteReadOnlyLocation } from "../infra/sqlite-snapshot-source.js";
import { prepareGitCandidateNodeRuntime } from "../infra/update-runner-git-node-preflight.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { preflightOpenClawDatabaseSchemas } from "../state/openclaw-database-preflight.js";
import {
  parsePackageOpenClawSchemaVersions,
  type OpenClawSchemaVersions,
} from "../state/openclaw-schema-versions.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";

const MANUAL_UPDATE_GUIDANCE =
  "Update OpenClaw manually with openclaw update, then restart the node.";

export function assertNodeRuntimeSchemaVersions(
  schemaVersions: OpenClawSchemaVersions | undefined,
): asserts schemaVersions is OpenClawSchemaVersions {
  // Agent databases on this machine belong to its own OpenClaw install, not to the node.
  if (schemaVersions?.state !== OPENCLAW_STATE_SCHEMA_VERSION) {
    throw new Error(
      `Node auto-update deferred: the release changes the state database schema. ${MANUAL_UPDATE_GUIDANCE}`,
    );
  }
}

export async function readNodeRuntimeUpdateManifest(packageRoot: string): Promise<{
  version: string;
  schemaVersions: OpenClawSchemaVersions;
}> {
  const manifest = asNullableRecord(
    await tryReadJson<unknown>(path.join(packageRoot, "package.json"), { maxBytes: 1024 * 1024 }),
  );
  const version = normalizeNullableString(manifest?.version);
  if (manifest?.name !== "openclaw" || !version) {
    throw new Error("Node auto-update candidate has no valid OpenClaw package manifest.");
  }
  const schemaVersions = parsePackageOpenClawSchemaVersions(manifest);
  assertNodeRuntimeSchemaVersions(schemaVersions);
  for (const relativePath of [
    "openclaw.mjs",
    "node-host-launcher.mjs",
    "dist/node-host-launcher-bootstrap.js",
  ]) {
    if (!(await fs.stat(path.join(packageRoot, relativePath))).isFile()) {
      throw new Error(`Node auto-update candidate is missing ${relativePath}.`);
    }
  }
  const entrypoints = await Promise.all(
    ["dist/entry.js", "dist/entry.mjs"].map(async (relativePath) => {
      return (await statIfExists(path.join(packageRoot, relativePath)))?.isFile() ?? false;
    }),
  );
  if (!entrypoints.some(Boolean)) {
    throw new Error("Node auto-update candidate is missing its built CLI entrypoint.");
  }
  return { version, schemaVersions };
}

async function assertLocalAgentSessionsReadable(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  supportedVersion: number,
): Promise<void> {
  for (const agentId of listAgentIds(config)) {
    const databasePath = await preparePhysicalSessionStorePath({ agentId, env }, config);
    if (!(await statIfExists(databasePath))) {
      continue;
    }
    const { userVersion } = await inspectSqliteSchemaHeaderInProcess(databasePath);
    // Version 0 is a new, empty database, which every release can open.
    if (userVersion > 0 && userVersion < supportedVersion) {
      throw new Error(
        `Node auto-update deferred: this node shares sessions from ${databasePath}, which the release cannot read until OpenClaw on this machine is updated. Run openclaw update.`,
      );
    }
  }
}

export async function assertNodeRuntimeUpdateCompatible(params: {
  packageRoot: string;
  stateDir: string;
  signal?: AbortSignal;
  agentSessionConfig?: OpenClawConfig;
}): Promise<void> {
  params.signal?.throwIfAborted();
  const { schemaVersions } = await readNodeRuntimeUpdateManifest(params.packageRoot);
  const nodeRuntimeFailure = process.versions.bun
    ? null
    : (await prepareGitCandidateNodeRuntime(params.packageRoot, undefined, "current-runtime")).step;
  if (nodeRuntimeFailure) {
    throw new Error(
      nodeRuntimeFailure.stderrTail ?? "Node runtime is incompatible with the update.",
    );
  }
  const env = { ...process.env, OPENCLAW_STATE_DIR: params.stateDir };
  if (params.agentSessionConfig) {
    await assertLocalAgentSessionsReadable(params.agentSessionConfig, env, schemaVersions.agent);
  }
  const current = await preflightOpenClawDatabaseSchemas({
    env,
    signal: params.signal,
    supportedVersions: schemaVersions,
    scope: "state",
    verifyCurrentSchemaShape: true,
  });
  if (
    current.incompatible.length ||
    current.indeterminate.length ||
    current.pendingMigrations?.length
  ) {
    const reason = current.indeterminate.length
      ? `could not check existing databases. ${current.indeterminate.map((database) => database.reason).join(" ")}`
      : "existing databases require migration or repair.";
    throw new Error(`Node auto-update deferred: ${reason} ${MANUAL_UPDATE_GUIDANCE}`);
  }
  const statePath = resolveOpenClawStateSqlitePath(env);
  if (!(await statIfExists(statePath))) {
    return;
  }

  const copy = await prepareSqliteReadOnlyLocation(await fs.realpath(statePath), {
    preserveSourceArtifacts: true,
    signal: params.signal,
  });
  let failure: { error: unknown } | undefined;
  try {
    const consolidated = await runSqliteReadOnlyWorker(copy.location, {
      mode: "consolidated",
      stagingRoot: path.dirname(copy.location),
      signal: params.signal,
    });
    const { timeoutMs } = resolveSqliteInspectionBudget(
      "node update compatibility",
      statePath,
      (await fs.stat(consolidated)).size,
    );
    const invocation = resolveOpenClawCliInvocation({
      execArgv: resolveRuntimeArgs(),
      entryPath: fileURLToPath(
        resolveExternalPackageRuntimeEntrypointUrl("cliLauncher", params.packageRoot),
      ),
      args: ["database", "preflight", consolidated, "--json"],
    });
    const result = await runCommandWithTimeout([invocation.command, ...invocation.args], {
      timeoutMs,
      signal: params.signal,
      killProcessTree: true,
      env,
    });
    let report: Record<string, unknown> | null = null;
    try {
      report = asNullableRecord(JSON.parse(result.stdout));
    } catch {}
    if (
      result.code !== 0 ||
      report?.schema !== "openclaw.state-schema-preflight.v1" ||
      report.status !== "exact"
    ) {
      const detail = normalizeNullableString(report?.reason) ?? result.stderr.trim();
      throw new Error(
        `Node auto-update candidate rejected the copied database${detail ? `: ${detail}` : "."} ${MANUAL_UPDATE_GUIDANCE}`,
      );
    }
  } catch (error) {
    failure = { error };
  }
  try {
    if (!(await copy.cleanupAsync())) {
      throw new Error(
        `Node auto-update database snapshot cleanup failed: ${copy.cleanupRoot ?? copy.location}`,
      );
    }
  } catch (error) {
    throw failure
      ? new AggregateError(
          [failure.error, error],
          "Node auto-update compatibility and cleanup failed",
        )
      : error;
  }
  if (failure) {
    throw failure.error;
  }
  params.signal?.throwIfAborted();
}
