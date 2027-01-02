import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  ErrorCodes,
  errorShape,
  validateConfigApplyParams,
  validateConfigGetParams,
  validateConfigPatchParams,
  validateConfigSchemaLookupParams,
  validateConfigSchemaParams,
  validateConfigSetParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { readAgentRosterProperty } from "../../agents/agent-scope-config.js";
import type { ExecMachine } from "../../agents/ssh-machine-credentials.js";
import {
  createConfigIO,
  parseConfigJson5,
  readConfigFileSnapshotForWrite,
} from "../../config/io.js";
import { ConfigWritePostCommitError } from "../../config/io.write-errors.js";
import { prepareConfigWriteValues } from "../../config/io.write-prepare.js";
import { applyMergePatch, createMergePatch } from "../../config/merge-patch.js";
import { normalizeSubmittedConfigModelRefs } from "../../config/model-input-normalization.js";
import { isBuiltInModelProviderOverlayId } from "../../config/model-provider-overlay-ids.js";
import { ConfigMutationConflictError } from "../../config/mutation-conflict.js";
import { normalizeConfigPatchReplacePaths } from "../../config/patch-replace-paths.js";
import { redactConfigObject, restoreRedactedValues } from "../../config/redact-snapshot.js";
import { copyConfigResolutionFactsThroughRewrite } from "../../config/resolution-facts.js";
import {
  invalidateGatewayRuntimeConfigSchema,
  loadGatewayRuntimeConfigSchema,
  loadGatewayConfigRedactionHints,
  shouldInvalidateGatewayRuntimeConfigSchemaForPaths,
} from "../../config/runtime-schema.js";
import {
  hasManagedRuntimeConfigWriteOwner,
  preflightManagedRuntimeConfigWrite,
} from "../../config/runtime-snapshot.js";
import { lookupConfigSchema } from "../../config/schema.js";
import { projectRuntimeChangesOntoSource } from "../../config/source-value-projection.js";
import {
  findSshMachineWithMovedCredential,
  movedSshCredentialMessage,
  sameSshDestination,
  sshMachinesWithSubmittedLiterals,
  type SshDestination,
} from "../../config/ssh-machine-credentials.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { redactToolDetail } from "../../logging/redact.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import {
  isRetryableSecretDegradationReason,
  redactSecretDegradationReason,
} from "../../secrets/runtime-degraded-state.js";
import type { PreparedConfigSecrets } from "../../secrets/runtime-preflight.js";
import {
  createSshCredentialChangeCheck,
  hasSameCredentialInputs,
} from "../../secrets/runtime-source-contract.js";
import {
  isRuntimeSshMachineSecretOwner,
  runtimeSshMachineSecretOwnerId,
} from "../../secrets/runtime-ssh-machine-secret-owner.js";
import {
  getActiveSecretsRuntimeSnapshotRevisionState,
  rememberVerifiedSshWrite,
} from "../../secrets/runtime-state.js";
import { prepareSecretsRuntimeSnapshot } from "../../secrets/runtime.js";
import { diffGatewayConfigPaths } from "../config-diff.js";
import { invalidateConfigGetResponseCache, readConfigGetResponse } from "../config-get-response.js";
import {
  listConfigReloadRefinementPrefixes,
  buildGatewayReloadPlan,
  isNoopGatewayReloadPlan,
  resolveConfigReloadMetadata,
} from "../config-reload-plan.js";
import type { GatewayConfigRevisionProjector } from "../config-revision-token.js";
import {
  formatControlPlaneActor,
  resolveControlPlaneActor,
  summarizeChangedPaths,
} from "../control-plane-audit.js";
import { resolveOperatorRoleSelfLockout } from "../operator-role-policy.js";
import { hasGatewayAdminScope } from "../operator-scopes.js";
import { SerializedJsonPayload } from "../serialized-json.js";
import { isGatewayEffectiveConfigConflictError } from "../server-runtime-config.js";
import { resolveBaseHashParam } from "./base-hash.js";
import {
  assertNoDuplicateConfigPatchIds,
  rejectDestructiveArrayPatchWithoutIntent,
} from "./config-patch-array-intent.js";
import {
  diffConfigLeafPaths,
  hasHashlessPatchLwwStructure,
  isHashlessPatchLwwPath,
} from "./config-patch-intent.js";
import {
  summarizeConfigValidationIssues,
  validateSubmittedConfigOrRespond,
} from "./config-submission-validation.js";
import {
  commitGatewayConfigWrite,
  didActiveSharedGatewayAuthChange,
  didSharedGatewayAuthChange,
  finishGatewayConfigWrite,
  respondConfigWriteApplicationOutcome,
  resolveGatewayConfigPath,
  resolveGatewayConfigRestartWriteResult,
  shouldAwaitGatewayConfigApplication,
} from "./config-write-flow.js";
import { readConfigWriteSnapshotOrRespond } from "./config-write-snapshot.js";
import {
  execOpenPath,
  formatOpenPathError,
  isHeadlessOpenPathError,
  resolveOpenPathCommand,
  sanitizePathForLog,
} from "./open-path.js";
import { respondError } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type {
  GatewayClient,
  GatewayRequestContext,
  GatewayRequestHandlers,
  RespondFn,
} from "./types.js";
import { assertValidParams, defineValidatedGatewayHandler } from "./validation.js";

