import type { SchemaContract } from "../../packages/gateway-protocol/src/schema-contract.js";
import type {
  WorkerExecutionMode,
  WorkerMachineOption as ProtocolWorkerMachineOption,
  WorkerOperatingSystem as ProtocolWorkerOperatingSystem,
  WorkerEnvironmentStartStatus,
} from "../../packages/gateway-protocol/src/schema/environments.js";
import type { SecretRef } from "../config/types.secrets.js";
import type { ImageGenerationProvider } from "../image-generation/provider-types.js";
import type { MediaUnderstandingProvider } from "../media-understanding/provider-types.js";
import type { MusicGenerationProvider } from "../music-generation/provider-types.js";
import type { SpawnResult } from "../process/exec.js";
import type {
  RealtimeTranscriptionProviderConfiguredContext,
  RealtimeTranscriptionProviderResolveConfigContext,
  RealtimeTranscriptionSessionCreateRequest,
} from "../realtime-transcription/provider-contexts.js";
import type {
  RealtimeTranscriptionProviderConfig,
  RealtimeTranscriptionProviderId,
  RealtimeTranscriptionSession,
} from "../realtime-transcription/provider-types.js";
import type {
  RealtimeVoiceBrowserSessionCreateRequest,
  RealtimeVoiceBridgeCreateRequest,
  RealtimeVoiceProviderConfiguredContext,
  RealtimeVoiceProviderResolveConfigContext,
} from "../talk/provider-contexts.js";
import type {
  RealtimeVoiceBridge,
  RealtimeVoiceBrowserSession,
  RealtimeVoiceProviderCapabilities,
  RealtimeVoiceProviderConfig,
  RealtimeVoiceProviderId,
} from "../talk/provider-types.js";
import type { TranscriptSourceProvider as TranscriptsSourceProviderCapability } from "../transcripts/provider-types.js";
import type {
  SpeechDirectiveTokenParseContext,
  SpeechProviderConfiguredContext,
  SpeechProviderResolveConfigContext,
  SpeechProviderResolveTalkConfigContext,
  SpeechProviderResolveTalkOverridesContext,
  SpeechListVoicesRequest,
  SpeechProviderPrepareSynthesisContext,
  SpeechSynthesisRequest,
  SpeechSynthesisStreamRequest,
  SpeechTelephonySynthesisRequest,
} from "../tts/provider-types.js";
import type {
  SpeechDirectiveTokenParseResult,
  SpeechProviderConfig,
  SpeechProviderOverrides,
  SpeechProviderPreparedSynthesis,
  SpeechProviderId,
  SpeechVoiceOption,
  SpeechSynthesisResult,
  SpeechSynthesisStreamResult,
  SpeechTelephonySynthesisResult,
} from "../tts/tts-runtime-types.js";
import type { VideoGenerationProvider } from "../video-generation/provider-types.js";
import type { PluginJsonValue } from "./host-hook-json.js";
import type {
  WorkerRetentionObservation,
  WorkerRetentionOperation,
  WorkerRetentionPolicy,
} from "./worker-retention.types.js";

export type {
  WorkerRetentionObservation,
  WorkerRetentionOperation,
  WorkerRetentionPolicy,
} from "./worker-retention.types.js";

export type WorkerProfile = Readonly<Record<string, PluginJsonValue>>;

export type WorkerMachineOption = Readonly<SchemaContract<ProtocolWorkerMachineOption>>;

export type WorkerOperatingSystem = Readonly<SchemaContract<ProtocolWorkerOperatingSystem>>;

export type WorkerSshEndpoint = {
  host: string;
  port: number;
  fallbackPorts?: readonly number[];
  user: string;
  hostKey: string;
  keyRef: SecretRef;
};

export type WorkerSshIdentity =
  | { kind: "path"; path: string }
  | { kind: "material"; contents: string };

export type WorkerSshIdentityRequest = {
  assertCurrent?: () => void;
  leaseId: string;
  profile: WorkerProfile;
  keyRef: SecretRef;
};

export type WorkerDesktopApp =
  | {
      id: "browser";
      executablePath: string;
      args?: string[];
      cdpPort: number;
    }
  | { id: "terminal"; executablePath: string; args?: string[] };

