import fs from "node:fs";
import path from "node:path";
import { ConfigMutationConflictError } from "../config/mutation-conflict.js";
import { resolveConfigPath, resolveIsConfigReadOnly, resolveStateDir } from "../config/paths.js";
import { resolveConfiguredAgentDatabaseTargets } from "../config/sessions/targets.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayLockHandle } from "../infra/gateway-lock.js";
import { resolveIdentityPathViaExistingAncestorSync } from "../infra/path-existence.js";
import { withCreatedSqliteFiles } from "../infra/sqlite-database-admission-descriptor.js";
import { captureSqlitePrivateSnapshotFamily } from "../infra/sqlite-private-snapshot-fork.js";
import { readSqliteDatabaseAdmissionIdentity } from "../infra/sqlite-worker-identity.js";
import { VERSION } from "../version.js";
import { withArtifactPreservingStateReads } from "./artifact-preserving-state-reads.js";
import { isFreshFirstConfigWrite } from "./existing-state-writer.js";

type Claim = (
  snapshot: ConfigFileSnapshot,
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  stateDir: string,
) => Promise<{ beforeCommit: () => Promise<void>; beforePublish: () => void } | undefined>;

export type FirstLocalConfigWrite = Readonly<{ kind: "first-local-config-write" }>;
const issued = new WeakMap<FirstLocalConfigWrite, Claim>();

export function claimFirstLocalConfigWrite(
  write: FirstLocalConfigWrite,
  ...params: Parameters<Claim>
) {
  const claim = issued.get(write);
  issued.delete(write);
  return claim?.(...params);
}

export async function withFirstLocalConfigWrite<T>(
  run: (firstWrite?: FirstLocalConfigWrite) => Promise<T>,
  original?: ConfigFileSnapshot,
  env = process.env,
  source: OpenClawConfig = original?.sourceConfig ?? {},
): Promise<T> {
  const stateDir = resolveStateDir(env);
  const configPath = resolveConfigPath(env, stateDir);
  const databasePath = path.join(stateDir, "state", "openclaw.sqlite");
  if (
    resolveIsConfigReadOnly(env) ||
    original?.exists ||
    fs.existsSync(configPath) ||
    fs.existsSync(databasePath)
  ) {
    return run();
  }
  const snapshot =
    original ??
    (await (
      await import("../config/io.factory.js")
    )
      .createConfigIO({ configPath, env, observe: false, pluginValidation: "core-only" })
      .readConfigFileSnapshot({ observe: false }));
  if (
    snapshot.exists ||
    !snapshot.valid ||
    resolveIdentityPathViaExistingAncestorSync(snapshot.path) !==
      resolveIdentityPathViaExistingAncestorSync(configPath)
  ) {
    return run();
  }
  const { captureGatewayStateOwner } = await import("../infra/gateway-state-owner.js");
  const existing = captureGatewayStateOwner(databasePath);
  if (existing && existing.role !== "agent-embedded") {
    return run();
  }
  let lock: GatewayLockHandle | null = null;
  if (!existing) {
    const { acquireGatewayLock, isGatewayLifecycleContentionError } =
      await import("../infra/gateway-lock.js");
    try {
      lock = await acquireGatewayLock({
        env,
        role: "agent-embedded",
        timeoutMs: 0,
        allowInTests: true,
      });
    } catch (error) {
      if (!isGatewayLifecycleContentionError(error)) {
        throw error;
      }
    }
  }
  const owner = existing ?? lock;
  if (!owner) {
    return run();
  }
  let completed: { value: T } | undefined;
  const initialize = async () => {
    owner.assertCurrent();
    const configuredFiles = new Set(
      resolveConfiguredAgentDatabaseTargets(source, { env }).map((target) =>
        resolveIdentityPathViaExistingAncestorSync(target.path),
      ),
    );
    if ([...configuredFiles].some((pathname) => fs.existsSync(pathname))) {
      return undefined;
    }
    if (
      fs.existsSync(configPath) ||
      !(await isFreshFirstConfigWrite(snapshot, source, env, stateDir))
    ) {
      return undefined;
    }
    return {
      value: await withCreatedSqliteFiles((created) =>
        runFreshLocalConfigWrite(
          run,
          stateDir,
          configPath,
          env,
          () => owner.assertCurrent(),
          created,
          configuredFiles,
        ),
      ),
    };
  };
  try {
    completed = lock ? await lock.run(initialize) : await initialize();
  } finally {
    await lock?.release();
  }
  return completed ? completed.value : run();
}