const configWriteRecovery = new WeakMap<
  GatewayConfigRevisionProjector,
  { configPath: string; error: ReturnType<typeof errorShape> }
>();

const serializedConfigReads = new WeakMap<object, SerializedJsonPayload>();

function configReadPayload(snapshot: object, acceptsSerializedJson: boolean | undefined) {
  if (!acceptsSerializedJson) {
    return snapshot;
  }
  let payload = serializedConfigReads.get(snapshot);
  if (!payload) {
    payload = new SerializedJsonPayload(snapshot);
    serializedConfigReads.set(snapshot, payload);
  }
  return payload;
}

type ConfigRedactionHints = Parameters<typeof redactConfigObject>[1];
type ConfigRestartWriteMode = Parameters<typeof resolveGatewayConfigRestartWriteResult>[0]["mode"];

function hasOwnRecordValue(value: unknown, key: string): boolean {
  return isRecord(value) && Object.hasOwn(value, key);
}

function stripBundledProviderRuntimeDefaults(params: {
  candidate: unknown;
  sourceConfig: unknown;
}): unknown {
  if (!isRecord(params.candidate)) {
    return params.candidate;
  }
  const models = params.candidate.models;
  if (!isRecord(models) || !isRecord(models.providers)) {
    return params.candidate;
  }
  const sourceModels = isRecord(params.sourceConfig) ? params.sourceConfig.models : undefined;
  const sourceProviders = isRecord(sourceModels) ? sourceModels.providers : undefined;

  let nextProviders: Record<string, unknown> | undefined;
  for (const [providerId, provider] of Object.entries(models.providers)) {
    if (!isBuiltInModelProviderOverlayId(providerId) || !isRecord(provider)) {
      continue;
    }
    const sourceProvider = isRecord(sourceProviders) ? sourceProviders[providerId] : undefined;
    let nextProvider: Record<string, unknown> | undefined;
    if (provider.baseUrl === "" && !hasOwnRecordValue(sourceProvider, "baseUrl")) {
      nextProvider = { ...provider };
      delete nextProvider.baseUrl;
    }
    if (
      Array.isArray(provider.models) &&
      provider.models.length === 0 &&
      !hasOwnRecordValue(sourceProvider, "models")
    ) {
      nextProvider ??= { ...provider };
      delete nextProvider.models;
    }
    if (nextProvider) {
      nextProviders ??= { ...models.providers };
      nextProviders[providerId] = nextProvider;
    }
  }
  if (!nextProviders) {
    return params.candidate;
  }
  return {
    ...params.candidate,
    models: {
      ...models,
      providers: nextProviders,
    },
  };
}

async function prepareConfigReplacementOrRespond(
  params: { raw: string },
  respond: RespondFn,
  revisionProjector: GatewayConfigRevisionProjector,
) {
  const writeSnapshot = await readConfigWriteSnapshotOrRespond(params, respond, revisionProjector);
  if (!writeSnapshot) {
    return null;
  }
  const { snapshot, writeOptions } = writeSnapshot;
  const parsedRes = parseConfigJson5(params.raw);
  if (!parsedRes.ok) {
    respondError(respond, ErrorCodes.INVALID_REQUEST, parsedRes.error);
    return null;
  }
  const uiHints = loadGatewayConfigRedactionHints();
  const restored = restoreRedactedValues(parsedRes.parsed, snapshot.config, uiHints);
  if (!restored.ok) {
    respondError(
      respond,
      ErrorCodes.INVALID_REQUEST,
      restored.humanReadableMessage ?? "invalid config",
    );
    return null;
  }
  const sourceCandidate = snapshot.valid
    ? projectRuntimeChangesOntoSource(snapshot.resolved, snapshot.config, restored.result)
    : restored.result;
  const validatedSubmission = validateSubmittedConfigOrRespond({
    candidate: stripBundledProviderRuntimeDefaults({
      candidate: sourceCandidate,
      sourceConfig: snapshot.sourceConfig,
    }),
    pluginMetadataSnapshot: writeOptions.basePluginMetadataSnapshot,
    respond,
  });
  if (!validatedSubmission) {
    return null;
  }
  return {
    writeSnapshot,
    submitted: parsedRes.parsed,
    config: validatedSubmission.config,
    writeConfig: validatedSubmission.validationCandidate,
    uiHints,
  };
}

