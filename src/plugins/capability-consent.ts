import path from "node:path";
import { assertConfigWriteAllowedInCurrentMode } from "../config/config-write-guard.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type {
  PluginAcceptedDeclaredSurface,
  PluginInstallRecord,
} from "../config/types.plugins.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { resolveUserPath } from "../utils.js";
import {
  inspectPluginCapabilityArtifact,
  resolvePluginArtifactDeclaredSurface,
} from "./capability-artifact.js";
import {
  buildPluginCapabilityConsentReview,
  diffDeclaredSurfaceWidening,
  resolveAcceptedSurfaceCurrent,
  resolvePluginInstallRecordIntegrity,
  resolvePluginPackageDeclaredSurface,
  type PluginCapabilityConsentReview,
} from "./capability-summary.js";
import { normalizePluginsConfig, resolveEffectiveEnableState } from "./config-state.js";
import { resolvePluginControlPlaneWorkspace } from "./control-plane-workspace.js";
import { computeDeclaredSurfaceHash } from "./declared-surface-hash.js";
import { reviewPluginInstallSetup } from "./install-setup-consent.js";
import type {
  PluginInstallArtifactConsentHandler,
  PluginInstallArtifactConsentRequest,
} from "./install-types.js";
import {
  isInstalledPluginIndexInstallOwnerAmbiguous,
  resolveInstalledPluginIndexInstallOwner,
} from "./installed-plugin-index-install-owner.js";
import {
  loadInstalledPluginIndexInstallRecords,
  writePersistedInstalledPluginIndexInstallRecordsWithLease,
} from "./installed-plugin-index-records.js";
import { createInstalledPluginOwnershipResolver } from "./installed-plugin-package-ownership.js";
import { ManagedPluginLifecycleError } from "./management-lifecycle-error.js";
import { isTrustedOfficialPluginInstallRecord } from "./official-external-install-records.js";
import { withPluginLifecycleLeaseAsync } from "./plugin-lifecycle-lease.js";
import { registerPluginMetadataProcessMemoLifecycleClear } from "./plugin-metadata-lifecycle.js";
import {
  resolvePluginMetadataSnapshot,
  type PluginMetadataSnapshot,
} from "./plugin-metadata-snapshot.js";

export type PluginCapabilityConsentAcknowledgment = { reviewToken: string };

export type PluginCapabilityConsentHandler = (
  review: PluginCapabilityConsentReview,
) => Promise<PluginCapabilityConsentAcknowledgment | undefined>;

/** Preserve caller control-flow failures across installers that normalize exceptions. */
export function capturePluginCapabilityConsentHandlerErrors(
  handler: PluginCapabilityConsentHandler | undefined,
): {
  onCapabilityConsent: PluginCapabilityConsentHandler | undefined;
  rethrowCallbackError: () => void;
} {
  let failure: { error: unknown } | undefined;
  return {
    onCapabilityConsent: handler
      ? async (review) => {
          try {
            return await handler(review);
          } catch (error) {
            failure = { error };
            throw error;
          }
        }
      : undefined,
    rethrowCallbackError: () => {
      if (failure) {
        throw failure.error;
      }
    },
  };
}

const pendingPluginCapabilityReviews = new Map<string, PluginCapabilityConsentReview>();

registerPluginMetadataProcessMemoLifecycleClear(() => {
  pendingPluginCapabilityReviews.clear();
});

export function resolvePendingPluginCapabilityReview(
  pluginId: string,
): PluginCapabilityConsentReview | undefined {
  return pendingPluginCapabilityReviews.get(pluginId);
}

function acceptManagedPluginDeclaredSurface<T extends PluginInstallRecord>(
  record: T,
  declared: PluginAcceptedDeclaredSurface,
): T {
  const integrity = resolvePluginInstallRecordIntegrity(record)?.integrity;
  const accepted = {
    ...record,
    acceptedSurface: declared,
    acceptedSurfaceHash: computeDeclaredSurfaceHash(declared),
    acceptedSurfaceAt: new Date().toISOString(),
  };
  delete accepted.acceptedSurfaceIntegrity;
  if (integrity) {
    accepted.acceptedSurfaceIntegrity = integrity;
  }
  return accepted;
}

