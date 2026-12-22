import path from "node:path";
import { root } from "../infra/fs-safe.js";
import { withoutFileLogging } from "../logging/state.js";
import { cloneEnvWithPlatformSemantics } from "./config-env-vars.js";
import { createConfigIoContext, type ConfigIoContext } from "./io.context.js";
import { captureConfigHealthStateStore } from "./io.health-state.js";
import { loadConfigFromContext, loadConfigFromContextAsync } from "./io.load.js";
import {
  commitConfigRecoveryFile,
  createConfigRecoverySourceGuard,
} from "./io.observe-recovery-effects.js";
import { recoverConfigFromLastKnownGoodCore } from "./io.observe-recovery.js";
import { createConfigHealthFingerprint, readConfigHealthEntry } from "./io.observe-state.js";
import { resolveConfigObserveSuspiciousReasons } from "./io.observe-suspicious.js";
import { hashConfigRaw } from "./io.read-helpers.js";
import { recoverConfigFromJsonRootSuffixWithContext } from "./io.recovery.js";
import {
  prepareConfigRecoveryFromContext,
  readBestEffortConfigSnapshotFromContext,
  readConfigFileSnapshotForWriteFromContext,
  readConfigFileSnapshotFromContext,
  readConfigFileSnapshotInternal,
  readConfigFileSnapshotWithPluginMetadataFromContext,
  readSourceConfigBestEffortFromContext,
} from "./io.snapshot.js";
import type {
  ConfigIoFactoryOptions,
  ConfigSnapshotReadOptions,
  ConfigSnapshotMetadataReadOptions,
} from "./io.types.js";
import { chmodConfigBestEffort } from "./io.write-safety.js";
import type { writeConfigFileFromContext } from "./io.write.js";
import { resolveConfigPath, resolveIsConfigReadOnly } from "./paths.js";
import { collectPollutedSecretPlaceholders } from "./recovery-policy.js";
import type { ConfigFileSnapshot } from "./types.js";
import { withConfigWriteLock } from "./write-lock.js";

async function inspectConfigHealth({ deps }: ConfigIoContext, snapshot: ConfigFileSnapshot) {
  const { path: configPath, exists, valid, raw, parsed, resolved } = snapshot;
  const health = captureConfigHealthStateStore(deps, configPath);
  const healthSnapshot = await health.read();
  const stat = await deps.fs.promises.stat(configPath).catch(() => null);
  const observedAt = new Date().toISOString();
  const current = createConfigHealthFingerprint({
    raw: raw ?? "",
    parsed,
    resolved,
    stat,
    observedAt,
  });
  const lastGoodPath = `${configPath}.last-good`;
  const lastGoodRaw = await deps.fs.promises.readFile(lastGoodPath, "utf-8").catch(() => null);
  const entry = readConfigHealthEntry(healthSnapshot.state, configPath);
  const before = entry.lastKnownGood?.bytes ?? Buffer.byteLength(lastGoodRaw ?? "");
  const lastKnownGood = { gatewayMode: null, ...entry.lastKnownGood, bytes: before };
  const suspicious = resolveConfigObserveSuspiciousReasons({
    ...entry,
    ...current,
    parsed,
    lastKnownGood,
  });
  const canKeep = current.gatewayMode && collectPollutedSecretPlaceholders(parsed).length === 0;
  const notice =
    !exists || !valid || !suspicious.length || (canKeep && lastGoodRaw === raw)
      ? null
      : `Your config ${current.bytes < before ? "shrank" : "changed"} from ${before} to ${current.bytes} bytes: ${configPath}.${
          lastGoodRaw && hashConfigRaw(lastGoodRaw) === entry.lastPromotedGood?.hash
            ? ` To go back, stop the Gateway and copy ${lastGoodPath} over it.${canKeep ? ` If the current file is right, copy it over ${lastGoodPath} and restart the Gateway.` : ""}`
            : " Compare it with the backups beside it."
        }`;
  return { health, healthSnapshot, stat, current, lastGoodPath, suspicious, notice };
}