function listExplicitAgentRosterIds(config: OpenClawConfig): string[] {
  const roster = readAgentRosterProperty(config);
  if (roster?.kind === "entries" && isRecord(roster.value)) {
    return Object.keys(roster.value);
  }
  if (roster?.kind !== "list" || !Array.isArray(roster.value)) {
    return [];
  }
  return roster.value.flatMap((entry) =>
    isRecord(entry) && typeof entry.id === "string" ? [entry.id] : [],
  );
}

function rejectDroppedAgentRosterEntries(params: {
  currentConfig: OpenClawConfig;
  submittedConfig: OpenClawConfig;
  respond: RespondFn;
}): boolean {
  const submittedIds = new Set(
    listExplicitAgentRosterIds(params.submittedConfig).map((agentId) => normalizeAgentId(agentId)),
  );
  const droppedIds = listExplicitAgentRosterIds(params.currentConfig)
    .filter((agentId) => !submittedIds.has(normalizeAgentId(agentId)))
    .toSorted();
  if (droppedIds.length === 0) {
    return false;
  }
  respondError(
    params.respond,
    ErrorCodes.INVALID_REQUEST,
    `config.set would remove existing agent entries: ${droppedIds.join(", ")}. ` +
      "Use the agents.delete RPC or `openclaw agents delete <id>` for intentional deletion.",
  );
  return true;
}

class InvalidConfigCandidate extends Error {}

function preparedSecretDegradationPayload(snapshot: PreparedConfigSecrets) {
  const degradedSecretOwners = (snapshot.degradedOwners ?? []).map((owner) => ({
    ownerKind: owner.ownerKind,
    ownerId: owner.ownerId,
    state: owner.degradationState ?? "cold",
    paths: [...owner.paths],
    reason: redactSecretDegradationReason(owner.reason),
  }));
  return degradedSecretOwners.length > 0 ? { degradedSecretOwners } : {};
}

type ConfigWriter = { assertCurrent: () => void; signal?: AbortSignal };

async function commitConfigRestartWrite(params: {
  writer: ConfigWriter;
  requestParams: unknown;
  mode: ConfigRestartWriteMode;
  writeSnapshot: Awaited<ReturnType<typeof readConfigFileSnapshotForWrite>>;
  writeConfig: OpenClawConfig;
  nextConfig: OpenClawConfig;
  client: Parameters<typeof resolveControlPlaneActor>[0];
  context: GatewayRequestContext;
  respond: RespondFn;
  uiHints: ConfigRedactionHints;
  submitted: unknown;
  summary?: boolean;
  onVerifiedNoop?: () => void;
}): Promise<void> {
  const { snapshot, writeOptions } = params.writeSnapshot;
  const { changedPaths, reloadPaths } = diffGatewayConfigPaths(
    snapshot.config,
    params.nextConfig,
    listConfigReloadRefinementPrefixes(),
  );
  params.context?.logGateway?.info(
    `${params.mode} write ${formatControlPlaneActor(resolveControlPlaneActor(params.client))} changedPaths=${summarizeChangedPaths(changedPaths)} restartReason=${params.mode}`,
  );
  const writeResult = await commitGatewayConfigWriteOrRespond({
    snapshot,
    writeOptions,
    nextConfig: params.writeConfig,
    submitted: params.submitted,
    validatedConfig: params.nextConfig,
    partial: params.mode === "config.patch",
    onVerifiedNoop: params.onVerifiedNoop,
    checkSharedAuth: true,
    writer: params.writer,
    context: params.context,
    client: params.client,
    awaitRuntimeApplication: shouldAwaitGatewayConfigApplication({
      changedPaths: reloadPaths,
      previousConfig: snapshot.config,
      nextConfig: params.nextConfig,
    }),
    respond: params.respond,
  });
  if (!writeResult) {
    return;
  }
  const persistedConfig = {
    ...(writeResult.hash
      ? { hash: params.context.configRevisionProjector.projectRawHash(writeResult.hash) }
      : {}),
    ...(!params.summary ? { config: redactConfigObject(writeResult.config, params.uiHints) } : {}),
  };
  if (
    writeResult.application &&
    respondConfigWriteApplicationOutcome({
      outcome: await writeResult.application,
      mode: params.mode,
      client: params.client,
      respond: writeResult.reply,
      success: { ok: true, path: writeResult.path, ...persistedConfig, changedPaths },
      persistedConfig: params.onVerifiedNoop ? undefined : persistedConfig,
    })
  ) {
    writeResult.queueFollowUp();
    return;
  }
  const noopReload = isNoopGatewayReloadPlan(
    buildGatewayReloadPlan(reloadPaths, {
      previousConfig: snapshot.config,
      candidateConfig: params.nextConfig,
    }),
  );
  if (!noopReload && shouldInvalidateGatewayRuntimeConfigSchemaForPaths(changedPaths)) {
    invalidateGatewayRuntimeConfigSchema();
  }
  if (params.summary && noopReload) {
    writeResult.reply(true, { ok: true, path: writeResult.path, ...persistedConfig, changedPaths });
    writeResult.queueFollowUp();
    return;
  }
  const { payload, sentinelPersisted, restart } = await resolveGatewayConfigRestartWriteResult({
    requestParams: params.requestParams,
    kind: params.mode === "config.patch" ? "config-patch" : "config-apply",
    mode: params.mode,
    configPath: writeResult.path,
    changedPaths: reloadPaths,
    previousConfig: snapshot.config,
    nextConfig: params.nextConfig,
    client: params.client,
    context: params.context,
  });
  writeResult.reply(
    true,
    {
      ok: true,
      path: writeResult.path,
      ...persistedConfig,
      ...(params.mode === "config.patch" ? { changedPaths } : {}),
      ...writeResult.degradation,
      restart,
      sentinel: {
        persisted: sentinelPersisted,
        payload,
      },
    },
    undefined,
  );
  writeResult.queueFollowUp();
}