function throwManagedPluginCapabilityConsentRequired(
  review: PluginCapabilityConsentReview,
  recovery = "Rerun the openclaw plugins install, enable, update, or reload command with --accept-capabilities after reviewing the plugin.",
): never {
  pendingPluginCapabilityReviews.delete(review.pluginId);
  pendingPluginCapabilityReviews.set(review.pluginId, review);
  pruneMapToMaxSize(pendingPluginCapabilityReviews, 32);
  throw new ManagedPluginLifecycleError(
    `Plugin "${review.pluginId}" requires capability consent. ${recovery}`,
    {
      capabilityConsent: {
        pluginId: review.pluginId,
        reviewToken: review.reviewToken,
        ...(review.widened ? { widened: review.widened } : {}),
        ...(review.acceptedAt ? { acceptedAt: review.acceptedAt } : {}),
      },
    },
  );
}

/** Enforce and durably acknowledge consent before an installed plugin is enabled. */
export async function resolvePluginCapabilityConsent(params: {
  config: OpenClawConfig;
  pluginId: string;
  env?: NodeJS.ProcessEnv;
  acknowledge?: PluginCapabilityConsentAcknowledgment;
  onCapabilityConsent?: PluginCapabilityConsentHandler;
  /** Record explicit acceptance even when official provenance permits activation. */
  recordOfficialCapabilities?: boolean;
  beforePersistentEffect?: () => void | Promise<void>;
  beforePersistentApply?: () => void;
  metadata?: PluginMetadataSnapshot;
}): Promise<void> {
  const env = params.env ?? process.env;
  return await withPluginLifecycleLeaseAsync({ env }, async (lease) => {
    const workspace = resolvePluginControlPlaneWorkspace({ config: params.config, env });
    const metadata =
      params.metadata ??
      resolvePluginMetadataSnapshot({
        allowCurrent: false,
        config: params.config,
        env,
        ...(workspace.workspaceDir !== undefined ? { workspaceDir: workspace.workspaceDir } : {}),
      });
    const pluginId = metadata.normalizePluginId(params.pluginId);
    const plugin = metadata.index.plugins.find((candidate) => candidate.pluginId === pluginId);
    if (!plugin || plugin.origin === "bundled") {
      return;
    }
    if (
      !resolveInstalledPluginIndexInstallOwner(plugin) &&
      !isInstalledPluginIndexInstallOwnerAmbiguous(plugin) &&
      !Object.hasOwn(metadata.index.installRecords, pluginId)
    ) {
      return;
    }
    const ownership = createInstalledPluginOwnershipResolver(metadata.index, env).resolvePackage(
      pluginId,
    );
    if (!ownership.ok) {
      throw new ManagedPluginLifecycleError(ownership.error);
    }
    const { installOwner, installRecord } = ownership.value;
    const manifest = metadata.byPluginId.get(pluginId);
    if (!manifest) {
      throw new ManagedPluginLifecycleError(`Plugin "${pluginId}" has no installed manifest.`);
    }
    if (manifest.trustedOfficialInstall && !params.recordOfficialCapabilities) {
      pendingPluginCapabilityReviews.delete(pluginId);
      return;
    }
    const declared = resolvePluginPackageDeclaredSurface(ownership.value, metadata.byPluginId);
    if (!declared) {
      throw new ManagedPluginLifecycleError(
        `Plugin package "${installOwner}" has incomplete manifest metadata.`,
      );
    }
    const review = buildPluginCapabilityConsentReview({
      pluginId,
      manifest,
      record: installRecord,
      config: params.config,
      declared,
    });
    if (resolveAcceptedSurfaceCurrent(installRecord, declared)) {
      pendingPluginCapabilityReviews.delete(pluginId);
      return;
    }
    // Pure reload needs no write permission; newly accepted capabilities do.
    assertConfigWriteAllowedInCurrentMode({ env });
    const acknowledgment = params.acknowledge ?? (await params.onCapabilityConsent?.(review));
    if (!acknowledgment) {
      throwManagedPluginCapabilityConsentRequired(review);
    }
    await params.beforePersistentEffect?.();
    const records = await loadInstalledPluginIndexInstallRecords({ env });
    const persistedRecord = records[installOwner];
    if (!persistedRecord?.installPath) {
      throw new ManagedPluginLifecycleError(
        `Plugin "${pluginId}" no longer has a verifiable installed package record.`,
      );
    }
    const currentDeclared = resolvePluginArtifactDeclaredSurface(persistedRecord.installPath, env, {
      config: params.config,
    });
    const currentReview = buildPluginCapabilityConsentReview({
      pluginId,
      manifest,
      record: persistedRecord,
      config: params.config,
      declared: currentDeclared,
    });
    // Consent callbacks yield; reread the artifact surface before recording acceptance.
    if (acknowledgment.reviewToken !== currentReview.reviewToken) {
      throwManagedPluginCapabilityConsentRequired(currentReview);
    }
    params.beforePersistentApply?.();
    await writePersistedInstalledPluginIndexInstallRecordsWithLease(
      {
        ...records,
        [installOwner]: acceptManagedPluginDeclaredSurface(persistedRecord, currentDeclared),
      },
      { env, config: params.config, lease, assertCurrent: params.beforePersistentApply },
    );
    pendingPluginCapabilityReviews.delete(pluginId);
  });
}