async function runFreshLocalConfigWrite<T>(
  run: (firstWrite?: FirstLocalConfigWrite) => Promise<T>,
  stateDir: string,
  configPath: string,
  env: NodeJS.ProcessEnv,
  assertOwner: () => void,
  created: ReadonlyMap<string, string>,
  configuredFiles: ReadonlySet<string>,
) {
  const root = resolveIdentityPathViaExistingAncestorSync(stateDir);
  const file = resolveIdentityPathViaExistingAncestorSync(configPath);
  const profile = env.OPENCLAW_PROFILE;
  let active = true;
  const changed = () =>
    new ConfigMutationConflictError(
      "Local setup state changed. The first config write was not applied. Retry setup.",
      { retryable: false },
    );
  const write: FirstLocalConfigWrite = { kind: "first-local-config-write" };
  issued.set(write, async (base, candidate, writeEnv, writeRoot) => {
    if (
      base.exists ||
      !base.valid ||
      candidate.gateway?.mode === "remote" ||
      candidate.wizard?.lastRunMode === "remote" ||
      candidate.tools?.web?.fetch?.provider?.trim() ||
      candidate.meta?.lastTouchedVersion ||
      (candidate.wizard?.lastRunVersion && candidate.wizard.lastRunVersion !== VERSION) ||
      Object.keys(candidate.meta?.migrations ?? {}).length ||
      writeEnv.OPENCLAW_PROFILE !== profile ||
      resolveIdentityPathViaExistingAncestorSync(writeRoot) !== root ||
      resolveIdentityPathViaExistingAncestorSync(base.path) !== file
    ) {
      return undefined;
    }
    const observed = new Map<string, { main: string; wal: string | null }>();
    const checkFile = (pathname: string) => {
      const current = fs.realpathSync.native(pathname);
      const identity = readSqliteDatabaseAdmissionIdentity(fs.statSync(current, { bigint: true }));
      const family = captureSqlitePrivateSnapshotFamily(current, root);
      const previous = observed.get(pathname);
      if (
        (!current.startsWith(root + path.sep) && !configuredFiles.has(current)) ||
        created.get(current) !== identity ||
        !family ||
        (previous && (previous.main !== family.main || previous.wal !== family.wal))
      ) {
        throw changed();
      }
      observed.set(pathname, family);
    };
    const beforePublish = () => {
      assertOwner();
      if (
        !active ||
        fs.existsSync(configPath) ||
        resolveIdentityPathViaExistingAncestorSync(writeRoot) !== root ||
        resolveIdentityPathViaExistingAncestorSync(base.path) !== file
      ) {
        throw changed();
      }
      for (const pathname of observed.keys()) {
        checkFile(pathname);
      }
    };
    const beforeCommit = async () => {
      beforePublish();
      const { discoverDatabases, inspectLegacyStateSources, expectedVersion } =
        await import("./state-upgrade-databases.js");
      await withArtifactPreservingStateReads(
        async () => {
          const inventory = await discoverDatabases(root, candidate, writeEnv, {
            observeFile: checkFile,
          });
          if (
            inventory.metadataRows.length !== 0 ||
            [...observed.keys()].some(
              (pathname) => !inventory.targets.some((target) => target.path === pathname),
            ) ||
            (inventory.stateAppVersion && inventory.stateAppVersion !== VERSION) ||
            inventory.targets.some(
              (t) => t.engine !== "sqlite" || t.version !== expectedVersion(t),
            ) ||
            (inventory.legacySources === undefined
              ? await inspectLegacyStateSources(root, candidate, writeEnv, inventory)
              : inventory.legacySources) !== false
          ) {
            throw changed();
          }
        },
        { agentDatabases: true },
      );
    };
    try {
      await beforeCommit();
    } catch {
      return undefined;
    }
    return { beforeCommit, beforePublish };
  });
  try {
    return await run(write);
  } finally {
    issued.delete(write);
    active = false;
  }
}