type ConfigWriteRequest = Parameters<typeof commitGatewayConfigWrite>[0] & {
  respond: RespondFn;
  context: GatewayRequestContext;
  client: GatewayClient | null;
  submitted: unknown;
  validatedConfig: OpenClawConfig;
  partial?: boolean;
  onVerifiedNoop?: () => void;
  checkSharedAuth?: boolean;
  writer: ConfigWriter;
};

async function collectSshChecks(
  params: ConfigWriteRequest & { secrets: PreparedConfigSecrets; accepted?: OpenClawConfig },
) {
  const checks: ExecMachine[] = [];
  const explicit = sshMachinesWithSubmittedLiterals(params.submitted);
  const { config, authoredConfig } = params.snapshot;
  const changedCredentials = params.nextConfig.gateway?.nodes?.ssh
    ? createSshCredentialChangeCheck(
        params.snapshot,
        params.secrets.sourceConfig ?? params.nextConfig,
        params.secrets.execProviderEnvKeys,
      )
    : undefined;
  for (const [name, settings] of Object.entries(params.nextConfig.gateway?.nodes?.ssh ?? {})) {
    const previous = config.gateway?.nodes?.ssh?.[name];
    const effective = params.secrets.config.gateway?.nodes?.ssh?.[name] ?? settings;
    const accepted = params.accepted?.gateway?.nodes?.ssh?.[name];
    if (
      previous &&
      (!params.accepted || (accepted && sameSshDestination(accepted, effective))) &&
      !explicit.has(name) &&
      !changedCredentials?.(name) &&
      sameSshDestination(previous, effective) &&
      [config, authoredConfig].some((saved) =>
        isDeepStrictEqual(settings, saved?.gateway?.nodes?.ssh?.[name]),
      )
    ) {
      continue;
    }
    const unavailable = params.secrets.degradedOwners?.find(
      (owner) =>
        isRuntimeSshMachineSecretOwner(owner) &&
        owner.ownerId === runtimeSshMachineSecretOwnerId(name),
    );
    if (unavailable) {
      throw new InvalidConfigCandidate(
        `SSH machine "${name}" could not verify a fresh credential for ${unavailable.paths.join(", ")}. Check the provider and try again.`,
      );
    }
    const { sshMachineFromConfig } = await import("../../agents/ssh-machine-credentials.js");
    checks.push(sshMachineFromConfig(params.secrets.config, name, effective));
  }
  return checks;
}

async function verifySshMachines(checks: ExecMachine[], writer: ConfigWriter) {
  if (!checks.length) {
    return;
  }
  const { runSshMachineCommand } = await import("../../agents/bash-tools.exec-ssh.js");
  const { SshMachineCredentialError } = await import("../../agents/ssh-machine-credentials.js");
  for (const machine of checks) {
    writer.assertCurrent();
    const checked = await runSshMachineCommand({
      machine,
      argv: ["/bin/sh", "-c", ":"],
      timeoutMs: 10_000,
      signal: writer.signal,
      assertCurrent: writer.assertCurrent,
    }).catch((error: unknown) => (error instanceof SshMachineCredentialError ? error : undefined));
    writer.assertCurrent();
    if (checked instanceof SshMachineCredentialError) {
      throw new InvalidConfigCandidate(checked.message);
    }
    if (!checked?.success) {
      throw new InvalidConfigCandidate(
        checked?.hostKeyFailed
          ? "SSH host key verification failed. Check the saved host key before retrying."
          : "Couldn’t connect over SSH. Check the address, username, and SSH access.",
      );
    }
  }
}