/** Bind artifact consent to verified staged bytes and carry acceptance into the record commit. */
export function createManagedPluginArtifactConsentHandler(params: {
  config: OpenClawConfig;
  source: PluginInstallRecord["source"];
  env?: NodeJS.ProcessEnv;
  spec?: string;
  expectedIntegrity?: string;
  acknowledgeCapabilities?: PluginCapabilityConsentAcknowledgment;
  acknowledgeSetup?: string;
  enable?: boolean;
  onCapabilityConsent?: PluginCapabilityConsentHandler;
  requireCapabilityConsent?: boolean;
  /** Preserve official provenance while recording an explicit setup acceptance. */
  recordOfficialCapabilities?: boolean;
  beforePersistentEffect?: (artifact: PluginInstallArtifactConsentRequest) => void | Promise<void>;
  previousRecords?: Record<string, PluginInstallRecord>;
  previousPluginOwners?: ReadonlyMap<string, string>;
  /** Update-only flows may defer consent while every known package entry is disabled. */
  updatingPluginIds?: readonly string[];
}): {
  onPluginArtifactAccept: PluginInstallArtifactConsentHandler;
  onBeforePluginArtifactCommit: PluginInstallArtifactConsentHandler;
  applyAcceptedSurface: <T extends PluginInstallRecord>(pluginId: string, record: T) => T;
} {
  const previousDeclaredByOwner = new Map<string, PluginAcceptedDeclaredSurface>();
  for (const [installOwner, record] of Object.entries(params.previousRecords ?? {})) {
    if (record.installPath) {
      try {
        previousDeclaredByOwner.set(
          installOwner,
          resolvePluginArtifactDeclaredSurface(record.installPath, params.env, {
            config: params.config,
            inspectingPreviousArtifact: true,
          }),
        );
      } catch {
        // Repair may replace a missing or damaged payload. Only a verified prior
        // surface can carry acceptance forward; otherwise require a fresh staged review.
      }
    }
  }
  const pendingAcceptedSurfaces = new Map<
    string,
    {
      declared?: PluginAcceptedDeclaredSurface;
      contextEngineIdsByPlugin: Record<string, string[]>;
      installSetupRequests?: PluginInstallRecord["installSetupRequests"];
    }
  >();
  let accepted: { stagedArtifactDir: string; commit: () => Promise<void> } | undefined;
  const handler: ReturnType<typeof createManagedPluginArtifactConsentHandler> = {
    onPluginArtifactAccept: async (
      artifact: PluginInstallArtifactConsentRequest,
    ): Promise<void> => {
      accepted = undefined;
      // A fallback stage cannot inherit an earlier artifact's acceptance or exemption.
      pendingAcceptedSurfaces.clear();
      const matchingOwners = Object.entries(params.previousRecords ?? {}).filter(
        ([installOwner, record]) =>
          installOwner === artifact.pluginId ||
          installOwner === params.previousPluginOwners?.get(artifact.pluginId) ||
          Boolean(
            artifact.currentArtifactDir &&
            record.installPath &&
            path.resolve(resolveUserPath(artifact.currentArtifactDir, params.env)) ===
              path.resolve(resolveUserPath(record.installPath, params.env)),
          ),
      );
      if (matchingOwners.length > 1) {
        throw new ManagedPluginLifecycleError(
          `Plugin "${artifact.pluginId}" matches multiple installed package owners.`,
        );
      }
      const [installOwner, previousRecord] = matchingOwners[0] ?? [];
      const previousDeclared = installOwner ? previousDeclaredByOwner.get(installOwner) : undefined;
      const { config, env } = params;
      const pluginId = artifact.pluginId;
      const artifactDir = artifact.stagedArtifactDir;
      const currentArtifactDir = previousRecord?.installPath ?? artifact.currentArtifactDir;
      const record: PluginInstallRecord = {
        source: params.source,
        installPath: artifact.stagedArtifactDir,
        ...(params.spec ? { spec: params.spec } : {}),
        ...(params.expectedIntegrity ? { integrity: params.expectedIntegrity } : {}),
      };
      const sourceRecord = artifact.sourceRecord;
      const {
        acknowledgeCapabilities,
        onCapabilityConsent,
        requireCapabilityConsent,
        recordOfficialCapabilities,
      } = params;
      const beforePersistentEffect = params.beforePersistentEffect
        ? () => params.beforePersistentEffect?.(artifact)
        : undefined;
      const mode = artifact.mode;
      const enabled =
        !params.updatingPluginIds?.length ||
        params.updatingPluginIds.some(
          (id) =>
            resolveEffectiveEnableState({
              id,
              origin: "global",
              config: normalizePluginsConfig(params.config.plugins),
              rootConfig: params.config,
            }).enabled,
        );
      const artifactContext = { config, currentArtifactDir };
      const { declared, manifest, manifests } = inspectPluginCapabilityArtifact(
        artifactDir,
        env,
        artifactContext,
      );
      const freshSetup =
        mode === "install" &&
        !previousRecord &&
        !artifact.currentArtifactDir &&
        params.enable !== false;
      if (freshSetup) {
        reviewPluginInstallSetup(manifests, sourceRecord ?? record, params.acknowledgeSetup);
      }
      const isOfficialArtifact = (artifactManifest: typeof manifest) =>
        sourceRecord !== undefined &&
        isTrustedOfficialPluginInstallRecord({
          pluginId,
          packageName: artifactManifest?.packageName,
          record: sourceRecord,
        });
      const official = isOfficialArtifact(manifest);
      const reviewArtifact = (
        artifactDeclared: PluginAcceptedDeclaredSurface,
        artifactManifest: typeof manifest,
      ) =>
        buildPluginCapabilityConsentReview({
          pluginId,
          manifest: artifactManifest ?? { name: pluginId },
          record: sourceRecord ?? record,
          config,
          declared: artifactDeclared,
          ...(previousDeclared ? { previousDeclared } : {}),
        });
      const review = reviewArtifact(declared, manifest);
      let acceptanceCurrent = false;
      if (mode === "update" && previousDeclared) {
        const { hasWidening } = diffDeclaredSurfaceWidening(previousDeclared, declared);
        const priorAcceptanceCurrent =
          previousRecord !== undefined &&
          resolveAcceptedSurfaceCurrent(previousRecord, previousDeclared) &&
          resolvePluginInstallRecordIntegrity(previousRecord) !== undefined;
        acceptanceCurrent = !hasWidening && priorAcceptanceCurrent;
        // Reinstalls preserve authored disablement; required consent still precedes commit.
        // Only update-only flows defer it in preparePluginUpdateCapabilityConsent.
      }
      const acknowledgment = requireCapabilityConsent
        ? await onCapabilityConsent?.(review)
        : (official && !recordOfficialCapabilities) || !enabled || acceptanceCurrent
          ? { reviewToken: review.reviewToken }
          : (acknowledgeCapabilities ?? (await onCapabilityConsent?.(review)));
      const recovery = `The plugin was not ${currentArtifactDir ? "updated" : "installed"}. Re-run the same "openclaw plugins install" or "openclaw plugins update" command with --accept-capabilities, keeping its source and other options. For Doctor or setup, complete the plugin command first, then retry Doctor or setup.`;
      if (!acknowledgment) {
        throwManagedPluginCapabilityConsentRequired(review, recovery);
      }
      accepted = {
        stagedArtifactDir: artifactDir,
        commit: async () => {
          // Review and staged-package rollback remain cancellable. Lock only when
          // committing this artifact, then recheck its bytes after npm and the callbacks yield.
          await beforePersistentEffect?.();
          // Re-read the final stage so a replaced or changed artifact cannot inherit acceptance.
          const {
            declared: finalDeclared,
            manifest: finalManifest,
            manifests: finalManifests,
            contextEngineIdsByPlugin,
          } = inspectPluginCapabilityArtifact(artifactDir, env, artifactContext);
          const finalToken = computeDeclaredSurfaceHash(finalDeclared);
          if (
            acknowledgment.reviewToken !== finalToken ||
            (official && !isOfficialArtifact(finalManifest))
          ) {
            throwManagedPluginCapabilityConsentRequired(
              finalToken === review.reviewToken
                ? review
                : reviewArtifact(finalDeclared, finalManifest),
              recovery,
            );
          }
          pendingPluginCapabilityReviews.delete(pluginId);
          // Provenance alone is not operator acceptance; an explicit review is.
          const acceptedSurface =
            (!official || recordOfficialCapabilities) && (enabled || acceptanceCurrent)
              ? finalDeclared
              : undefined;
          const installSetupRequests = freshSetup
            ? reviewPluginInstallSetup(
                finalManifests,
                sourceRecord ?? record,
                params.acknowledgeSetup,
              )
            : undefined;
          pendingAcceptedSurfaces.set(artifact.pluginId, {
            installSetupRequests,
            declared: acceptedSurface,
            contextEngineIdsByPlugin,
          });
        },
      };
    },
    onBeforePluginArtifactCommit: async (artifact) => {
      // Installers without an acceptance slot accept and check in one step.
      if (accepted?.stagedArtifactDir !== artifact.stagedArtifactDir) {
        await handler.onPluginArtifactAccept(artifact);
      }
      const current = accepted;
      accepted = undefined;
      await current?.commit();
    },
    applyAcceptedSurface: (pluginId, record) => {
      const reviewed = pendingAcceptedSurfaces.get(pluginId);
      if (!reviewed) {
        throw new ManagedPluginLifecycleError(
          `Plugin "${pluginId}" did not expose its verified artifact for capability review.`,
        );
      }
      const next = { ...record };
      delete next.installSetupRequests;
      if (reviewed.installSetupRequests) {
        next.installSetupRequests = reviewed.installSetupRequests;
      }
      delete next.contextEngineIdsByPlugin;
      if (Object.keys(reviewed.contextEngineIdsByPlugin).length > 0) {
        next.contextEngineIdsByPlugin = structuredClone(reviewed.contextEngineIdsByPlugin);
      }
      return reviewed.declared ? acceptManagedPluginDeclaredSurface(next, reviewed.declared) : next;
    },
  };
  return handler;
}

/** Prepare the same package-owned consent history for every managed installer. */
export async function prepareManagedPluginArtifactConsentHandler(
  params: Omit<
    Parameters<typeof createManagedPluginArtifactConsentHandler>[0],
    "previousPluginOwners"
  >,
) {
  const env = params.env ?? process.env;
  const previousRecords =
    params.previousRecords ?? (await loadInstalledPluginIndexInstallRecords({ env }));
  const workspace = resolvePluginControlPlaneWorkspace({ config: params.config, env });
  const metadata =
    Object.keys(previousRecords).length > 0
      ? resolvePluginMetadataSnapshot({
          allowCurrent: false,
          config: params.config,
          env,
          ...(workspace.workspaceDir !== undefined ? { workspaceDir: workspace.workspaceDir } : {}),
        })
      : undefined;
  const previousPluginOwners = new Map<string, string>();
  for (const plugin of metadata?.index.plugins ?? []) {
    const owner = resolveInstalledPluginIndexInstallOwner(plugin);
    if (owner) {
      previousPluginOwners.set(plugin.pluginId, owner);
    }
  }
  return createManagedPluginArtifactConsentHandler({
    ...params,
    env,
    previousRecords,
    previousPluginOwners,
  });
}
