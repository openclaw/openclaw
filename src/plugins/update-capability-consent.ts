import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import {
  createManagedPluginArtifactConsentHandler,
  type PluginCapabilityConsentHandler,
} from "./capability-consent.js";
import type {
  PluginInstallArtifactConsentHandler,
  PluginInstallArtifactConsentRequest,
} from "./install-types.js";

export function preparePluginUpdateCapabilityConsent(params: {
  config: OpenClawConfig;
  pluginId: string;
  record: PluginInstallRecord;
  installPath: string;
  packagePluginIds?: readonly string[];
  expectedIntegrity?: string;
  onCapabilityConsent?: PluginCapabilityConsentHandler;
  beforePersistentEffect?: () => void | Promise<void>;
}): {
  onPluginArtifactAccept: PluginInstallArtifactConsentHandler;
  onBeforePluginArtifactCommit: PluginInstallArtifactConsentHandler;
  acceptInstallRecord: <T extends PluginInstallRecord>(record: T) => T;
} {
  const consent = createManagedPluginArtifactConsentHandler({
    config: params.config,
    source: params.record.source,
    requireCapabilityConsent: params.record.source === "path" || params.record.source === "archive",
    spec: params.record.spec,
    expectedIntegrity: params.expectedIntegrity,
    previousRecords: {
      [params.pluginId]: { ...params.record, installPath: params.installPath },
    },
    updatingPluginIds: params.packagePluginIds ?? [],
    onCapabilityConsent: params.onCapabilityConsent,
    beforePersistentEffect: params.beforePersistentEffect,
  });
  let reviewedPluginId = params.pluginId;
  const updateArtifact = (artifact: PluginInstallArtifactConsentRequest) => {
    reviewedPluginId = artifact.pluginId;
    return { ...artifact, currentArtifactDir: params.installPath, mode: "update" as const };
  };
  return {
    onPluginArtifactAccept: (artifact) => consent.onPluginArtifactAccept(updateArtifact(artifact)),
    onBeforePluginArtifactCommit: (artifact) =>
      consent.onBeforePluginArtifactCommit(updateArtifact(artifact)),
    acceptInstallRecord: (record) => consent.applyAcceptedSurface(reviewedPluginId, record),
  };
}
