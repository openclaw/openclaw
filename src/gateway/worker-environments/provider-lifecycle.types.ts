import type { WorkerAdmissionHandshake } from "../../../packages/gateway-protocol/src/schema/worker-admission.js";
import type { OpenClawConfig } from "../../config/types.js";
import type { SecretRef } from "../../config/types.secrets.js";
import type {
  WorkerNodeEnrollment,
  WorkerNodeRuntimePreparation,
  WorkerProfile,
  WorkerProvider,
  WorkerSshEndpoint,
  WorkerSshIdentity,
} from "../../plugins/types.js";
import type { NodeWorkerPreparedWorkspaceResult } from "../../worker/node-workspace-prepared-protocol.js";
import type { WorkerInstallationArtifact } from "./bundle.js";
import type { WorkerCredentialBroker } from "./credential-broker.js";
import type { NodeBootstrapTarget } from "./node-bootstrap-artifact-contract.js";
import type { GatewayNodeWorkerBundleInstall } from "./node-worker-bundle-installer.js";
import type { WorkerSessionPlacementGate } from "./placement-worker-gate.js";
import type { WorkerPreparationArtifacts } from "./preparation-identity.schema.js";
import type { createWorkerProjectPreparation } from "./project-preparation.js";
import type { WorkerSshIdentityResolver } from "./ssh.js";
import type { WorkerEnvironmentState } from "./state.js";
import type {
  WorkerEnvironmentRecord,
  WorkerEnvironmentStore,
  WorkerEnvironmentTransitionPatch,
} from "./store.js";
import type { WorkerTunnelStopReason } from "./tunnel-contract.js";

export type WorkerEnvironmentAbandonment = {
  sessionId: string;
  ownerEpoch: number;
  authorize?: () => void;
};

export type WorkerProviderLifecycleInputOptions = {
  store: WorkerEnvironmentStore;
  resolveGatewayContext?: import("../server-methods/types.js").GatewayContextResolver;
  waitForRetainedNode?: (
    nodeId: string,
    options: { signal: AbortSignal; assertCurrent: () => void },
  ) => Promise<void>;
  getConfig: () => OpenClawConfig;
  resolveProvider: (providerId: string) => WorkerProvider | undefined;
  prepareInstallation: (
    install: WorkerInstallationArtifact["install"],
  ) => Promise<WorkerInstallationArtifact>;
  bootstrapWorker: (params: {
    operationId: string;
    sshEndpoint: WorkerSshEndpoint;
    installation: WorkerInstallationArtifact;
    resolveIdentity: WorkerSshIdentityResolver;
    signal: AbortSignal;
    assertCurrent?: () => void;
  }) => Promise<WorkerAdmissionHandshake>;
  resolveSshIdentity?: (params: {
    provider: WorkerProvider;
    leaseId: string;
    profile: WorkerProfile;
    keyRef: SecretRef;
    assertAuthorized: () => void;
  }) => Promise<WorkerSshIdentity>;
  ensureNodeWorkerBundle?: GatewayNodeWorkerBundleInstall;
  checkNodeRuntimeTarget?: (record: WorkerEnvironmentRecord, signal?: AbortSignal) => Promise<void>;
  prepareNodeBootstrap?: (record: WorkerEnvironmentRecord, signal?: AbortSignal) => Promise<string>;
  prepareNodeRuntime?: (
    record: WorkerEnvironmentRecord,
    bundle: Extract<WorkerInstallationArtifact, { install: "bundle" }>,
    signal?: AbortSignal,
  ) => Promise<WorkerNodeRuntimePreparation>;
  closeNodeRuntime?: (preparation: WorkerNodeRuntimePreparation) => void;
  prepareNodeArtifacts?: (
    profileSnapshot: WorkerProfile,
    signal?: AbortSignal,
    target?: NodeBootstrapTarget,
  ) => Promise<{ artifacts: WorkerPreparationArtifacts }>;
  registerPreparedWorkspace?: (params: {
    record: WorkerEnvironmentRecord;
    checkpointSnapshot?: import("./prepared-repository-checkpoint.js").PreparedRepositorySnapshot;
    deviceId: string;
    workspace: NonNullable<
      ReturnType<ReturnType<typeof createWorkerProjectPreparation>["getPreparedWorkspace"]>
    >;
    assertCurrent: () => void;
    signal?: AbortSignal;
    onDisconnect?: () => Promise<void>;
  }) => Promise<void>;
  bindPreparedWorkspace?: (params: {
    environmentId: string;
    ownerEpoch: number;
    sessionId: string;
    sessionKey: string;
    preparationKey: string;
    cacheKey: string;
    signal?: AbortSignal;
    assertCurrent: () => void;
  }) => Promise<NodeWorkerPreparedWorkspaceResult>;
  prepareNodeEnrollment?: (
    record: WorkerEnvironmentRecord,
    signal?: AbortSignal,
  ) => Promise<WorkerNodeEnrollment>;
  closeNodeEnrollment?: (enrollment: WorkerNodeEnrollment) => void;
  retireNodeEnrollment?: (record: WorkerEnvironmentRecord) => Promise<void>;
  projectNamespace?: string;
  placementStore?: WorkerSessionPlacementGate;
  providerCallTimeoutMs?: number;
  now?: () => number;
};

export type WorkerProviderLifecycleOptions = Omit<
  WorkerProviderLifecycleInputOptions,
  "prepareInstallation"
> & {
  prepareInstallation: (
    install: WorkerInstallationArtifact["install"],
    signal?: AbortSignal,
  ) => Promise<WorkerInstallationArtifact>;
  tunnelManager?: {
    stop(
      environmentId: string,
      ownerEpoch?: number,
      reason?: WorkerTunnelStopReason,
    ): Promise<void>;
  };
  credentialBroker: WorkerCredentialBroker;
  warn: (message: string) => void;
  callBootstrap: <T>(
    installation: WorkerInstallationArtifact,
    run: (signal: AbortSignal) => Promise<T>,
  ) => Promise<T>;
  callProvider: <T>(
    environmentId: string,
    operationName: string,
    run: () => Promise<T>,
    timeoutMs?: number,
    observationSignal?: AbortSignal,
  ) => Promise<T>;
  isStopping: () => boolean;
  move: (
    record: WorkerEnvironmentRecord,
    to: WorkerEnvironmentState,
    patch?: WorkerEnvironmentTransitionPatch,
    assertCurrent?: () => void,
  ) => Promise<WorkerEnvironmentRecord>;
  saveError: (record: WorkerEnvironmentRecord, error: unknown) => Promise<WorkerEnvironmentRecord>;
  withLock: <T>(environmentId: string, task: () => Promise<T>) => Promise<T>;
};
