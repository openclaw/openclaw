#!/usr/bin/env -S node --import tsx

/**
 * Verifies that public plugin-sdk subpaths are present in the compiled dist output.
 *
 * Run after the package build to catch missing exports or leaked repo-only type aliases
 * before release.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { reportLimitViolations } from "./lib/check-limits.mts";
import { resolveRepoToolBinPath } from "./lib/local-check-runtime.mts";
import { createNativeTypeScriptParser } from "./lib/native-typescript.mts";
import {
  MAX_PUBLIC_PLUGIN_SDK_DECLARATION_BYTES,
  PLUGIN_SDK_DECLARATION_OUTPUT_VARIANCE_BYTES,
  evaluatePluginSdkDeclarationBudget,
  isPrivateQaPluginSdkBuild,
} from "./lib/plugin-sdk-declaration-budget.mts";
import { publicPluginSdkEntrypoints, publicPluginSdkSubpaths } from "./lib/plugin-sdk-entries.mts";
import { findUndeclaredBundlerHelperDtsExports } from "./lib/sanitize-bundler-helper-dts-exports.mts";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const tsgoPath = resolveRepoToolBinPath("tsgo", { cwd: repoRoot });
const forbiddenPublicDeclarationSpecifiers = ["@openclaw/llm-core"];
const FORBIDDEN_PUBLIC_PROTOCOL_REGISTRY_RE = /\bdeclare\s+const\s+ProtocolSchemas(?:\$\d+)?\b/u;
const RELATIVE_DECLARATION_SPECIFIER_RE = /\b(?:from|import)\s*(?:\(\s*)?["']([^"']+)["']/gu;
const requiredSubpathExports: Record<string, string[]> = {
  "reply-payload": ["isHostNoticePayload"],
  "diagnostic-flags": ["isDiagnosticFlagEnabled"],
  "diagnostic-runtime": ["areDiagnosticsEnabledForProcess", "createSubsystemLogger"],
  "secret-input-runtime": [
    "assertPluginCapabilitySecretAvailable",
    "coerceSecretRef",
    "hasConfiguredSecretInput",
    "isSecretRef",
    "normalizeResolvedSecretInputString",
    "normalizeSecretInputString",
    "resolveSecretInputString",
  ],
};

// These private runtime facades have declarations only in the private-QA profile.
// Do not require their types from ordinary public-package builds.
const privateRuntimeConsumers = isPrivateQaPluginSdkBuild(process.env)
  ? `import { SessionManager, type SessionEntry } from "openclaw/plugin-sdk/agent-sessions";
import type { drainPendingDeliveries } from "openclaw/plugin-sdk/delivery-queue-runtime";

type RecoveryDeliver = NonNullable<Parameters<typeof drainPendingDeliveries>[0]["deliver"]>;
type RecoveryParams = Parameters<RecoveryDeliver>[0];
type RecoveryContextIsPrivate = RequireNever<Extract<keyof RecoveryParams, PrivateQueueContextKeys>>;

// Private facade declarations must preserve callable access to persist.
declare const sessionManager: SessionManager;
declare const sessionEntry: SessionEntry;
sessionManager.persist(sessionEntry);
sessionManager.persist(sessionEntry, {});
// @ts-expect-error Persist still requires a complete session entry.
sessionManager.persist({});`
  : "";

let missing = 0;

{
  const tempRoot = mkdtempSync(join(tmpdir(), "openclaw-plugin-sdk-consumer-"));
  const consumerRoot = join(tempRoot, "consumer");
  try {
    mkdirSync(consumerRoot, { recursive: true });
    writeFileSync(
      join(consumerRoot, "index.ts"),
      `import { buildChannelConfigSchema, DmPolicySchema } from "openclaw/plugin-sdk/channel-config-schema";
import { defineChannelPluginEntry } from "openclaw/plugin-sdk/core";
import { resolveThinkingDefault } from "openclaw/plugin-sdk/agent-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { AgentHarnessV3 as PublicHarnessV3 } from "openclaw/plugin-sdk/agent-harness";
import type {
  AgentHarness,
  AgentHarnessV2,
  AgentHarnessV3,
  AgentHarnessAttemptParams as HarnessAttempt,
  AgentHarnessAttemptParamsV2 as HarnessAttemptV2,
  AgentHarnessAttemptParamsV3 as HarnessAttemptV3,
  EmbeddedRunAttemptParams as EmbeddedAttempt,
  EmbeddedRunAttemptParamsV2 as EmbeddedAttemptV2,
  EmbeddedRunAttemptParamsV3 as EmbeddedAttemptV3,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import type {
  EmbeddingBatchChunk,
  EmbeddingBatchOptions,
  EmbeddingProviderBatchRuntime,
} from "openclaw/plugin-sdk/embedding-provider-runtime-contract";
import { defineToolPlugin } from "openclaw/plugin-sdk/tool-plugin";
import type {
  ProviderPlugin,
  ProviderModelProfileClassesContext,
  ProviderModelProfileExtraParamsContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { identityEntryAuthenticationClassifier, meetsIdentifierAuthentication } from "openclaw/plugin-sdk/channel-ingress-runtime";
import type {
  ChannelIngressIdentitySubjectInput,
  IdentifierAuthentication,
} from "openclaw/plugin-sdk/channel-ingress-runtime";
// @ts-expect-error Host admission evidence is intentionally private to core.
import type { ChannelAdmissionEvidence } from "openclaw/plugin-sdk/channel-ingress-runtime";
// @ts-expect-error Plugins cannot mint host admission evidence.
import { prepareHostChannelContextAdmissionEvidence } from "openclaw/plugin-sdk/channel-ingress-runtime";
// @ts-expect-error Plugins cannot register host evidence owners.
import { registerChannelAdmissionEvidenceOwner } from "openclaw/plugin-sdk/channel-ingress-runtime";
import { createPluginRuntimeStore, type PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import type { buildModelsProviderData, buildPreparedModelsProviderData, ModelsProviderData } from "openclaw/plugin-sdk/models-provider-runtime";
import type { ClientRequestArgs } from "node:http";
import type { ClientOptions as PublishedClientOptions, WebSocket as PublishedWebSocket } from "ws";
import { WebSocket, type ClientOptions } from "openclaw/plugin-sdk/websocket-runtime";
import { z } from "zod";
${privateRuntimeConsumers}

// Installed declarations must expose both optional hooks with their public contexts.
type ProfilePolicy = Pick<ProviderPlugin, "resolveModelProfileClasses" | "prepareModelProfileExtraParams">;
const noProfilePolicy: ProfilePolicy = {};
const profilePolicy: ProfilePolicy = {
  resolveModelProfileClasses: (ctx: ProviderModelProfileClassesContext) => ctx.classes,
  prepareModelProfileExtraParams: (ctx: ProviderModelProfileExtraParamsContext) => ({ ...ctx.extraParams }),
};
void noProfilePolicy;
void profilePolicy;

type RequireNever<T extends never> = T;
type RequireTrue<T extends true> = T;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends
  (<T>() => T extends B ? 1 : 2) ? true : false;
// Registration accepts both released contracts without changing either input shape.
type RegistrationInput = Parameters<OpenClawPluginApi["registerAgentHarness"]>[0];
type LegacyRegistration = (AgentHarness | AgentHarnessV2) & { attemptContractVersion?: never };
type RegistrationVersions = RequireTrue<Equal<RegistrationInput, LegacyRegistration | AgentHarnessV3>>;
type RequiredThinking<T extends { thinkLevel?: unknown }> = Equal<Pick<T, "thinkLevel">, { thinkLevel: T["thinkLevel"] }>;
type HarnessThinkingRequired = RequireTrue<RequiredThinking<HarnessAttempt>>;
type HarnessV2ThinkingRequired = RequireTrue<RequiredThinking<HarnessAttemptV2>>;
type EmbeddedThinkingRequired = RequireTrue<RequiredThinking<EmbeddedAttempt>>;
type EmbeddedV2ThinkingRequired = RequireTrue<RequiredThinking<EmbeddedAttemptV2>>;
type HarnessThinkingDefined = RequireTrue<Equal<Extract<HarnessAttempt["thinkLevel"], undefined>, never>>;
type HarnessV2ThinkingDefined = RequireTrue<Equal<Extract<HarnessAttemptV2["thinkLevel"], undefined>, never>>;
type EmbeddedThinkingDefined = RequireTrue<Equal<Extract<EmbeddedAttempt["thinkLevel"], undefined>, never>>;
type EmbeddedV2ThinkingDefined = RequireTrue<Equal<Extract<EmbeddedAttemptV2["thinkLevel"], undefined>, never>>;
type LegacyHostOptional = RequireTrue<Equal<{} extends Pick<HarnessAttempt, "hostCapabilities"> ? true : false, true>>;
type V2HostRequired = RequireTrue<Equal<{} extends Pick<HarnessAttemptV2, "hostCapabilities"> ? true : false, false>>;
declare const pluginApi: OpenClawPluginApi;
declare const legacyHarness: AgentHarness;
declare const currentHarness: AgentHarnessV2;
pluginApi.registerAgentHarness(legacyHarness);
pluginApi.registerAgentHarness(currentHarness);

// Unannotated inline callbacks retain the legacy context, not any or a union.
pluginApi.registerAgentHarness({
  id: "inline-harness-type-check",
  label: "Inline harness type check",
  supports: () => ({ supported: true }),
  runAttempt: async (params) => {
    type InferredAttempt = RequireTrue<Equal<typeof params, HarnessAttempt>>;
    // @ts-expect-error Unrecognized fields must not be accepted through any.
    params.unknownAttemptField;
    // @ts-expect-error Thinking remains the declared finite level union.
    params.thinkLevel = "unknown-thinking-level";
    return legacyHarness.runAttempt(params);
  },
  classify: (_result, params) => {
    type InferredClassification = RequireTrue<Equal<typeof params, HarnessAttempt>>;
    // @ts-expect-error Classification retains the legacy attempt shape.
    params.unknownClassificationField;
    return undefined;
  },
  finalizeSettledTurn: async (params) => {
    type LegacyFinalization = Parameters<NonNullable<AgentHarness["finalizeSettledTurn"]>>[0];
    type InferredFinalization = RequireTrue<Equal<typeof params, LegacyFinalization>>;
    // @ts-expect-error Finalization retains the declared attempt shape.
    params.attempt.unknownFinalizationField;
    return Promise.reject(new Error("compile-only finalization callback"));
  },
  runSideQuestion: async (params) => {
    type LegacySideQuestion = Parameters<NonNullable<AgentHarness["runSideQuestion"]>>[0];
    type InferredSideQuestion = RequireTrue<Equal<typeof params, LegacySideQuestion>>;
    // @ts-expect-error Side questions retain their declared shape.
    params.unknownSideQuestionField;
    return { text: "compile-only side question" };
  },
});

// V3 preserves native omission across each coupled callback.
type Native<T> = Extract<T, { expectedSessionRuntimeOwnership: { model: "native"; auth: "native" } }>;
type HostH3 = RequireTrue<Equal<Exclude<HarnessAttemptV3, Native<HarnessAttemptV3>>, HarnessAttemptV2>>;
type HostE3 = RequireTrue<Equal<Exclude<EmbeddedAttemptV3, Native<EmbeddedAttemptV3>>, EmbeddedAttemptV2>>;
type NativeH3 = RequireTrue<Equal<Pick<Native<HarnessAttemptV3>, "thinkLevel">, { thinkLevel?: HarnessAttemptV2["thinkLevel"] }>>;
type NativeE3 = RequireTrue<Equal<Pick<Native<EmbeddedAttemptV3>, "thinkLevel">, { thinkLevel?: EmbeddedAttemptV2["thinkLevel"] }>>;
type NativeOwnership = RequireTrue<Equal<Native<HarnessAttemptV3>["expectedSessionRuntimeOwnership"], NonNullable<HarnessAttemptV2["expectedSessionRuntimeOwnership"]> & { model: "native"; auth: "native" }>>;
type V3Version = RequireTrue<Equal<AgentHarnessV3["attemptContractVersion"], 3>>;
type V3Facade = RequireTrue<Equal<AgentHarnessV3, PublicHarnessV3>>;
type V3Run = RequireTrue<Equal<Parameters<AgentHarnessV3["runAttempt"]>[0], HarnessAttemptV3>>;
type V3Classify = RequireTrue<Equal<Parameters<NonNullable<AgentHarnessV3["classify"]>>[1], HarnessAttemptV3>>;
type V3Final = Parameters<NonNullable<AgentHarnessV3["finalizeSettledTurn"]>>[0]["attempt"];
type NativeFinal = RequireTrue<Equal<Pick<Native<V3Final>, "thinkLevel">, { thinkLevel?: HarnessAttemptV2["thinkLevel"] }>>;
type FinalAuthority = RequireTrue<Equal<V3Final["hostCapabilities"], undefined>>;
type V3Authority = RequireTrue<Equal<{} extends Pick<HarnessAttemptV3, "hostCapabilities"> ? true : false, false>>;
declare const harnessV3: AgentHarnessV3;
pluginApi.registerAgentHarness(harnessV3);
const markedLegacyRun = { ...harnessV3, runAttempt: currentHarness.runAttempt };
const markedLegacyClassify = { ...harnessV3, classify: currentHarness.classify };
const markedLegacyFinalize = { ...harnessV3, finalizeSettledTurn: currentHarness.finalizeSettledTurn };
const markedLegacyV2 = { ...currentHarness, attemptContractVersion: harnessV3.attemptContractVersion };
// @ts-expect-error A predeclared marker cannot route narrow run callbacks through a legacy arm.
pluginApi.registerAgentHarness(markedLegacyRun);
// @ts-expect-error A marked classifier must accept the complete V3 attempt contract.
pluginApi.registerAgentHarness(markedLegacyClassify);
// @ts-expect-error A marked finalizer must accept native omission after projection.
pluginApi.registerAgentHarness(markedLegacyFinalize);
// @ts-expect-error Adding the marker to an otherwise valid V2 implementation is not V3 opt-in.
pluginApi.registerAgentHarness(markedLegacyV2);
// The version marker must contextually type actual inline public callbacks.
pluginApi.registerAgentHarness({
  id: "inline-v3-harness-type-check",
  label: "Inline V3 harness type check",
  attemptContractVersion: 3,
  supports: () => ({ supported: true }),
  runAttempt: async (params) => {
    type InferredAttempt = RequireTrue<Equal<typeof params, HarnessAttemptV3>>;
    // @ts-expect-error An unknown property cannot be hidden by an any context.
    params.unknownNativeAttemptField;
    // @ts-expect-error Native requests retain the finite thinking-level contract.
    params.thinkLevel = "unknown-thinking-level";
    return harnessV3.runAttempt(params);
  },
  classify: (_result, params) => {
    type InferredClassification = RequireTrue<Equal<typeof params, HarnessAttemptV3>>;
    // @ts-expect-error Classification shares the exact native-aware attempt shape.
    params.unknownNativeClassificationField;
    return undefined;
  },
  finalizeSettledTurn: async (params) => {
    type InferredFinalization = RequireTrue<Equal<typeof params, Parameters<NonNullable<AgentHarnessV3["finalizeSettledTurn"]>>[0]>>;
    // @ts-expect-error Finalization never receives live host capabilities.
    params.attempt.hostCapabilities.assertActive();
    return Promise.reject(new Error("compile-only V3 finalization callback"));
  },
  runSideQuestion: async (params) => {
    type InferredSideQuestion = RequireTrue<Equal<typeof params, Parameters<NonNullable<AgentHarnessV2["runSideQuestion"]>>[0]>>;
    // @ts-expect-error V3 does not widen the side-question contract.
    params.unknownNativeSideQuestionField;
    return { text: "compile-only V3 side question" };
  },
});
declare const nativeAttempt: Native<HarnessAttemptV3>;
declare const nativeWithoutThinking: Omit<Native<HarnessAttemptV3>, "thinkLevel">;
const validNativeAttempt: HarnessAttemptV3 = nativeWithoutThinking;
declare const hostWithoutThinking: Omit<HarnessAttemptV2, "thinkLevel">;
type V2Final = Parameters<NonNullable<AgentHarnessV2["finalizeSettledTurn"]>>[0]["attempt"];
declare const hostFinal: V2Final;
const validHostFinal: V3Final = hostFinal;
declare const hostFinalWithoutThinking: Omit<V2Final, "thinkLevel">;
// @ts-expect-error A native omission cannot enter the legacy required-level contract.
const badLegacyAttempt: HarnessAttemptV2 = nativeAttempt;
// @ts-expect-error Host-auth attempts still require a resolved level.
const badHostAttempt: HarnessAttemptV3 = hostWithoutThinking;
// @ts-expect-error Host finalization must also retain its resolved level.
const badHostFinal: V3Final = hostFinalWithoutThinking;
const badRunHarness: AgentHarnessV3 = {
  ...harnessV3,
  // @ts-expect-error V3 callbacks must accept native omission, not only V2 inputs.
  runAttempt: currentHarness.runAttempt,
};
const badClassifyHarness: AgentHarnessV3 = {
  ...harnessV3,
  // @ts-expect-error Classifiers share the same native-aware input contract.
  classify: currentHarness.classify,
};
const badFinalizeHarness: AgentHarnessV3 = {
  ...harnessV3,
  // @ts-expect-error Finalizers share native omission after authority projection.
  finalizeSettledTurn: currentHarness.finalizeSettledTurn,
};
void validNativeAttempt; void validHostFinal; void badLegacyAttempt; void badHostAttempt; void badHostFinal;
void badRunHarness; void badClassifyHarness; void badFinalizeHarness;

type PrivateQueueContextKeys =
  | "conversationDeliveryTarget"
  | "deliveryQueueStateContext"
  | "databaseAgentId"
  | "supervisorMode"
  | "env";
// A plugin can index the protected session writer through the public runtime.
type RunParams = Parameters<PluginRuntime["agent"]["runEmbeddedAgent"]>[0];
type Manager = NonNullable<RunParams["sessionManager"]>;
type Admission = Parameters<Manager["persistWorkerRecord"]>[2];
type Actor = Extract<Admission, { actor: unknown }>["actor"];
type Outcome = Awaited<ReturnType<Actor["appendTranscriptEvent"]>>;
type Append = NonNullable<Extract<Outcome, { kind: "committed" }>["receipt"]["transcript"]["append"]>;
type Reload = NonNullable<Extract<Append, { kind: "metadata" }>["value"]["reload"]>;
type WorkerNode = NonNullable<Extract<Reload, { ok: false }>["error"]>["nodes"][number];
type StandaloneTag = "state-admission-pending" | "state-offline-maintenance" | "ownership-metadata"
  | "state-owner-contention" | "auth-profile-store-unreadable" | "mcp-oauth-corruption"
  | "sandbox-state-owner-required" | "state-maintenance-scope" | "session-worktree-owner-mismatch";
type MissingTag = { [K in StandaloneTag]: Extract<WorkerNode, { type: K }> extends never ? K : never }[StandaloneTag];
type AllTagsExtractable = RequireNever<MissingTag>;
declare const workerNode: WorkerNode;
const holderPid: number | undefined = workerNode.holderPid;
if (workerNode.type === "state-admission-pending") {
  const narrowedPid: number | undefined = workerNode.holderPid;
  void narrowedPid;
}
void holderPid;
if ("localHolder" in workerNode) {
  const tag: "state-offline-maintenance" = workerNode.type;
  void tag;
}
if ("refusal" in workerNode) {
  const tag: "session-transcript-writer-claim-rebound" = workerNode.type;
  void tag;
}
if ("blockedByRun" in workerNode) {
  const tag: "worktree-removal-contention" = workerNode.type;
  void tag;
}
if ("blobCode" in workerNode) {
  const tag: "plugin-blob" = workerNode.type;
  void tag;
}
if ("libraryCode" in workerNode) {
  const tag: "skill-library" = workerNode.type;
  void tag;
}
if ("currentRevision" in workerNode) {
  const tag: "skill-library" = workerNode.type;
  void tag;
}

type SendParams = Parameters<typeof sendDurableMessageBatch>[0];
type BatchObserverRemainsPrivate = RequireNever<Extract<keyof SendParams, "onDeliveryBatch">>;
type KeysOfUnion<T> = T extends unknown ? keyof T : never;
// Database context stays private even when public aliases derive from core types.
type SendContextIsPrivate = RequireNever<Extract<keyof SendParams, PrivateQueueContextKeys>>;
type CompletionContextIsPrivate = RequireNever<
  Extract<KeysOfUnion<NonNullable<SendParams["deliveryCompletion"]>>, PrivateQueueContextKeys>
>;
type QueueOwner = NonNullable<SendParams["deliveryQueueOwner"]>;
type FailureRecorder = Parameters<QueueOwner["fail"]>[0];
type FailureRecorderArgsUnchanged = RequireTrue<Equal<Parameters<FailureRecorder>, [
  id: string,
  error: string,
  stateDir?: string,
  expectedPlatformSendAttemptId?: string | null,
]>>;
type AckOptionsUnchanged = RequireTrue<Equal<NonNullable<Parameters<QueueOwner["ack"]>[0]>, {
  retainSpoolArtifacts?: boolean;
  suppressCompletionReceipt?: boolean;
  expectedPlatformSendAttemptId?: string | null;
}>>;

// The shipped thinking resolver accepts named catalog rows and public resolver options.
type ThinkingDefaultParams = Parameters<typeof resolveThinkingDefault>[0];
type ThinkingDefaultCatalogNameUnchanged = RequireTrue<
  Equal<NonNullable<ThinkingDefaultParams["catalog"]>[number]["name"], string>
>;
type PreparedThinkingProfileIsPrivate = RequireNever<
  Extract<keyof ThinkingDefaultParams, "preparedModelProfile">
>;
resolveThinkingDefault({
  cfg: {},
  provider: "fixture-provider",
  model: "fixture-model",
  catalog: [{
    provider: "fixture-provider",
    id: "fixture-model",
    name: "Fixture Model",
    reasoning: true,
  }],
  agentId: "fixture-agent",
  agentRuntime: "openclaw",
  withoutAgentThinkingDefault: true,
  providerPolicySource: "active",
  catalogResolver: ({ provider, model }) => provider && model ? { provider, id: model } : undefined,
});

// Compile-only consumers retain the WebSocket contract shipped in v2026.9.6.
type WebSocketOptionsUnchanged = RequireTrue<Equal<ClientOptions, PublishedClientOptions>>;
type WebSocketConstructorUnchanged = RequireTrue<Equal<typeof WebSocket, typeof PublishedWebSocket>>;
const legacyWebSocketOptions: ClientOptions = {
  checkServerIdentity: (hostname, certificate) => hostname.length > 0 && certificate.length > 0,
};
const legacySocket = new WebSocket("wss://gateway.example", legacyWebSocketOptions);
new WebSocket(null);
new WebSocket(new URL("wss://gateway.example"), {
  checkServerIdentity: (hostname, certificate) => hostname.length > 0 && certificate.length > 0,
});
new WebSocket("wss://gateway.example", ["fixture"], {
  checkServerIdentity: (hostname, certificate) => hostname.length > 0 && certificate.length > 0,
});
new WebSocket("wss://gateway.example", "fixture", legacyWebSocketOptions);
const httpWebSocketOptions: ClientRequestArgs = { agent: false };
new WebSocket("wss://gateway.example", undefined, httpWebSocketOptions);
const legacySocketArgs: ConstructorParameters<typeof WebSocket> = [
  new URL("wss://gateway.example"), undefined, legacyWebSocketOptions,
];
new WebSocket(...legacySocketArgs);
const closedSocketState: typeof PublishedWebSocket.CLOSED = WebSocket.CLOSED;
legacySocket.on("message", (_data, isBinary) => {
  const binary: boolean = isBinary;
  void binary;
});
void closedSocketState;

// Stable v2026.7.1-2 consumers construct these results and supply typed adapters.
const legacyModelsData = {
  byProvider: new Map<string, Set<string>>(),
  providers: [],
  resolvedDefault: { provider: "fixture-provider", model: "fixture-model" },
  modelNames: new Map<string, string>(),
};
const modelsData: ModelsProviderData = legacyModelsData;
const modelsAdapter: typeof buildModelsProviderData = async () => legacyModelsData;
void modelsData;
void modelsAdapter;
declare const preparedModelsData: Awaited<ReturnType<typeof buildPreparedModelsProviderData>>;
const preparedCatalog: { id: string; provider: string; contextWindow?: number }[] = preparedModelsData.modelCatalog;
void preparedCatalog;
// @ts-expect-error Prepared selections require their typed catalog metadata.
const incompletePrepared: typeof preparedModelsData = legacyModelsData;
void incompletePrepared;
void defineToolPlugin;

const identifierAuthentication: IdentifierAuthentication = "verified";
const meetsMinimum: boolean = meetsIdentifierAuthentication(identifierAuthentication, "asserted");
void meetsMinimum;
const subject: ChannelIngressIdentitySubjectInput = {
  stableId: "provider-user-id",
  authentication: { "provider-user-id": identifierAuthentication },
};
void subject;
const classifyEntryAuthentication = identityEntryAuthenticationClassifier({
  primary: { authentication: identifierAuthentication },
});
const entryAuthentication: IdentifierAuthentication | undefined = classifyEntryAuthentication("provider-user-id");
void entryAuthentication;

const batchEmbed: EmbeddingProviderBatchRuntime["batchEmbed"] = async (options: EmbeddingBatchOptions) => {
  const chunks: EmbeddingBatchChunk[] = options.chunks;
  return chunks.map(() => [1]);
};
const batchRuntimes: EmbeddingProviderBatchRuntime[] = [
  { batchEmbed },
  { batchEmbed, sourceWideBatchEmbed: true },
  { batchEmbed, sourceWideBatchEmbed: false },
];
const batchRuntimeWithInternalPolicy = {
  batchEmbed,
  // @ts-expect-error Cache identity is not part of the public batch contract.
  cacheKeyData: {},
} satisfies EmbeddingProviderBatchRuntime;
void batchRuntimes;
void batchRuntimeWithInternalPolicy;

const runtimeStore = createPluginRuntimeStore<PluginRuntime>({
  pluginId: "package-consumer",
  errorMessage: "package consumer runtime not initialized",
});
export const configSchema = buildChannelConfigSchema(
  z.object({ dmPolicy: DmPolicySchema.optional() }),
);

declare const plugin: Parameters<typeof defineChannelPluginEntry>[0]["plugin"];
export default defineChannelPluginEntry({
  id: "package-consumer",
  name: "Package Consumer",
  description: "Published Plugin SDK declaration compatibility fixture",
  plugin,
  setRuntime: runtimeStore.setRuntime,
});
`,
    );
    writeFileSync(join(consumerRoot, "package.json"), '{"private":true,"type":"module"}\n');
    // Keep skipLibCheck on for this in-tree consumer: workspace @openclaw/ai
    // declaration caches can omit .d.mts while still shipping .mjs, which makes
    // skipLibCheck:false fail with TS7016 before the helper scan below. Packed
    // release-check still uses skipLibCheck:false against a complete tarball.
    writeFileSync(
      join(consumerRoot, "tsconfig.json"),
      `{
  "compilerOptions": {
    "lib": ["DOM", "DOM.Iterable", "ES2023"],
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "noEmit": true,
    "skipLibCheck": true,
    "strict": true,
    "types": []
  },
  "include": ["index.ts"]
}
`,
    );
    const openclawPackagePath = join(consumerRoot, "node_modules", "openclaw");
    mkdirSync(dirname(openclawPackagePath), { recursive: true });
    symlinkSync(repoRoot, openclawPackagePath, process.platform === "win32" ? "junction" : "dir");
    for (const dependency of ["zod", "ws", "@types/ws"]) {
      const dependencyPath = join(consumerRoot, "node_modules", dependency);
      mkdirSync(dirname(dependencyPath), { recursive: true });
      symlinkSync(
        join(repoRoot, "node_modules", dependency),
        dependencyPath,
        process.platform === "win32" ? "junction" : "dir",
      );
    }

    const result = spawnSync(
      tsgoPath,
      ["-p", join(consumerRoot, "tsconfig.json"), "--pretty", "false"],
      { cwd: consumerRoot, encoding: "utf8" },
    );
    if (result.error) {
      console.error("BROKEN PLUGIN SDK CONSUMER: failed to start tsgo");
      console.error(result.error.message);
      missing += 1;
    } else if (result.status !== 0) {
      console.error("BROKEN PLUGIN SDK CONSUMER: mixed public subpaths are not assignable");
      process.stderr.write(result.stdout || "");
      process.stderr.write(result.stderr || "");
      missing += 1;
    }
  } finally {
    rmSync(tempRoot, { force: true, recursive: true });
  }
}

for (const entry of publicPluginSdkSubpaths) {
  const jsPath = resolve(scriptDir, "..", "dist", "plugin-sdk", `${entry}.js`);
  const dtsPath = resolve(scriptDir, "..", "dist", "plugin-sdk", `${entry}.d.ts`);
  if (!existsSync(jsPath)) {
    console.error(`MISSING SUBPATH JS: dist/plugin-sdk/${entry}.js`);
    missing += 1;
  }
  if (!existsSync(dtsPath)) {
    console.error(`MISSING SUBPATH DTS: dist/plugin-sdk/${entry}.d.ts`);
    missing += 1;
  }
}

for (const [entry, names] of Object.entries(requiredSubpathExports)) {
  const jsPath = resolve(scriptDir, "..", "dist", "plugin-sdk", `${entry}.js`);
  if (!existsSync(jsPath)) {
    continue;
  }
  let runtime: Record<string, unknown>;
  try {
    runtime = (await import(pathToFileURL(jsPath).href)) as Record<string, unknown>;
  } catch (err) {
    console.error(`BROKEN SUBPATH JS: dist/plugin-sdk/${entry}.js`);
    console.error(err instanceof Error ? err.message : String(err));
    missing += 1;
    continue;
  }
  for (const name of names) {
    if (typeof runtime[name] !== "function") {
      console.error(`MISSING SUBPATH EXPORT: dist/plugin-sdk/${entry}.js#${name}`);
      missing += 1;
    }
  }
}

const distDir = resolve(scriptDir, "..", "dist");
const declarationPaths = new Set<string>();
// Publication checks always start at public roots. Private QA entries are local-only,
// but their unified-build chunk topology can still change declarations reachable here.
const declarationQueue = publicPluginSdkEntrypoints.map((entry: string) =>
  resolve(distDir, "plugin-sdk", `${entry}.d.ts`),
);
while (declarationQueue.length > 0) {
  const dtsPath = declarationQueue.pop();
  if (!dtsPath || declarationPaths.has(dtsPath)) {
    continue;
  }
  if (!existsSync(dtsPath)) {
    console.error(`MISSING PUBLIC DTS DEPENDENCY: ${relative(resolve(scriptDir, ".."), dtsPath)}`);
    missing += 1;
    continue;
  }
  declarationPaths.add(dtsPath);
  const dtsContent = readFileSync(dtsPath, "utf8");
  if (FORBIDDEN_PUBLIC_PROTOCOL_REGISTRY_RE.test(dtsContent)) {
    console.error(
      `FORBIDDEN PUBLIC DTS REGISTRY: ${relative(resolve(scriptDir, ".."), dtsPath)} retains ProtocolSchemas`,
    );
    missing += 1;
  }
  for (const match of dtsContent.matchAll(RELATIVE_DECLARATION_SPECIFIER_RE)) {
    const specifier = match[1];
    if (!specifier?.startsWith(".")) {
      continue;
    }
    const declarationSpecifier = specifier.endsWith(".js")
      ? `${specifier.slice(0, -3)}.d.ts`
      : `${specifier}.d.ts`;
    const importedPath = resolve(dirname(dtsPath), declarationSpecifier);
    if (importedPath.startsWith(`${distDir}${sep}`)) {
      declarationQueue.push(importedPath);
    }
  }
  for (const specifier of forbiddenPublicDeclarationSpecifiers) {
    if (dtsContent.includes(`"${specifier}`) || dtsContent.includes(`'${specifier}`)) {
      console.error(
        `FORBIDDEN PUBLIC DTS SPECIFIER: ${relative(resolve(scriptDir, ".."), dtsPath)} imports ${specifier}`,
      );
      missing += 1;
    }
  }
}

// Only the public build is published; private entrypoints change its chunk topology.
if (!isPrivateQaPluginSdkBuild(process.env)) {
  const declarationBytes = Array.from(declarationPaths).reduce<number>(
    (total, dtsPath) => total + statSync(dtsPath).size,
    0,
  );
  const declarationBudget = evaluatePluginSdkDeclarationBudget({ declarationBytes });
  if (declarationBudget.shouldFail) {
    if (
      reportLimitViolations(
        [
          {
            file: "scripts/lib/plugin-sdk-declaration-budget.mts",
            title: "Plugin SDK declaration size budget",
            message: `PLUGIN SDK DTS TOO LARGE: ${declarationBytes} bytes exceeds the ${declarationBudget.budgetBytes}-byte budget by ${declarationBytes - declarationBudget.budgetBytes} bytes. Budget: ${declarationBudget.ratchetBytes}-byte ratchet + ${declarationBudget.varianceBytes}-byte Rolldown output variance. Keep plugin SDK declarations in the canonical unified tsdown graph.`,
          },
        ],
        process.env,
        {
          enforceInGitHubActions:
            process.env.OPENCLAW_ENFORCE_PLUGIN_SDK_DECLARATION_BUDGET === "1",
        },
      )
    ) {
      missing += 1;
    }
  } else {
    console.log(
      `Public plugin SDK declaration graph: ${declarationBytes}/${declarationBudget.budgetBytes} bytes (${MAX_PUBLIC_PLUGIN_SDK_DECLARATION_BYTES}-byte ratchet + ${PLUGIN_SDK_DECLARATION_OUTPUT_VARIANCE_BYTES}-byte output variance).`,
    );
  }
}

{
  const rootDist = resolve(scriptDir, "..", "dist");
  if (!existsSync(rootDist)) {
    console.error("UNDECLARED BUNDLER HELPER DTS EXPORT: missing dist/ for helper export scan");
    missing += 1;
  } else {
    // tsx's synchronous lexer misparses emitted `using` helpers with this shebang.
    const parser = createNativeTypeScriptParser({ cwd: repoRoot });
    try {
      const queue = [rootDist];
      const visitedDirs = new Set<string>();
      while (queue.length > 0) {
        const dir = queue.pop()!;
        if (visitedDirs.has(dir)) {
          continue;
        }
        visitedDirs.add(dir);
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const fullPath = join(dir, entry.name);
          if (entry.isDirectory()) {
            queue.push(fullPath);
            continue;
          }
          if (!entry.isFile() || !/\.d\.(?:ts|mts|cts)$/u.test(entry.name)) {
            continue;
          }
          const sourceText = readFileSync(fullPath, "utf8");
          for (const finding of findUndeclaredBundlerHelperDtsExports(
            sourceText,
            fullPath,
            parser,
          )) {
            console.error(
              `UNDECLARED BUNDLER HELPER DTS EXPORT: ${relative(resolve(scriptDir, ".."), fullPath)}:${finding.line} exports ${finding.name} without a local declaration`,
            );
            missing += 1;
          }
        }
      }
    } finally {
      parser.close();
    }
  }
}

if (missing > 0) {
  console.error(`\nERROR: ${missing} plugin-sdk artifact check(s) failed.`);
  console.error("This will break published plugin-sdk artifacts.");
  console.error("Check generated d.ts rewrites, subpath entries, type compatibility, and rebuild.");
  process.exit(1);
}

console.log(`OK: All ${publicPluginSdkSubpaths.length} public plugin-sdk subpaths verified.`);
