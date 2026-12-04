import { spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveOpenClawCliInvocation } from "../../cli-invocation.mjs";
import { prepareDoctorDatabasePreflight } from "../commands/doctor-database-preflight.js";
import { resolveConfigPath, resolveStateDir } from "../config/paths.js";
import {
  readCorrespondingLaunchAgentCommand,
  readLoadedLaunchAgentState,
} from "../daemon/launchd-runtime.js";
import { isBunRuntime, isNodeRuntime } from "../daemon/runtime-binary.js";
import { mergeGatewayServiceEnv } from "../daemon/service-env-merge.js";
import {
  resolveServiceEntrypointIndex,
  summarizeGatewayServiceLayout,
} from "../daemon/service-layout.js";
import { resolveIdentityPathViaExistingAncestor } from "../infra/path-existence.js";
import { resolveSqliteInspectionBudget } from "../infra/sqlite-readonly-worker.js";
import { runCommandBuffered } from "../process/exec.js";
import { OpenClawDatabaseSchemaPreflightError } from "../state/openclaw-database-preflight.messages.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { normalizeProfileName } from "./profile-utils.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "./profile.js";
import { promptYesNo } from "./prompt.js";

const HANDOFF_ENV = "OPENCLAW_DOCTOR_GATEWAY_CLI_HANDOFF";
const DB_CHECK = "core/doctor/database-engine";
const REPAIR_FLAGS = new Set([
  "--fix",
  "--repair",
  "--yes",
  "--non-interactive",
  "--no-workspace-suggestions",
  "--full-integrity-check",
]);

/** Select a different CLI before Doctor can pause the service or assume state custody. */
export async function tryRunDoctorWithGatewayCli(argv: string[]): Promise<boolean> {
  const [command, ...flags] = argv.slice(2);
  const env = process.env;
  const yes = flags.includes("--yes");
  if (
    process.platform !== "darwin" ||
    command !== "doctor" ||
    !flags.some((flag) => flag === "--fix" || flag === "--repair") ||
    !flags.every((flag) => REPAIR_FLAGS.has(flag)) ||
    env[HANDOFF_ENV] ||
    env.OPENCLAW_UPDATE_IN_PROGRESS ||
    env.OPENCLAW_UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH ||
    (!yes && (!process.stdin.isTTY || flags.includes("--non-interactive")))
  ) {
    return false;
  }

  try {
    await prepareDoctorDatabasePreflight({ scope: "state", preserveSourceArtifacts: true });
    return false;
  } catch (error) {
    // All unrelated failures retain their normal Doctor handling.
    if (!(error instanceof OpenClawDatabaseSchemaPreflightError)) {
      return false;
    }
    const blocked = error.incompatibleDatabases.find(
      ({ kind, foundVersion, supportedVersion }) =>
        kind === "state" && foundVersion > supportedVersion,
    );
    if (!blocked) {
      return false;
    }
    const candidate = await findCompatibleGatewayCli(env, blocked.path, blocked.foundVersion).catch(
      () => undefined,
    );
    if (
      !candidate ||
      (!yes &&
        !(await promptYesNo(
          `The local Gateway CLI at ${candidate.entry} supports database schema ${blocked.foundVersion}. Continue Doctor repair with it?`,
        )))
    ) {
      throw error;
    }
    process.stderr.write(
      `Continuing Doctor repair with the local Gateway CLI at ${candidate.entry}.\n`,
    );
    const invocation = candidate.invoke(["doctor", ...flags]);
    const child = spawn(invocation.command, invocation.args, {
      env: candidate.env,
      stdio: "inherit",
    });
    process.exitCode = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve(code ?? 1));
    });
    return true;
  }
}