export function createConfigIO(options: ConfigIoFactoryOptions = {}) {
  const context = createConfigIoContext(options);
  const readInternal = (observe?: boolean) =>
    readConfigFileSnapshotInternal(
      observe === false ? { ...context, deps: { ...context.deps, observe: false } } : context,
    );
  return {
    configPath: context.configPath,
    env: context.deps.env,
    logger: context.deps.logger,
    loadConfig: (loadOptions?: Parameters<typeof loadConfigFromContext>[1]) =>
      loadConfigFromContext(context, loadOptions),
    loadConfigAsync: (loadOptions?: Parameters<typeof loadConfigFromContextAsync>[1]) =>
      loadConfigFromContextAsync(context, loadOptions),
    readBestEffortConfig: async () =>
      (await readBestEffortConfigSnapshotFromContext(context)).config,
    readBestEffortConfigSnapshot: () => readBestEffortConfigSnapshotFromContext(context),
    readSourceConfigBestEffort: () =>
      withoutFileLogging(() => readSourceConfigBestEffortFromContext(context)),
    readConfigFileSnapshot: (readOptions: ConfigSnapshotReadOptions = {}) =>
      readConfigFileSnapshotFromContext(context, readOptions),
    readConfigFileSnapshotFromRaw: async (sourceRaw: string) =>
      (await readConfigFileSnapshotInternal(context, {}, sourceRaw)).snapshot,
    readConfigFileSnapshotWithPluginMetadata: (
      readOptions: ConfigSnapshotMetadataReadOptions = {},
    ) => readConfigFileSnapshotWithPluginMetadataFromContext(context, readOptions),
    readConfigFileSnapshotForWrite: (readOptions?: Pick<ConfigSnapshotReadOptions, "observe">) =>
      readConfigFileSnapshotForWriteFromContext(context, readOptions),
    prepareConfigRecovery: (current: ConfigFileSnapshot) =>
      prepareConfigRecoveryFromContext(context, current),
    readConfigShrinkNotice: async (snapshot: ConfigFileSnapshot) =>
      (await inspectConfigHealth(context, snapshot)).notice,
    promoteConfigSnapshotToLastKnownGood: async (
      snapshot: ConfigFileSnapshot,
    ): Promise<boolean> => {
      const { deps } = context;
      if (resolveIsConfigReadOnly(deps.env)) {
        return false;
      }
      if (!snapshot.exists || !snapshot.valid || typeof snapshot.raw !== "string") {
        return false;
      }
      const polluted = collectPollutedSecretPlaceholders(snapshot.parsed);
      if (polluted.length > 0) {
        deps.logger.warn(
          `Config last-known-good promotion skipped: redacted secret placeholder at ${polluted[0]}`,
        );
        return false;
      }
      const { health, healthSnapshot, stat, current, lastGoodPath, suspicious, notice } =
        await inspectConfigHealth(context, snapshot);
      health.assertCurrent();
      if (notice) {
        deps.logger.warn(
          `Config last-known-good promotion skipped (${suspicious.join(", ")}): ${notice}`,
        );
        return false;
      }
      const raw = snapshot.raw;
      const assertUnchanged = createConfigRecoverySourceGuard(deps, [[snapshot.path, raw, stat]]);
      await commitConfigRecoveryFile({
        health,
        beforeCommit: assertUnchanged,
        write: async (assertCurrent) => {
          const directory = await root(path.dirname(lastGoodPath));
          await directory.write(path.basename(lastGoodPath), raw, {
            mkdir: false,
            mode: 0o600,
            durable: false,
            encoding: "utf8",
            overwrite: true,
            assertBeforeMutation: assertCurrent,
          });
        },
      });
      await chmodConfigBestEffort({
        deps,
        configPath: lastGoodPath,
        context: "last-known-good promotion",
      });
      await health.updateAfterFileCommit(
        {
          lastKnownGood: current,
          lastPromotedGood: current,
          lastObservedSuspiciousSignature: null,
        },
        healthSnapshot,
      );
      return true;
    },
    recoverConfigFromLastKnownGood: (params: { snapshot: ConfigFileSnapshot; reason: string }) =>
      recoverConfigFromLastKnownGoodCore({
        deps: context.deps,
        snapshot: params.snapshot,
        reason: params.reason,
        prepareCandidate: context.prepareRecoveryBackupCandidate,
      }),
    recoverConfigFromJsonRootSuffix: (
      snapshot: ConfigFileSnapshot,
      assertRecoveryCandidate?: (config: unknown) => void,
    ) => recoverConfigFromJsonRootSuffixWithContext(context, snapshot, assertRecoveryCandidate),
    writeConfigFile: async (
      config: Parameters<typeof writeConfigFileFromContext>[1],
      writeOptions: Parameters<typeof writeConfigFileFromContext>[2] = {},
    ) => {
      writeOptions.assertConfigPathForWrite?.();
      const { writeConfigFileFromContext } = await import("./io.write.js");
      writeOptions.assertConfigPathForWrite?.();
      return withConfigWriteLock(
        context.configPath,
        () =>
          writeConfigFileFromContext(context, config, writeOptions, () =>
            readInternal(writeOptions.observe),
          ),
        context.deps.env,
        writeOptions.assertCurrent,
      );
    },
  };
}

export async function readConfigSnapshotBeforeEngineSelection(
  env: NodeJS.ProcessEnv = process.env,
  options: Pick<ConfigSnapshotReadOptions, "isolateEnv" | "onSourceEnvApplied"> = {},
): Promise<ConfigFileSnapshot> {
  const readEnv = options.isolateEnv === false ? env : cloneEnvWithPlatformSemantics(env);
  const read = () =>
    createConfigIO({
      env: readEnv,
      observe: false,
      pluginValidation: "core-only",
    }).readConfigFileSnapshot({ onSourceEnvApplied: options.onSourceEnvApplied });
  let snapshot = await read();
  while (snapshot.path !== resolveConfigPath(readEnv)) {
    snapshot = await read();
  }
  return snapshot;
}
