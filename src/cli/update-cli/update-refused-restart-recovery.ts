import fs from "node:fs/promises";
import path from "node:path";
import { summarizeGatewayServiceLayout } from "../../daemon/service-layout.js";
import { resolveGatewayService } from "../../daemon/service.js";
import { isTruthyEnvValue } from "../../infra/env.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { readPackageName, readPackageVersion } from "../../infra/package-json.js";
import { inspectSelfAndAncestorPidsSync } from "../../infra/restart-stale-pids.js";
import { UPDATE_RUN_ID_ENV } from "../../infra/update-control-plane-sentinel.js";
import { listActivePnpmIsolatedGlobalPackages } from "../../infra/update-global.js";
import { inspectUpdateRunDriver, type UpdateRunDriver } from "../../infra/update-run-driver.js";
import { getUpdateRun, listUpdateRuns } from "../../infra/update-run-ledger.js";
import { listUpdateRunsAsync } from "../../infra/update-run-reader.js";
import type { UpdateRunRecord } from "../../infra/update-run-record.js";
import { formatCliCommand } from "../command-format.js";
import {
  GatewayServiceUpdateOwnershipError,
  inspectManagedGatewayServiceBeforeUpdate,
  readGatewayServiceStateForUpdate,
} from "./update-command-service-plan.js";

function recoveryCommands(env: NodeJS.ProcessEnv) {
  return [
    formatCliCommand("openclaw gateway install --force", env),
    formatCliCommand("openclaw gateway restart", env),
  ] as const;
}

export function formatRefusedRestartRecovery(env: NodeJS.ProcessEnv = process.env): string {
  const [install, restart] = recoveryCommands(env);
  return `Run \`${install}\`, then \`${restart}\`.`;
}

export function formatRefusedRestartNotice(env: NodeJS.ProcessEnv = process.env): string {
  const [install, restart] = recoveryCommands(env);
  return `If this updater leaves the Gateway stopped, run \`${install}\` and then \`${restart}\`.`;
}

type ServiceFacts = { packageRoot?: string; owned: boolean; writable: boolean; running: boolean };
type InspectService = (root: string) => Promise<ServiceFacts | undefined>;

function parsePnpmPackageHome(root: string) {
  const match = /^(.+)[/\\](?:store|global)[/\\](v\d+)[/\\].+[/\\]node_modules[/\\]openclaw$/u.exec(
    root,
  );
  return match ? { home: match[1]!, layout: match[2]! } : undefined;
}

async function inspectPnpmSwitch(
  root: string,
  inspectService: InspectService,
): Promise<{ skip: string } | { service: ServiceFacts; from: string; to: string }> {
  const realRoot = await fs.realpath(root).catch(() => undefined);
  const running = realRoot ? parsePnpmPackageHome(realRoot) : undefined;
  const version = realRoot ? await readPackageVersion(realRoot) : null;
  if (!realRoot || !running || !version) {
    return { skip: `the running package ${realRoot ?? root} is not in a pnpm home` };
  }
  const service = await inspectService(realRoot);
  const previous = service?.packageRoot ? parsePnpmPackageHome(service.packageRoot) : undefined;
  const previousVersion =
    service?.packageRoot && (await readPackageName(service.packageRoot)) === "openclaw"
      ? await readPackageVersion(service.packageRoot)
      : null;
  if (
    !service?.packageRoot ||
    !previous ||
    previous.home !== running.home ||
    previous.layout !== running.layout ||
    service.packageRoot === realRoot ||
    !previousVersion ||
    previousVersion === version
  ) {
    return {
      skip: `the service runs ${service?.packageRoot ?? "no readable package"}, not another version in ${running.home}`,
    };
  }
  const active = await listActivePnpmIsolatedGlobalPackages({
    globalRoot: path.join(running.home, "global", running.layout),
  });
  for (const { packageRoot } of active) {
    if ((await fs.realpath(packageRoot).catch(() => undefined)) === service.packageRoot) {
      return { skip: `another pnpm global project still uses ${service.packageRoot}` };
    }
  }
  return { service, from: previousVersion, to: version };
}

async function inspectRefusedRestartService(
  root: string,
  inspectService: InspectService,
): Promise<{ skip: string } | { service: ServiceFacts; from: string; to: string }> {
  if (process.platform !== "linux" && process.platform !== "darwin") {
    return { skip: `the recovery is not verified on ${process.platform}` };
  }
  const pnpm = await inspectPnpmSwitch(root, inspectService);
  if ("skip" in pnpm) {
    return pnpm;
  }
  return !pnpm.service.owned
    ? { skip: `the service at ${pnpm.service.packageRoot} is not owned by this installation` }
    : !pnpm.service.writable
      ? { skip: "the service definition is not writable" }
      : pnpm;
}