async function findCompatibleGatewayCli(env: NodeJS.ProcessEnv, database: string, version: number) {
  const loaded = await readLoadedLaunchAgentState(env);
  if (!loaded.running || !loaded.launchAgent) {
    return undefined;
  }
  const command = await readCorrespondingLaunchAgentCommand(env, loaded.launchAgent, 5_000);
  if (!command || command.stateIdentityUnverified) {
    return undefined;
  }
  const executable = command.programArguments[0] ?? "";
  const entryIndex = resolveServiceEntrypointIndex(command.programArguments);
  if (
    entryIndex === undefined ||
    !path.isAbsolute(executable) ||
    !(isNodeRuntime(executable) || isBunRuntime(executable))
  ) {
    return undefined;
  }
  const profile = parseCliProfileArgs(["node", ...command.programArguments.slice(entryIndex)]);
  if (!profile.ok) {
    return undefined;
  }
  const serviceEnv = mergeGatewayServiceEnv(env, command);
  if (profile.profile) {
    applyCliProfileEnv({ profile: profile.profile, env: serviceEnv });
  }
  // The installer adds a heap cap before the script. It does not select state
  // and need not be forwarded. Other runtime flags can load env files or preloads.
  if (
    !command.programArguments
      .slice(1, entryIndex)
      .every((arg) => /^--max-old-space-size=\d+$/u.test(arg)) ||
    !path.isAbsolute(command.programArguments[entryIndex] ?? "") ||
    ["HOME", "OPENCLAW_HOME", "OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH"].some((key) => {
      const value = command.environment?.[key];
      return value && !path.isAbsolute(value);
    }) ||
    normalizeProfileName(serviceEnv.OPENCLAW_PROFILE) !== normalizeProfileName(env.OPENCLAW_PROFILE)
  ) {
    return undefined;
  }
  const [databasePath, serviceDatabasePath, callerConfigPath, serviceConfigPath, layout] =
    await Promise.all([
      realpath(database),
      realpath(resolveOpenClawStateSqlitePath(serviceEnv)),
      resolveIdentityPathViaExistingAncestor(resolveConfigPath(env)),
      resolveIdentityPathViaExistingAncestor(resolveConfigPath(serviceEnv)),
      summarizeGatewayServiceLayout(command),
    ]);
  const entry = layout?.entrypointReal;
  if (
    !entry ||
    !layout.packageRootReal ||
    databasePath !== serviceDatabasePath ||
    callerConfigPath !== serviceConfigPath
  ) {
    return undefined;
  }
  const childEnv = {
    ...env,
    OPENCLAW_STATE_DIR: resolveStateDir(env),
    OPENCLAW_CONFIG_PATH: resolveConfigPath(env),
    [HANDOFF_ENV]: "1",
  };
  const execPath = await realpath(executable);
  const invoke = (args: string[]) =>
    resolveOpenClawCliInvocation({ execPath, entryPath: entry, execArgv: [], args });
  const probe = invoke(["doctor", "--lint", "--json", "--only", DB_CHECK]);
  const { timeoutMs } = resolveSqliteInspectionBudget(
    "Doctor Gateway CLI compatibility",
    database,
    (await stat(database)).size,
  );
  const result = await runCommandBuffered([probe.command, ...probe.args], {
    baseEnv: childEnv,
    timeoutMs,
    maxOutputBytes: 2 * 1024 * 1024,
    killProcessTree: true,
  });
  const receipt = safeParseJsonRecord(result.stdout.toString("utf8"));
  if (
    result.code !== 0 ||
    receipt?.ok !== true ||
    receipt.checksRun !== 1 ||
    !Array.isArray(receipt.databaseStores)
  ) {
    return undefined;
  }
  for (const raw of receipt.databaseStores) {
    const store = asRecord(raw);
    const schema = asRecord(store.schema);
    if (
      store.family === "state" &&
      store.observed === "sqlite" &&
      typeof store.path === "string" &&
      schema.version === version &&
      typeof schema.expectedVersion === "number" &&
      schema.expectedVersion >= version &&
      (await realpath(store.path)) === databasePath
    ) {
      return { entry, env: childEnv, invoke };
    }
  }
  return undefined;
}