async function commitGatewayConfigWriteOrRespond(params: ConfigWriteRequest) {
  const lockout = resolveOperatorRoleSelfLockout({
    client: params.client,
    config: params.nextConfig,
  });
  if (lockout) {
    respondError(params.respond, ErrorCodes.INVALID_REQUEST, lockout);
    return null;
  }
  const gateway = params.context.configRevisionProjector;
  const recoveryAtStart = configWriteRecovery.get(gateway);
  try {
    const { writeOptions, writer, snapshot, validatedConfig } = params;
    const managed =
      Boolean(validatedConfig.gateway?.nodes?.ssh) &&
      hasManagedRuntimeConfigWriteOwner(snapshot.path);
    let degradation: ReturnType<typeof preparedSecretDegradationPayload> | undefined;
    let disconnect = false;
    let pendingChecks: ExecMachine[] | undefined;
    let verifiedSshDestinations: Map<string, SshDestination> | undefined;
    const recordVerified = (checks: ExecMachine[]) => {
      pendingChecks = checks;
      verifiedSshDestinations = new Map(
        checks.map(({ name, settings: { host, user, port } }) => [name, { host, user, port }]),
      );
    };
    const needsVerification = new Error("SSH verification pending");
    const prepareSecrets = async <T extends PreparedConfigSecrets>(
      candidate: OpenClawConfig,
      prepare: () => Promise<T>,
      acceptedSource?: OpenClawConfig,
    ) => {
      writer.assertCurrent();
      const accepted =
        acceptedSource ?? (managed ? params.context.getCommittedRuntimeConfig?.() : undefined);
      const baselines = accepted
        ? [snapshot, { config: accepted, sourceConfig: accepted }]
        : [snapshot];
      for (const baseline of baselines) {
        const name = findSshMachineWithMovedCredential({
          snapshot: baseline,
          effective: candidate,
          submitted: params.submitted,
          partial: params.partial,
        });
        if (name !== undefined) {
          throw new InvalidConfigCandidate(movedSshCredentialMessage(name));
        }
      }
      const revision = verifiedSshDestinations
        ? getActiveSecretsRuntimeSnapshotRevisionState()
        : undefined;
      let secrets: T;
      try {
        secrets = await prepare();
        for (const owner of secrets.degradedOwners ?? []) {
          const reason = redactSecretDegradationReason(owner.reason);
          if (
            !isRetryableSecretDegradationReason(reason) &&
            !isRuntimeSshMachineSecretOwner(owner)
          ) {
            throw new Error(reason);
          }
        }
      } catch (error) {
        writer.assertCurrent();
        throw new InvalidConfigCandidate(
          `invalid config: active SecretRef resolution failed (${formatErrorMessage(error)})`,
        );
      }
      writer.assertCurrent();
      const checks = await collectSshChecks({ ...params, secrets, accepted });
      if (!managed || (params.onVerifiedNoop && !pendingChecks)) {
        await verifySshMachines(checks, writer);
        if (managed) {
          const active = params.context.getCommittedRuntimeConfig?.() ?? accepted;
          if (
            checks.some(
              ({ name, settings }) =>
                !isDeepStrictEqual(active?.gateway?.nodes?.ssh?.[name], settings),
            )
          ) {
            recordVerified(checks);
          }
        }
      } else if (pendingChecks) {
        if (!isDeepStrictEqual(pendingChecks, checks)) {
          throw new ConfigMutationConflictError("SSH settings changed during verification");
        }
      } else if (checks.length) {
        pendingChecks = checks;
        throw needsVerification;
      }
      if (verifiedSshDestinations && revision !== undefined) {
        rememberVerifiedSshWrite(verifiedSshDestinations, secrets, revision);
      }
      degradation = preparedSecretDegradationPayload(secrets);
      if (params.checkSharedAuth) {
        disconnect =
          didSharedGatewayAuthChange(snapshot.config, validatedConfig) ||
          didActiveSharedGatewayAuthChange({
            fallbackPrev: snapshot.config,
            fallbackSource: snapshot.sourceConfig,
            next: secrets.config,
          });
      }
      return secrets;
    };
    const prepareStandalone = (config: OpenClawConfig, env?: NodeJS.ProcessEnv) =>
      prepareSecrets(config, () =>
        prepareSecretsRuntimeSnapshot({
          assertCurrent: writer.assertCurrent,
          config,
          env,
          includeAuthStoreRefs: false,
          allowUnavailableSecretOwners: true,
        }),
      );
    if (!managed) {
      const projected = validatedConfig.gateway?.nodes?.ssh
        ? prepareConfigWriteValues({
            snapshot,
            nextConfig: validatedConfig,
            env: process.env,
            writeOptions,
          })
        : undefined;
      await prepareStandalone(
        projected?.resolvedConfig ?? validatedConfig,
        projected?.resolutionEnv,
      );
    }
    if (params.onVerifiedNoop) {
      if (managed) {
        await preflightManagedRuntimeConfigWrite(
          snapshot.path,
          snapshot.sourceConfig,
          {
            assertPreflightCurrent: writer.assertCurrent,
            includeAuthStoreRefs: false,
            prepareSecrets,
          },
          snapshot,
        );
        if (!degradation) {
          throw new InvalidConfigCandidate(
            "The saved SSH login could not be verified. Retry the check.",
          );
        }
      }
      writer.assertCurrent();
      if (!verifiedSshDestinations) {
        params.onVerifiedNoop();
        return null;
      }
    }
    const commit = () =>
      commitGatewayConfigWrite({
        ...params,
        ...(params.onVerifiedNoop ? { reapplySaved: snapshot, awaitRuntimeApplication: true } : {}),
        disconnectSharedAuthClients: () => disconnect,
        writeOptions: {
          ...writeOptions,
          runtimeRefresh: {
            ...writeOptions.runtimeRefresh,
            assertPreflightCurrent: writer.assertCurrent,
            ...(params.onVerifiedNoop ? { requireImmediateApplication: true } : {}),
            ...(managed ? { prepareSecrets } : {}),
            ...(verifiedSshDestinations ? { verifiedSshDestinations } : {}),
          },
          preCommitRuntimePreflight: async (candidate) => {
            if (managed && !degradation) {
              await prepareStandalone(candidate);
            }
            return writeOptions.preCommitRuntimePreflight?.(candidate);
          },
          assertBeforePublish: () => {
            writeOptions.assertBeforePublish?.();
            writer.assertCurrent();
          },
        },
      });
    const result = await commit().catch(async (error: unknown) => {
      if (error !== needsVerification || !pendingChecks) {
        throw error;
      }
      await verifySshMachines(pendingChecks, writer);
      recordVerified(pendingChecks);
      writer.assertCurrent();
      return commit();
    });
    if (configWriteRecovery.get(gateway) === recoveryAtStart) {
      configWriteRecovery.delete(gateway);
    }
    return { ...result, degradation: degradation ?? {} };
  } catch (error) {
    if (error instanceof InvalidConfigCandidate) {
      respondError(params.respond, ErrorCodes.INVALID_REQUEST, error.message);
      return null;
    }
    if (error instanceof ConfigWritePostCommitError) {
      const outcome = errorShape(
        ErrorCodes.UNAVAILABLE,
        redactToolDetail(formatErrorMessage(error)),
        {
          details: {
            publication: error.publication,
            rollbackStatus: error.rollbackStatus,
            configPath: error.configPath,
            ...(error.recoveryBackupPath !== undefined
              ? { recoveryBackupPath: error.recoveryBackupPath }
              : {}),
          },
        },
      );
      if (error.rollbackStatus !== "restored") {
        configWriteRecovery.set(gateway, { configPath: error.configPath, error: outcome });
        invalidateConfigGetResponseCache();
      }
      params.respond(false, undefined, outcome);
      return null;
    }
    if (isGatewayEffectiveConfigConflictError(error)) {
      params.respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          redactToolDetail(error instanceof Error ? error.message : formatErrorMessage(error)),
          { details: { mutationAccepted: false } },
        ),
      );
      return null;
    }
    if (!(error instanceof ConfigMutationConflictError)) {
      throw error;
    }
    if (error.retryable) {
      invalidateConfigGetResponseCache();
    }
    params.respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        redactToolDetail(
          error.retryable ? `${error.message}; re-run config.get and retry` : error.message,
        ),
      ),
    );
    return null;
  }
}