export async function inspectShippedRestartGate(params: {
  root: string;
  env: NodeJS.ProcessEnv;
  isDriverAncestor: (driver: UpdateRunDriver) => boolean;
  inspectService: InspectService;
}): Promise<{ runId: string } | { skip: string } | undefined> {
  const { env } = params;
  if (
    !isTruthyEnvValue(env.OPENCLAW_UPDATE_IN_PROGRESS) ||
    env.OPENCLAW_UPDATE_PARENT_ALLOWS_GATEWAY_SERVICE_REPAIR !== "0" ||
    env.OPENCLAW_UPDATE_PARENT_ALLOWS_GATEWAY_ACTIVATION !== "0"
  ) {
    return undefined;
  }
  const runId = env[UPDATE_RUN_ID_ENV]?.trim();
  const options = { env };
  const candidates = runId
    ? [getUpdateRun(runId, options)]
    : listUpdateRuns({ active: true, limit: 10 }, options);
  const runs = candidates.filter((run) => {
    const driver = run?.origin.driver;
    return (
      run?.status === "running" &&
      driver &&
      inspectUpdateRunDriver(driver) === "alive" &&
      (runId || params.isDriverAncestor(driver))
    );
  });
  const run = runs.length === 1 ? runs[0] : undefined;
  if (!run) {
    return {
      skip: `${runs.length} running update runs with a live driver ${runId ? `match ${runId}` : "above this Doctor"} (${candidates.length} candidates)`,
    };
  }
  const service = await inspectRefusedRestartService(params.root, params.inspectService);
  return "skip" in service ? service : { runId: run.runId };
}

function isLiveDriverAncestor(driver: UpdateRunDriver): boolean {
  const ancestry = inspectSelfAndAncestorPidsSync(undefined, {
    requireVerifiedParent: true,
    throughPid: driver.pid,
  });
  return ancestry.pids.has(driver.pid) && inspectUpdateRunDriver(driver) === "alive";
}

function withoutUpdaterMarkers(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) =>
        !key.startsWith("OPENCLAW_UPDATE_") &&
        key !== "OPENCLAW_SERVICE_REPAIR_POLICY" &&
        key !== "OPENCLAW_COMPATIBILITY_HOST_VERSION" &&
        key !== "OPENCLAW_CONTROL_PLANE_UPDATE_SENTINEL_META",
    ),
  );
}

async function inspectGatewayServiceFacts(
  root: string,
  env: NodeJS.ProcessEnv,
): Promise<ServiceFacts | undefined> {
  const state = await readGatewayServiceStateForUpdate(
    resolveGatewayService(),
    withoutUpdaterMarkers(env),
  );
  if (!state.command) {
    return undefined;
  }
  const packageRoot = (await summarizeGatewayServiceLayout(state.command))?.packageRootReal;
  const verdict = await inspectManagedGatewayServiceBeforeUpdate({
    root,
    state,
    allowInstallRootChange: true,
  }).catch((error: unknown) => {
    if (error instanceof GatewayServiceUpdateOwnershipError) {
      return undefined;
    }
    throw error;
  });
  if (!verdict) {
    return { packageRoot, owned: false, writable: false, running: state.running };
  }
  return {
    packageRoot,
    owned:
      verdict.kind === "owned" &&
      verdict.requiresInstallRootRefresh === true &&
      verdict.root === packageRoot,
    writable: (state.definitionMutationCapability?.kind ?? "writable") === "writable",
    running: state.running,
  };
}

export async function resolveShippedRestartNotice(params: {
  root: string;
  diagnose: (message: string) => void;
  env?: NodeJS.ProcessEnv;
  inspectService?: InspectService;
  isDriverAncestor?: (driver: UpdateRunDriver) => boolean;
}): Promise<string | undefined> {
  const env = params.env ?? process.env;
  try {
    const gate = await inspectShippedRestartGate({
      root: params.root,
      env,
      isDriverAncestor: params.isDriverAncestor ?? isLiveDriverAncestor,
      inspectService: params.inspectService ?? ((root) => inspectGatewayServiceFacts(root, env)),
    });
    return gate && !("skip" in gate)
      ? formatRefusedRestartNotice(withoutUpdaterMarkers(env))
      : undefined;
  } catch (error) {
    params.diagnose(`Gateway restart recovery note skipped: ${formatErrorMessage(error)}.`);
    return undefined;
  }
}

export async function resolveRefusedRestartRecovery(params: {
  run: Pick<UpdateRunRecord, "status" | "reason" | "before" | "after">;
  activeRoot: string | null | undefined;
  env?: NodeJS.ProcessEnv;
  inspectService?: InspectService;
}): Promise<string | undefined> {
  const { run, activeRoot } = params;
  if (run.status !== "failed" || run.reason !== "service-revalidation-failed" || !activeRoot) {
    return undefined;
  }
  const env = params.env ?? process.env;
  const service = await inspectRefusedRestartService(
    activeRoot,
    params.inspectService ?? ((root) => inspectGatewayServiceFacts(root, env)),
  );
  return "skip" in service ||
    service.service.running ||
    run.before.version !== service.from ||
    run.after.version !== service.to
    ? undefined
    : formatRefusedRestartRecovery(env);
}

export async function readRefusedRestartRecovery(params: {
  activeRoot: string | null | undefined;
  stateEnv?: NodeJS.ProcessEnv;
  env?: NodeJS.ProcessEnv;
  inspectService?: InspectService;
}): Promise<string | undefined> {
  const { stateEnv, ...service } = params;
  const [run] = await listUpdateRunsAsync({ limit: 1 }, stateEnv ? { env: stateEnv } : {});
  return run ? resolveRefusedRestartRecovery({ run, ...service }) : undefined;
}
