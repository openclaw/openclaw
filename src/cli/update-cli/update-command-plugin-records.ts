import {
  prepareDoctorConfigReferenceSource,
  restoreDoctorConfigEnvRefs,
} from "../../commands/doctor/shared/config-flow-steps.js";
import { readConfigFileSnapshot } from "../../config/config.js";
import {
  getDeferredPluginMigrationConfigFacts,
  setDeferredPluginMigrationConfigFacts,
} from "../../config/deferred-plugin-migration-config.js";
import { ConfigMutationConflictError } from "../../config/mutation-conflict.js";
import { serializePluginInstallRecordMap } from "../../config/plugin-install-record-map.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginInstallRecord } from "../../config/types.plugins.js";
import type { DeferredPluginMigration } from "../../infra/deferred-plugin-migrations.js";
import { commitPluginInstallRecordsOnly } from "../../plugins/install-record-commit.js";
import type { PluginInstallBatchTarget } from "../../plugins/install-runtime-batch.js";
import { hashStableJson } from "../../plugins/installed-plugin-index-hash.js";
import { artifactKey } from "../../plugins/installs.js";

export function collectPluginReloadTargets(
  previous: Record<string, PluginInstallRecord>,
  current: Record<string, PluginInstallRecord>,
): PluginInstallBatchTarget[] {
  const targets: PluginInstallBatchTarget[] = [];
  for (const [pluginId, record] of Object.entries(current)) {
    if (artifactKey(previous[pluginId]) !== artifactKey(record)) {
      const publishedRecordsJson = serializePluginInstallRecordMap({ [pluginId]: record });
      // SAFETY: The writer serialized this typed record map without changing its keys.
      const published = JSON.parse(publishedRecordsJson) as Record<string, PluginInstallRecord>;
      targets.push({ pluginId, installHash: hashStableJson(published[pluginId]) });
    }
  }
  return targets;
}

export function createPluginRecordPublicationHooks(params: {
  beforeRecordPublication?: () => Promise<void>;
  configBeforeCommit?: () => void | Promise<void>;
  assertCurrent: () => void;
  assertRecoveryCurrent: () => Promise<void>;
}) {
  const beforeRecordWrite = async () => {
    await params.beforeRecordPublication?.();
    params.assertCurrent();
  };
  return {
    beforeRecordWrite,
    beforeCommit: async () => {
      await beforeRecordWrite();
      await params.configBeforeCommit?.();
      params.assertCurrent();
      await params.assertRecoveryCurrent();
      params.assertCurrent();
    },
  };
}

export async function publishPluginRecordsWithoutConfigWrite(params: {
  previousInstallRecords: Record<string, PluginInstallRecord>;
  nextInstallRecords: Record<string, PluginInstallRecord>;
  nextConfig: OpenClawConfig;
  deferredPluginMigrations?: readonly DeferredPluginMigration[];
  assertConfigPathForWrite?: () => void;
  assertCurrent: () => void;
  beforeCommit: () => Promise<void>;
}): Promise<boolean> {
  const readUnchanged = async () => {
    params.assertConfigPathForWrite?.();
    const snapshot = await readConfigFileSnapshot({
      observe: false,
      skipPluginValidation: true,
      suppressFutureVersionWarning: true,
      deferredPluginMigrations: params.deferredPluginMigrations,
    });
    params.assertConfigPathForWrite?.();
    params.assertCurrent();
    return snapshot.valid ? snapshot : undefined;
  };
  const snapshot = await readUnchanged();
  if (!snapshot) {
    return false;
  }
  const references = prepareDoctorConfigReferenceSource(snapshot);
  const source = structuredClone(snapshot.sourceConfig);
  const indexConfig = references ? restoreDoctorConfigEnvRefs(source, references) : source;
  setDeferredPluginMigrationConfigFacts(
    indexConfig,
    getDeferredPluginMigrationConfigFacts(params.nextConfig),
  );
  await commitPluginInstallRecordsOnly({
    beforePersistentEffect: params.beforeCommit,
    previousInstallRecords: params.previousInstallRecords,
    nextInstallRecords: params.nextInstallRecords,
    nextConfig: indexConfig,
    verifyConfigFresh: async () => {
      if (!(await readUnchanged())) {
        throw new ConfigMutationConflictError(
          "Config changed while plugin install records were being published.",
        );
      }
    },
  });
  return true;
}