export type WorkerDesktopEndpoint = {
  protocol: "rfb";
  port: number;
  passwordFilePath?: string;
  username?: string;
  allowsResize?: boolean;
  apps?: WorkerDesktopApp[];
};

export type { WorkerExecutionMode } from "../../packages/gateway-protocol/src/schema/environments.js";

export type WorkerNodeRuntimeIdentity = {
  nodeBootstrapSha256: string;
  executionMode: WorkerExecutionMode;
  workerBundleSha256?: string;
};

type WorkerNodeBootstrapAccess = {
  bootstrapTimeoutMs?: number;
  nodeBootstrap: {
    url: string;
    token: string;
    sha256: string;
    bytes: number;
    openclawVersion: string;
    install?: "bundle" | "npm";
    buildId?: string;
    manifestSha256?: string;
    enabledPluginIds: readonly string[];
    tlsFingerprint?: string;
    linuxToolchainSetup?: string;
    installLock?: {
      url: string;
      token: string;
      sha256: string;
      bytes: number;
      tlsFingerprint?: string;
    };
  };
  signal?: AbortSignal;
};

export type WorkerNodeRuntimePreparation = WorkerNodeBootstrapAccess & {
  workerBundle: {
    url: string;
    token: string;
    sha256: string;
    bytes: number;
    tlsFingerprint?: string;
    packageRelativePath: string;
  };
};

export type WorkerNodeEnrollment = WorkerNodeBootstrapAccess & {
  openclawVersion: string;
  displayName: string;
  waitForDeviceId: () => Promise<string>;
  workerCodex?: {
    configToml: string;
    helperScript: string;
    helperPath: string;
    configVersion: string;
  };
} & (
    | { mode: "connect"; setupCode: string; setupId: string }
    | { mode: "resume"; deviceId: string }
  );

export type WorkerResourceReceipt = {
  version: 1;
  leaseId: string;
  identity: Record<string, string>;
};

export type WorkerLease = {
  leaseId: string;
  resourceReceipt?: WorkerResourceReceipt;
  sharedHost?: boolean;
  desktop?: WorkerDesktopEndpoint;
} & ({ ssh: WorkerSshEndpoint; node?: never } | { node: { deviceId: string }; ssh?: never });

export type WorkerLeaseStatus = {
  resourceReceipt?: WorkerResourceReceipt;
  retention?: WorkerRetentionObservation;
} & (
  | {
      status: "active";
      sharedHost?: boolean;
    }
  | { status: "dormant" }
  | { status: "destroyed" }
  | { status: "unknown" }
);

class WorkerProvisionCleanupError extends AggregateError {
  readonly code = "cleanup_indeterminate";
  readonly leaseId: string;

  constructor(
    leaseId: string,
    readonly provisionError: unknown,
    readonly cleanupError: unknown,
  ) {
    super(
      [provisionError, cleanupError],
      "Worker provision failed after allocation and cleanup is indeterminate",
      { cause: provisionError },
    );
    this.name = "WorkerProvisionCleanupError";
    this.leaseId = leaseId.trim();
    if (!this.leaseId) {
      throw new TypeError("Worker provision cleanup lease id must be non-empty");
    }
  }
}

class WorkerProvisionCleanupCompleteError extends Error {
  readonly code = "cleanup_complete";
  readonly leaseId: string;

  constructor(
    leaseId: string,
    readonly provisionError: unknown,
  ) {
    super(provisionError instanceof Error ? provisionError.message : String(provisionError), {
      cause: provisionError,
    });
    this.name = "WorkerProvisionCleanupCompleteError";
    this.leaseId = leaseId.trim();
    if (!this.leaseId) {
      throw new TypeError("Worker provision cleanup lease id must be non-empty");
    }
  }
}

export class WorkerProviderError extends Error {
  readonly code = "invalid_profile";

  constructor(message: string) {
    super(message);
    this.name = "WorkerProviderError";
  }

  static cleanupComplete(
    leaseId: string,
    provisionError: unknown,
  ): WorkerProvisionCleanupCompleteError {
    return new WorkerProvisionCleanupCompleteError(leaseId, provisionError);
  }