export const configHandlers: GatewayRequestHandlers = {
  "config.get": async ({ params, respond, context, client, acceptsSerializedJson }) => {
    if (!assertValidParams(params, validateConfigGetParams, "config.get", respond)) {
      return;
    }
    const gateway = context.configRevisionProjector;
    const recoveryAtStart = configWriteRecovery.get(gateway);
    const snapshot = await readConfigGetResponse({
      disclosure: hasGatewayAdminScope(client) ? "admin" : "read",
      getHotReloadStatus: context.getConfigReloaderHotReloadStatus,
      revisionProjector: context.configRevisionProjector,
    });
    const recovery = configWriteRecovery.get(gateway);
    if (recovery?.configPath === snapshot.path) {
      if (recovery === recoveryAtStart && snapshot.exists && snapshot.valid) {
        configWriteRecovery.delete(gateway);
      } else {
        respond(true, { ...snapshot, writeError: recovery.error }, undefined);
        return;
      }
    }
    respond(true, configReadPayload(snapshot, acceptsSerializedJson), undefined);
  },
  "config.schema": ({ params, respond, acceptsSerializedJson }) => {
    if (!assertValidParams(params, validateConfigSchemaParams, "config.schema", respond)) {
      return;
    }
    respond(
      true,
      configReadPayload(loadGatewayRuntimeConfigSchema(), acceptsSerializedJson),
      undefined,
    );
  },
  "config.schema.lookup": defineValidatedGatewayHandler(
    "config.schema.lookup",
    validateConfigSchemaLookupParams,
    ({ params, respond }) => {
      const { path } = params;
      const schema = loadGatewayRuntimeConfigSchema();
      const result = lookupConfigSchema(schema, path, resolveConfigReloadMetadata);
      if (!result) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "config schema path not found");
        return;
      }
      respond(true, result, undefined);
    },
  ),
  "config.set": async (options) => {
    const { params, respond, context, client } = options;
    const authority = readGatewayRequestMutationAuthority(options);
    if (!assertValidParams(params, validateConfigSetParams, "config.set", respond)) {
      return;
    }
    const parsed = await prepareConfigReplacementOrRespond(
      params,
      respond,
      context.configRevisionProjector,
    );
    if (!parsed) {
      return;
    }
    const { snapshot, writeOptions } = parsed.writeSnapshot;
    if (
      rejectDroppedAgentRosterEntries({
        currentConfig: snapshot.config,
        submittedConfig: parsed.config,
        respond,
      })
    ) {
      return;
    }
    const { changedPaths, reloadPaths } = diffGatewayConfigPaths(
      snapshot.config,
      parsed.config,
      listConfigReloadRefinementPrefixes(),
    );
    const writeResult = await commitGatewayConfigWriteOrRespond({
      snapshot,
      writeOptions,
      nextConfig: parsed.writeConfig,
      submitted: parsed.submitted,
      validatedConfig: parsed.config,
      writer: { assertCurrent: authority.assertCurrent, signal: options.signal },
      context,
      client,
      respond,
      awaitRuntimeApplication: shouldAwaitGatewayConfigApplication({
        changedPaths: reloadPaths,
        previousConfig: snapshot.config,
        nextConfig: parsed.config,
      }),
    });
    if (!writeResult) {
      return;
    }
    await finishGatewayConfigWrite({
      write: writeResult,
      context,
      client,
      uiHints: parsed.uiHints,
      successDetails: writeResult.degradation,
      invalidateSchema: shouldInvalidateGatewayRuntimeConfigSchemaForPaths(changedPaths),
    });
  },
  "config.patch": async (options) => {
    const { params, respond, client, context } = options;
    const authority = readGatewayRequestMutationAuthority(options);
    if (!assertValidParams(params, validateConfigPatchParams, "config.patch", respond)) {
      return;
    }
    const hashlessPatch = resolveBaseHashParam(params) === null;
    const writeSnapshot = hashlessPatch
      ? await readConfigFileSnapshotForWrite()
      : await readConfigWriteSnapshotOrRespond(params, respond, context.configRevisionProjector);
    if (!writeSnapshot) {
      return;
    }
    const { snapshot, writeOptions } = writeSnapshot;
    const modelIdNormalizationPolicies =
      writeOptions.basePluginMetadataSnapshot?.owners.modelIdNormalizationPolicies;
    if (!snapshot.valid) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `${summarizeConfigValidationIssues(snapshot.issues)}; fix (openclaw doctor) before patching`,
          { details: { issues: snapshot.issues } },
        ),
      );
      return;
    }
    const parsedRes = parseConfigJson5(params.raw);
    if (!parsedRes.ok) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, parsedRes.error);
      return;
    }
    if (!isRecord(parsedRes.parsed)) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "config.patch raw must be an object");
      return;
    }
    const normalizedPatch = normalizeSubmittedConfigModelRefs(
      parsedRes.parsed as OpenClawConfig,
      modelIdNormalizationPolicies,
    );
    if (hashlessPatch && !hasHashlessPatchLwwStructure(normalizedPatch)) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "config base hash required; re-run config.get and retry",
      );
      return;
    }
    const replacePaths = normalizeConfigPatchReplacePaths(params.replacePaths);
    try {
      assertNoDuplicateConfigPatchIds({
        patch: normalizedPatch,
        current: snapshot.config,
        replacePaths,
      });
    } catch (error) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, formatErrorMessage(error)));
      return;
    }
    const sourceConfig = normalizeSubmittedConfigModelRefs(
      snapshot.sourceConfig,
      modelIdNormalizationPolicies,
    );
    const mergedSource = applyMergePatch(sourceConfig, normalizedPatch, {
      mergeObjectArraysById: true,
      replaceArrayPaths: replacePaths,
    });
    const uiHints = loadGatewayConfigRedactionHints();
    const restoredMerge = restoreRedactedValues(mergedSource, snapshot.config, uiHints);
    if (!restoredMerge.ok) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        restoredMerge.humanReadableMessage ?? "invalid config",
      );
      return;
    }
    if (
      rejectDestructiveArrayPatchWithoutIntent({
        currentConfig: snapshot.config,
        mergedConfig: applyMergePatch(
          snapshot.config,
          createMergePatch(sourceConfig, restoredMerge.result),
        ),
        patch: normalizedPatch,
        replacePaths,
        respond,
      })
    ) {
      return;
    }
    const restoredChangedPaths = diffConfigLeafPaths(sourceConfig, restoredMerge.result);
    if (hashlessPatch && !restoredChangedPaths.every(isHashlessPatchLwwPath)) {
      const guardedPaths = restoredChangedPaths.filter((path) => !isHashlessPatchLwwPath(path));
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        `config base hash required for ${guardedPaths.join(", ")}; re-run config.get and retry with baseHash`,
      );
      return;
    }
    const actor = resolveControlPlaneActor(client);
    const replyNoop = () => {
      context?.logGateway?.info(
        `config.patch noop ${formatControlPlaneActor(actor)} (no changed paths)`,
      );
      respond(
        true,
        {
          ok: true,
          noop: true,
          changedPaths: [],
          path: resolveGatewayConfigPath(snapshot),
          ...(params.response !== "summary"
            ? { config: redactConfigObject(snapshot.config, uiHints) }
            : {}),
        },
        undefined,
      );
    };
    const unchanged = restoredChangedPaths.length === 0;
    if (unchanged && sshMachinesWithSubmittedLiterals(normalizedPatch).size === 0) {
      replyNoop();
      return;
    }
    const validatedSubmission = validateSubmittedConfigOrRespond({
      candidate: restoredMerge.result,
      pluginMetadataSnapshot: writeOptions.basePluginMetadataSnapshot,
      respond,
    });
    if (!validatedSubmission) {
      return;
    }
    const writeConfig = validatedSubmission.validationCandidate;
    const validatedConfig = validatedSubmission.config;
    if (hasSameCredentialInputs(sourceConfig, writeConfig)) {
      copyConfigResolutionFactsThroughRewrite(snapshot.config, validatedConfig);
    }
    const allowedAgentRosterRemovals: string[] = [];
    const sourceEntries = sourceConfig.agents?.entries;
    const patchEntries = normalizedPatch.agents?.entries;
    if (!hashlessPatch && sourceEntries && patchEntries) {
      for (const [id, entry] of Object.entries(patchEntries)) {
        if (entry === null && Object.hasOwn(sourceEntries, id)) {
          allowedAgentRosterRemovals.push(id);
        }
      }
    }
    await commitConfigRestartWrite({
      writer: { assertCurrent: authority.assertCurrent, signal: options.signal },
      requestParams: params,
      mode: "config.patch",
      writeSnapshot: {
        ...writeSnapshot,
        writeOptions: {
          ...writeOptions,
          allowedAgentRosterRemovals,
        },
      },
      writeConfig,
      nextConfig: validatedConfig,
      client,
      context,
      respond,
      uiHints,
      submitted: normalizedPatch,
      onVerifiedNoop: unchanged ? replyNoop : undefined,
      summary: params.response === "summary",
    });
  },
  "config.apply": async (options) => {
    const { params, respond, client, context } = options;
    const authority = readGatewayRequestMutationAuthority(options);
    if (!assertValidParams(params, validateConfigApplyParams, "config.apply", respond)) {
      return;
    }
    const parsed = await prepareConfigReplacementOrRespond(
      params,
      respond,
      context.configRevisionProjector,
    );
    if (!parsed) {
      return;
    }
    await commitConfigRestartWrite({
      writer: { assertCurrent: authority.assertCurrent, signal: options.signal },
      requestParams: params,
      mode: "config.apply",
      writeSnapshot: parsed.writeSnapshot,
      writeConfig: parsed.writeConfig,
      nextConfig: parsed.config,
      client,
      context,
      respond,
      uiHints: parsed.uiHints,
      submitted: parsed.submitted,
    });
  },
  "config.openFile": async ({ params, respond, context }) => {
    if (!assertValidParams(params, validateConfigGetParams, "config.openFile", respond)) {
      return;
    }
    const configPath = createConfigIO().configPath;
    const command = resolveOpenPathCommand(configPath);
    try {
      await execOpenPath(command);
      respond(true, { ok: true, path: configPath }, undefined);
    } catch (error) {
      const errorMessage = formatOpenPathError(error);
      const isHeadlessError = isHeadlessOpenPathError(error, command);
      const detailedError = isHeadlessError
        ? `Cannot open file in headless environment. File path: ${configPath}. This environment appears to lack a graphical or terminal browser handler.`
        : `Failed to open config file: ${errorMessage}`;
      context?.logGateway?.warn(
        `config.openFile failed path=${sanitizePathForLog(configPath)}: ${errorMessage}`,
      );
      respond(true, { ok: false, path: configPath, error: detailedError }, undefined);
    }
  },
};