  static isCleanupComplete(error: unknown): error is WorkerProvisionCleanupCompleteError {
    return error instanceof WorkerProvisionCleanupCompleteError;
  }

  static cleanupIndeterminate(
    leaseId: string,
    provisionError: unknown,
    cleanupError: unknown,
  ): WorkerProvisionCleanupError {
    return new WorkerProvisionCleanupError(leaseId, provisionError, cleanupError);
  }

  static isCleanupIndeterminate(error: unknown): error is WorkerProvisionCleanupError {
    return error instanceof WorkerProvisionCleanupError;
  }
}

export type WorkerRecipePreparation = {
  source: "devcontainer" | "script" | "detected" | "none";
  ignoredPropertiesNote?: string;
  note?: string;
  phaseDurationsMs?: {
    retainedGit?: number;
    retainedManifest?: number;
    inspection?: number;
    seedPreparation?: number;
    seedTransfer?: number;
    seedVerification?: number;
    seedCheckout?: number;
    seedManifest?: number;
    gitUpdate?: number;
    toolchainPreparation?: number;
    preparedManifest?: number;
    onCreate?: number;
    updateContent?: number;
    detectedInstall?: number;
  };
  failure?: { reason: string; outputTail?: string };
};

export type WorkerProvider = {
  id: string;
  supportsResourceReceipts?: true;
  resolveDisplayId?: (profile: WorkerProfile) => string | undefined;
  resolveExecMemoryBoundary?: (profile: WorkerProfile) => "sandbox" | undefined;
  allowsDesktopResize?: boolean;
  listMachineOptions?: (profile: WorkerProfile) => Promise<readonly WorkerMachineOption[]>;
  listOperatingSystems?: (profile: WorkerProfile) => Promise<readonly WorkerOperatingSystem[]>;
  supportedExecutionModes?:
    | readonly [WorkerExecutionMode]
    | readonly ["worker-turn", "remote-exec"];
  provisionBeforeInstallation?: boolean;
  requiresNodeEnrollment?: boolean;
  resolveNodeRuntimeTarget?: (
    profile: WorkerProfile,
    machineClass?: string,
    os?: string,
  ) => { platform: string; arch?: string } | undefined;
  supportsProjectPreparation?: (
    profile: WorkerProfile,
    machineClass?: string,
    os?: string,
  ) => boolean;
  resolvePreparationTarget?: (
    profile: WorkerProfile,
    machineClass?: string,
    os?: string,
  ) =>
    | {
        machineClass: string;
        platform: string;
        arch?: string;
        profileKey?: string;
      }
    | undefined;
  resolvePreparedIdleTimeoutMs?: (profile: WorkerProfile) => number | undefined;
  notePreparedDemand?: (
    lease: { leaseId: string; profile: WorkerProfile },
    demand: { preparationKey: string; demandAtMs: number },
  ) => Promise<void>;
  resolveAllocation: (
    profile: WorkerProfile,
    operationId: string,
  ) => Promise<{ leaseId: string; sharedHost: boolean }>;
  provision: (
    profile: WorkerProfile,
    operationId: string,
    options?: {
      profileId?: string;
      reportStartStatus?: (status: WorkerEnvironmentStartStatus) => void;
      signal?: AbortSignal;
      assertCurrent?: () => void;
      resourceReceipt?: WorkerResourceReceipt;
      retention?: WorkerRetentionPolicy;
      recordResourceReceipt?: (receipt: WorkerResourceReceipt) => Promise<void>;
      executionMode?: WorkerExecutionMode;
      machineClass?: string;
      os?: string;
      nodeRuntimeIdentity?: WorkerNodeRuntimeIdentity;
      nodeBootstrapTimeoutMs?: number;
      prepareNodeRuntime?: () => Promise<WorkerNodeRuntimePreparation>;
      beginNodeEnrollment?: () => Promise<WorkerNodeEnrollment>;
      project?: {
        key: string;
        baseCommit: string;
        label?: string;
        root?: string;
        preparation?: {
          key: string;
          cacheKey: string;
          purpose: "session" | "reserve";
          demandAtMs: number;
        };
        secretNames?: readonly string[];
        signal: AbortSignal;
        assertCurrent: () => void;
        inspectPreparedWorkspace?: (transport: {
          runScript: (script: string, signal: AbortSignal) => Promise<string>;
          recordRecipePreparation?: (value: WorkerRecipePreparation) => Promise<void>;
        }) => Promise<boolean | void>;
        prepare: (transport: {
          runScript: (script: string, signal: AbortSignal) => Promise<string>;
          runScriptWithBudget?: (
            createScript: (timeoutMs: number, setupEnv?: Record<string, string>) => string,
            signal: AbortSignal,
          ) => Promise<string>;
          upload: (localPath: string, remotePath: string, signal: AbortSignal) => Promise<void>;
          recordRecipePreparation?: (value: WorkerRecipePreparation) => Promise<void>;
        }) => Promise<{
          seedKey: string;
          cacheHit: boolean;
          captureRequired?: true;
          captureSkipped?: string;
          recipePreparation?: WorkerRecipePreparation;
          preparedWorkspace?: {
            preparationKey: string;
            cacheKey: string;
            workspaceDir: string;
            homeDir: string;
            sourceManifestRef: string;
            preparedManifestRef: string;
          };
        }>;
      };
    },
  ) => Promise<WorkerLease>;
  refreshPreparedProject?: (
    lease: { leaseId: string; profile: WorkerProfile },
    project: NonNullable<NonNullable<Parameters<WorkerProvider["provision"]>[2]>["project"]>,
  ) => Promise<void>;
  runSetupCommand?: (
    lease: { leaseId: string; profile: WorkerProfile },
    command: {
      createScript: (setupEnv?: Record<string, string>) => string;
      workspaceDir: string;
      homeDir: string;
      timeoutMs: number;
      assertCurrent: () => void;
      signal?: AbortSignal;
    },
  ) => Promise<SpawnResult | undefined>;
  resumeNode?: (request: {
    leaseId: string;
    profile: WorkerProfile;
    deviceId: string;
    nodeBootstrapSha256: string;
    openclawVersion: string;
    platform: string;
    signal: AbortSignal;
    assertCurrent: () => void;
  }) => Promise<void>;
  prepareProvision?: (
    ...args: Parameters<WorkerProvider["provision"]>
  ) => Promise<() => Promise<WorkerLease>>;
  resolveProvisionTimeoutMs?: (
    profile: WorkerProfile,
    options?: { nodeBootstrapTimeoutMs?: number },
  ) => number;
  inspect: (lease: {
    leaseId: string;
    profile: WorkerProfile;
    resourceReceipt?: WorkerResourceReceipt;
    retention?: WorkerRetentionPolicy;
    signal?: AbortSignal;
  }) => Promise<WorkerLeaseStatus>;
  setRetainedState?: (
    lease: Parameters<WorkerProvider["inspect"]>[0] & {
      resourceReceipt: WorkerResourceReceipt;
      retention: WorkerRetentionPolicy;
      operation: WorkerRetentionOperation;
      assertCurrent: () => void;
    },
  ) => Promise<WorkerRetentionObservation>;
  resolveSshIdentity?: (request: WorkerSshIdentityRequest) => Promise<WorkerSshIdentity>;
  renew?: (leaseId: string) => Promise<void>;
  maintain?: (context: {
    profiles: readonly WorkerProfile[];
    signal: AbortSignal;
    assertCurrent: () => void;
  }) => Promise<void>;
  resolvePreparedRepositorySnapshot?: (
    leaseId: string,
    baseCommit: string,
  ) => Promise<string | undefined>;
  listPreparedRepositorySnapshots?: () => Promise<string[]>;
  supportsCleanupAcceptance?: true;
  destroy: (lease: {
    leaseId: string;
    profile: WorkerProfile;
    resourceReceipt?: WorkerResourceReceipt;
    retention?: WorkerRetentionPolicy;
    assertCurrent?: () => void;
    signal?: AbortSignal;
    onCleanupAccepted?: () => void;
  }) => Promise<void>;
  resolveDestroyTimeoutMs?: (profile: WorkerProfile) => number;
};

export type SpeechProviderPlugin = {
  id: SpeechProviderId;
  label: string;
  aliases?: string[];
  autoSelectOrder?: number;
  defaultTimeoutMs?: number;
  defaultModel?: string;
  models?: readonly string[];
  voices?: readonly string[];
  resolveConfig?: (ctx: SpeechProviderResolveConfigContext) => SpeechProviderConfig;
  resolveModelOverride?: (overrides: SpeechProviderOverrides | undefined) => string | undefined;
  parseDirectiveToken?: (ctx: SpeechDirectiveTokenParseContext) => SpeechDirectiveTokenParseResult;
  resolveTalkConfig?: (ctx: SpeechProviderResolveTalkConfigContext) => SpeechProviderConfig;
  resolveTalkOverrides?: (
    ctx: SpeechProviderResolveTalkOverridesContext,
  ) => SpeechProviderConfig | undefined;
  prepareSynthesis?: (
    ctx: SpeechProviderPrepareSynthesisContext,
  ) =>
    | SpeechProviderPreparedSynthesis
    | undefined
    | Promise<SpeechProviderPreparedSynthesis | undefined>;
  /** @deprecated Use isConfiguredAsync. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  isConfigured: (ctx: SpeechProviderConfiguredContext) => boolean;
  isConfiguredAsync?: (ctx: SpeechProviderConfiguredContext) => Promise<boolean>;
  synthesize: (req: SpeechSynthesisRequest) => Promise<SpeechSynthesisResult>;
  streamSynthesize?: (req: SpeechSynthesisStreamRequest) => Promise<SpeechSynthesisStreamResult>;
  synthesizeTelephony?: (
    req: SpeechTelephonySynthesisRequest,
  ) => Promise<SpeechTelephonySynthesisResult>;
  listVoices?: (req: SpeechListVoicesRequest) => Promise<SpeechVoiceOption[]>;
};

export type RealtimeTranscriptionProviderPlugin = {
  id: RealtimeTranscriptionProviderId;
  label: string;
  local?: boolean;
  apiKeyRequired?: true;
  aliases?: string[];
  defaultModel?: string;
  models?: readonly string[];
  autoSelectOrder?: number;
  resolveConfig?: (
    ctx: RealtimeTranscriptionProviderResolveConfigContext,
  ) => RealtimeTranscriptionProviderConfig;
  /** @deprecated Use isConfiguredAsync. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  isConfigured: (ctx: RealtimeTranscriptionProviderConfiguredContext) => boolean;
  isConfiguredAsync?: (ctx: RealtimeTranscriptionProviderConfiguredContext) => Promise<boolean>;
  createSession: (req: RealtimeTranscriptionSessionCreateRequest) => RealtimeTranscriptionSession;
};

export type TranscriptSourceProvider = TranscriptsSourceProviderCapability;

export type RealtimeVoiceProviderPlugin = {
  id: RealtimeVoiceProviderId;
  label: string;
  aliases?: string[];
  defaultModel?: string;
  models?: readonly string[];
  voices?: readonly string[];
  autoSelectOrder?: number;
  capabilities?: RealtimeVoiceProviderCapabilities;
  /** @deprecated Use resolveConfigAsync when config resolution needs credentials. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  resolveConfig?: (ctx: RealtimeVoiceProviderResolveConfigContext) => RealtimeVoiceProviderConfig;
  resolveConfigAsync?: (
    ctx: RealtimeVoiceProviderResolveConfigContext,
  ) => Promise<RealtimeVoiceProviderConfig>;
  /** @deprecated Use isConfiguredAsync. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  isConfigured: (ctx: RealtimeVoiceProviderConfiguredContext) => boolean;
  isConfiguredAsync?: (ctx: RealtimeVoiceProviderConfiguredContext) => Promise<boolean>;
  createBridge: (req: RealtimeVoiceBridgeCreateRequest) => RealtimeVoiceBridge;
  createBrowserSession?: (
    req: RealtimeVoiceBrowserSessionCreateRequest,
  ) => Promise<RealtimeVoiceBrowserSession>;
};

export type MediaUnderstandingProviderPlugin = MediaUnderstandingProvider;
export type ImageGenerationProviderPlugin = ImageGenerationProvider;
export type VideoGenerationProviderPlugin = VideoGenerationProvider;
export type MusicGenerationProviderPlugin = MusicGenerationProvider;
