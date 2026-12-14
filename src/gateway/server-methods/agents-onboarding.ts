import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  AgentsCreateParams,
  AgentsCreateResult,
} from "../../../packages/gateway-protocol/src/schema/agents-models-skills.js";
import { resolveAgentDir } from "../../agents/agent-scope-config.js";
import { resolveSharedAuthStorePath } from "../../agents/auth-profiles/path-resolve.js";
import { serializeAuthProfileCredential } from "../../agents/auth-profiles/persisted-credential.js";
import {
  getRuntimeAuthProfileStoreCredentialsRevision,
  listOwnedRuntimeAuthProfileStoreSnapshots,
} from "../../agents/auth-profiles/runtime-snapshots.js";
import {
  withScopedSetupRuntimeCredentials,
  type SetupRuntimeCredential,
} from "../../agents/auth-profiles/setup-access.js";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "../../agents/auth-profiles/store-runtime.js";
import type { AuthProfileCredential } from "../../agents/auth-profiles/types.js";
import { buildAssistantMessage, buildUsageWithNoCost } from "../../agents/stream-message-shared.js";
import { resolveAgentTimeoutMs } from "../../agents/timeout.js";
import { applyAgentConfig } from "../../commands/agents.config.js";
import { readConfigFileSnapshot } from "../../config/config.js";
import {
  getRuntimeConfigAppliedHash,
  hashRuntimeConfigValue,
} from "../../config/runtime-snapshot.js";
import { resolveAgentMainSessionKey } from "../../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { deleteSessionEntryLifecycle } from "../../config/sessions/session-accessor.js";
import { readSessionCreationReceiptInWorker } from "../../config/sessions/session-creation-receipt-read.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { parseSecretRef } from "../../config/types.secrets.js";
import { onAgentEventForRun } from "../../infra/agent-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { prepareSecretsRuntimeSnapshot } from "../../secrets/runtime.js";
import { buildAgentOnboardingGreeting } from "../../shared/agent-onboarding.js";
import { runOutsideAsyncWorkScope } from "../../shared/async-work-scope.js";
import { resolveNavigatorLocale } from "../../shared/control-ui-locale.js";
import {
  OPENCLAW_TRANSCRIPT_ARTIFACT_API,
  OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
} from "../../shared/transcript-only-openclaw-assistant.js";
import { verifySetupInferenceConfig } from "../../system-agent/setup-inference-turn.js";
import type { TemplateSetupReport } from "../../templates/conversation.js";
import { TEMPLATE_AGENT_OPENING_MESSAGE } from "../../templates/conversation.js";
import { buildTemplateDependencyMessage } from "../../templates/setup-prompt.js";
import { normalizeOptionalSecretInput } from "../../utils/normalize-secret-input.js";
import { waitForAgentJob } from "../agent-turn/agent-job.js";
import { resolveGatewayOperatorRoleActor } from "../operator-role-policy.js";
import { startSessionCreateDiagnostics } from "../session-create-diagnostics.js";
import { createGatewaySession } from "../session-create-service.js";
import type { CreatedGatewaySession } from "../session-create-service.types.js";
import {
  checkpointSessionCreateTarget,
  finalizeSessionCreateTarget,
} from "../session-create-target.js";
import { resolveOperatorSessionCreation } from "../session-creation-provenance.js";
import { handleTrustedInternalChatSend } from "./chat-send-handler.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import { createSystemAgentGatewayRuntime } from "./system-agent-execution.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

function creationLocale({ params, client }: GatewayRequestHandlerOptions) {
  return resolveNavigatorLocale(
    typeof params.locale === "string" ? params.locale : (client?.connect.locale ?? ""),
  );
}

export type PreparedAgentOnboarding = {
  expectedConfigHash: string | null;
  assertAuthorityCurrent: () => void;
  assertCurrent: () => void;
};

type SecretDefaults = NonNullable<OpenClawConfig["secrets"]>["defaults"];

function canonicalPersistedCredential(
  credential: AuthProfileCredential,
  defaults: SecretDefaults,
): AuthProfileCredential {
  const persisted = serializeAuthProfileCredential(credential);
  if (persisted.type === "api_key" && !persisted.keyRef) {
    const ref = parseSecretRef(persisted.key, defaults);
    if (ref) {
      const { key: _key, ...rest } = persisted;
      return { ...rest, keyRef: ref };
    }
  }
  if (persisted.type === "token" && !persisted.tokenRef) {
    const ref = parseSecretRef(persisted.token, defaults);
    if (ref) {
      const { token: _token, ...rest } = persisted;
      return { ...rest, tokenRef: ref };
    }
  }
  return persisted;
}

function hasStaticSecretRef(credential: AuthProfileCredential, defaults: SecretDefaults): boolean {
  const field =
    credential.type === "api_key"
      ? (credential.keyRef ?? credential.key)
      : credential.type === "token"
        ? (credential.tokenRef ?? credential.token)
        : undefined;
  return Boolean(parseSecretRef(field, defaults));
}

function hasMaterializedStaticSecret(
  credential: AuthProfileCredential,
  defaults: SecretDefaults,
): boolean {
  const raw =
    credential.type === "api_key"
      ? credential.key
      : credential.type === "token"
        ? credential.token
        : undefined;
  return Boolean(normalizeOptionalSecretInput(raw) && !parseSecretRef(raw, defaults));
}

async function prepareSharedOnboardingRuntimeCredentials(params: {
  sourceConfig: OpenClawConfig;
  agentDir: string;
  assertCurrent: () => void;
}): Promise<Map<string, SetupRuntimeCredential>> {
  const credentials = new Map<string, SetupRuntimeCredential>();
  const credentialsRevision = getRuntimeAuthProfileStoreCredentialsRevision();
  const sharedStore = await loadAuthProfileStoreWithoutExternalProfilesAsync(undefined);
  params.assertCurrent();
  const defaults = params.sourceConfig.secrets?.defaults;
  const refEntries = Object.entries(sharedStore.profiles).filter(
    ([, credential]) => !credential.setup?.replacement && hasStaticSecretRef(credential, defaults),
  );
  if (refEntries.length === 0) {
    return credentials;
  }
  const sharedDatabasePath = resolveSharedAuthStorePath();
  const activeSnapshots = listOwnedRuntimeAuthProfileStoreSnapshots();
  const uncoveredProfiles: Record<string, AuthProfileCredential> = {};
  // Reuse active inherited materializations so degraded refs stay unavailable; only
  // prepare shared refs shadowed locally by every active snapshot.
  for (const [profileId, source] of refEntries) {
    const expected = canonicalPersistedCredential(source, defaults);
    let seenInActiveSnapshot = false;
    let materialized: AuthProfileCredential | undefined;
    for (const entry of activeSnapshots) {
      const fromSharedOwner =
        entry.databasePath === sharedDatabasePath ||
        (entry.owner.kind === "resolved" &&
          entry.owner.sharedDatabasePath === sharedDatabasePath &&
          !entry.store.runtimeLocalProfileIds?.includes(profileId) &&
          !entry.store.runtimeExternalProfileIds?.includes(profileId));
      const candidate = fromSharedOwner ? entry.store.profiles[profileId] : undefined;
      if (
        !candidate ||
        !isDeepStrictEqual(canonicalPersistedCredential(candidate, defaults), expected)
      ) {
        continue;
      }
      seenInActiveSnapshot = true;
      if (hasMaterializedStaticSecret(candidate, defaults)) {
        materialized = candidate;
        break;
      }
    }
    if (materialized) {
      credentials.set(profileId, { source, materialized, credentialsRevision });
    } else if (!seenInActiveSnapshot) {
      uncoveredProfiles[profileId] = source;
    }
  }
  if (Object.keys(uncoveredProfiles).length > 0) {
    const prepared = await prepareSecretsRuntimeSnapshot({
      config: params.sourceConfig,
      agentDirs: [params.agentDir],
      includeConfigRefs: false,
      allowUnavailableSecretOwners: true,
      loadAuthStore: () => ({
        version: sharedStore.version,
        profiles: structuredClone(uncoveredProfiles),
      }),
    });
    params.assertCurrent();
    if (
      credentialsRevision === getRuntimeAuthProfileStoreCredentialsRevision() &&
      prepared.authStoreCredentialsRevision === credentialsRevision
    ) {
      const preparedProfiles = prepared.authStores[0]?.store.profiles ?? {};
      for (const [profileId, source] of Object.entries(uncoveredProfiles)) {
        const materialized = preparedProfiles[profileId];
        if (materialized && hasMaterializedStaticSecret(materialized, defaults)) {
          credentials.set(profileId, { source, materialized, credentialsRevision });
        }
      }
    }
  }
  return credentials;
}

export async function prepareAgentOnboarding(
  options: GatewayRequestHandlerOptions,
  agentId: string,
  params: AgentsCreateParams,
): Promise<PreparedAgentOnboarding> {
  const authority = readGatewayRequestMutationAuthority(options);
  const runtimeConfig = options.context.getRuntimeConfig();
  const appliedHash = getRuntimeConfigAppliedHash();
  const assertCurrent = () => {
    authority.assertCurrent();
    if (
      appliedHash === null ||
      !options.context.isConfigReloadSettled() ||
      options.context.getRuntimeConfig() !== runtimeConfig ||
      getRuntimeConfigAppliedHash() !== appliedHash
    ) {
      throw new Error(
        "Gateway settings changed or are not active yet. Wait for application to finish, then retry creation.",
      );
    }
  };
  assertCurrent();
  const snapshot = await readConfigFileSnapshot();
  assertCurrent();
  if (
    !snapshot.exists ||
    !snapshot.valid ||
    hashRuntimeConfigValue(snapshot.sourceConfig) !== appliedHash
  ) {
    throw new Error(
      "Gateway settings are saved but not active yet. Wait for application to finish, then retry creation.",
    );
  }
  const candidate = applyAgentConfig(runtimeConfig, {
    agentId,
    ...(params.model ? { model: params.model } : {}),
    ...(params.workspace ? { workspace: params.workspace } : {}),
  });
  const agentDir = resolveAgentDir(candidate, agentId);
  const sharedRuntimeCredentials = await prepareSharedOnboardingRuntimeCredentials({
    sourceConfig: snapshot.sourceConfig,
    agentDir,
    assertCurrent,
  });
  const verification = await withScopedSetupRuntimeCredentials(
    { agentDir, signal: options.signal, credentials: sharedRuntimeCredentials },
    () =>
      verifySetupInferenceConfig({
        config: candidate,
        agentId,
        modelTarget: "primary",
        requireExecutionOwner: false,
        runtime: createSystemAgentGatewayRuntime(),
        assertSourceCurrent: assertCurrent,
        signal: options.signal,
      }),
  );
  assertCurrent();
  if (!verification.ok) {
    throw new Error(verification.error);
  }
  return {
    expectedConfigHash: snapshot.hash ?? null,
    assertAuthorityCurrent: authority.assertCurrent,
    assertCurrent,
  };
}

export async function completeAgentOnboarding(
  options: GatewayRequestHandlerOptions,
  agentId: string,
  prePublication?: {
    config: OpenClawConfig;
    commandSource?: "cli";
    initializationPending?: true;
    templateInitialization?: SessionEntry["templateInitialization"];
    recover?: true;
  },
): Promise<
  NonNullable<AgentsCreateResult["onboarding"]> & {
    rollback?: (() => Promise<void>) & {
      assertCurrent?: () => Promise<void>;
      complete?: (templateSetup?: SessionEntry["templateSetup"]) => Promise<void>;
      checkpoint?: (
        initialization: NonNullable<SessionEntry["templateInitialization"]>,
      ) => Promise<void>;
    };
    preparationUncertain?: true;
  }
> {
  using diagnostics = startSessionCreateDiagnostics();
  const cfg = prePublication?.config ?? options.context.getRuntimeConfig();
  const sessionKey = resolveAgentMainSessionKey({ cfg, agentId });
  const preparation: { committed?: CreatedGatewaySession } = {};
  const digest = randomUUID();
  const operation = prePublication
    ? { digest, fingerprint: digest, authorization: { role: null, scopes: [] } }
    : undefined;
  try {
    const authority = readGatewayRequestMutationAuthority(options);
    if (prePublication?.recover) {
      const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId });
      const entry = await readSessionEntryReadOnlyInWorker(
        { agentId, storePath, sessionKey },
        authority.assertCurrent,
      );
      if (
        !entry?.initializationPending ||
        !entry.templateInitialization ||
        !isDeepStrictEqual(entry.templateInitialization, prePublication.templateInitialization)
      ) {
        throw new Error("The retained Template initialization incarnation changed");
      }
      preparation.committed = { agentId, key: sessionKey, storePath, entry, isNew: false };
    } else {
      const created = await createGatewaySession({
        cfg,
        ...(prePublication?.initializationPending ? { deferInitialization: true as const } : {}),
        ...(operation ? { creationOperation: operation } : {}),
        ...(prePublication?.templateInitialization
          ? { templateInitialization: prePublication.templateInitialization }
          : {}),
        ...(!prePublication ? { getCurrentConfig: options.context.getRuntimeConfig } : {}),
        agentId,
        key: sessionKey,
        commandSource: prePublication?.commandSource ?? "webchat",
        creation: resolveOperatorSessionCreation(options.client),
        requestingOperatorScopes: options.client?.connect.scopes,
        requestingOperatorProfileId: options.client?.authenticatedUserProfile?.profileId,
        operatorRoleActor: resolveGatewayOperatorRoleActor(options.client),
        commitGuard: authority.assertCurrent,
        ...(!prePublication
          ? {
              initialAssistantMessage: {
                message: {
                  ...buildAssistantMessage({
                    model: {
                      api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
                      provider: OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
                      id: "onboarding",
                    },
                    content: [
                      {
                        type: "text",
                        text: buildAgentOnboardingGreeting(
                          cfg.agents?.entries?.[agentId]?.name,
                          creationLocale(options),
                        ),
                      },
                    ],
                    stopReason: "stop",
                    usage: buildUsageWithNoCost({}),
                  }),
                },
                idempotencyKey: `agents.create:${agentId}:opening`,
              },
            }
          : {}),
        onPhase: diagnostics?.mark,
        onCreatedSessionCommitted: (session) => {
          preparation.committed = session;
          options.sessionMutationAuthorization?.recordCreatedSession?.({
            agentId,
            sessionKey,
            storePath: session.storePath,
            sessionId: session.entry.sessionId,
            entry: session.entry,
            lifecycleRevision: session.entry.lifecycleRevision,
          });
        },
      });
      if (!created.ok) {
        throw new Error(created.error.message);
      }
      if (!prePublication) {
        emitSessionsChanged(options.context, { agentId, sessionKey, reason: "created" });
        return { sessionKey, status: "completed" };
      }
    }
    const session = preparation.committed;
    if (!session || (!session.isNew && !prePublication?.recover)) {
      throw new Error("Template Add did not prepare a new ordinary session");
    }
    return {
      sessionKey,
      status: "completed",
      rollback: Object.assign(
        () => (prePublication.recover ? Promise.resolve() : rollbackPreparedAgentSession(session)),
        prePublication.initializationPending
          ? {
              assertCurrent: async () => {
                authority.assertCurrent();
                const current = await readSessionEntryReadOnlyInWorker(
                  { agentId, storePath: session.storePath, sessionKey },
                  authority.assertCurrent,
                );
                if (
                  !isDeepStrictEqual(current, session.entry) ||
                  current?.initializationPending !== true
                ) {
                  throw new Error(
                    "The pending ordinary session changed before Template initialization",
                  );
                }
              },
              checkpoint: async (
                initialization: NonNullable<SessionEntry["templateInitialization"]>,
              ) => {
                session.entry = await checkpointSessionCreateTarget(
                  session,
                  session.entry,
                  initialization,
                  authority.assertCurrent,
                );
              },
              complete: async (templateSetup?: SessionEntry["templateSetup"]) => {
                await finalizeSessionCreateTarget(
                  session,
                  session.entry,
                  authority.assertCurrent,
                  templateSetup,
                );
                emitSessionsChanged(options.context, { agentId, sessionKey, reason: "created" });
              },
            }
          : {},
      ),
    };
  } catch (error) {
    if (operation && !prePublication?.recover) {
      try {
        let session = preparation.committed;
        if (!session) {
          const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId });
          const stored = await readSessionCreationReceiptInWorker(
            { agentId, storePath },
            operation.digest,
            () => {},
          );
          if (stored) {
            if (
              !stored.entry ||
              stored.receipt.sessionKey !== sessionKey ||
              stored.entry.sessionId !== stored.receipt.sessionId ||
              (stored.entry.lifecycleRevision ?? null) !== stored.receipt.lifecycleRevision
            ) {
              throw new Error("The prepared session incarnation changed before reconciliation", {
                cause: error,
              });
            }
            session = { agentId, key: sessionKey, storePath, entry: stored.entry, isNew: true };
          } else if (hasSqliteWorkerOutcomeUnknown(error)) {
            throw error;
          }
        }
        if (session) {
          await rollbackPreparedAgentSession(session);
        }
      } catch (reconcileError) {
        return {
          sessionKey,
          status: "error",
          preparationUncertain: true,
          error: formatErrorMessage(
            new AggregateError(
              [error, reconcileError],
              "Ordinary session preparation could not be reconciled; keep its workspace for inspection",
            ),
          ),
        };
      }
    }
    return { sessionKey, status: "error", error: formatErrorMessage(error) };
  }
}

async function rollbackPreparedAgentSession(session: CreatedGatewaySession): Promise<void> {
  const removed = await deleteSessionEntryLifecycle({
    agentId: session.agentId,
    storePath: session.storePath,
    target: { canonicalKey: session.key, storeKeys: [session.key] },
    expectedSessionId: session.entry.sessionId,
    expectedLifecycleRevision: session.entry.lifecycleRevision,
    expectedUpdatedAt: session.entry.updatedAt,
    archiveTranscript: false,
    deleteTranscriptWithoutArchive: true,
    requireWriteSuccess: true,
  });
  if (!removed.deleted) {
    throw new Error("The prepared ordinary session changed; cleanup left it intact");
  }
}

export async function startAgentOnboardingConversation(
  options: GatewayRequestHandlerOptions,
  agentId: string,
  sessionKey: string,
  opening: "new-agent" | "template" = "new-agent",
  templateSetupPrompt?: string,
  onStarted?: () => void,
  onModelRequested?: () => void,
): Promise<void> {
  const releaseAuthorization = options.sessionMutationAuthorization?.retain?.();
  using _ = { [Symbol.dispose]: () => releaseAuthorization?.() };
  let response: Parameters<GatewayRequestHandlerOptions["respond"]> | undefined;
  const setup = opening === "template" && templateSetupPrompt !== undefined;
  const runId = setup
    ? `agents.create:${agentId}:template-setup:${randomUUID()}`
    : `agents.create:${agentId}:${opening === "template" ? "template-greeting" : "onboarding-question"}`;
  const stopModelRequestWatch = onModelRequested
    ? onAgentEventForRun(runId, (event) => {
        if (event.stream === "run_status" && event.data.phase === "starting_model") {
          stopModelRequestWatch?.();
          onModelRequested();
        }
      })
    : undefined;
  try {
    await runOutsideAsyncWorkScope(() =>
      handleTrustedInternalChatSend(
        {
          ...options,
          req: { ...options.req, method: "chat.send" },
          params: {
            sessionKey,
            agentId,
            message:
              opening === "template"
                ? (templateSetupPrompt ?? TEMPLATE_AGENT_OPENING_MESSAGE)
                : [
                    `Write the question, role names and descriptions in the user’s selected language (${creationLocale(options)}). Use the wording below for meaning, not as text to repeat verbatim. Continue in that language unless the user indicates otherwise.`,
                    "A short introduction has already been saved in this agent’s conversation. Ask the user in plain text: What role would you like me to take on?",
                    "Offer these four single-agent roles: Chief of staff (coordinates work and priorities), Researcher (finds and summarizes evidence), Writer (turns notes and sources into drafts), and Reviewer (checks work against requirements). Invite the user to describe a different role if they prefer. Do not offer a team. Ask only about the role in this opening turn; do not ask for their goal or mention a later follow-up yet. End the message there and wait for their reply.",
                    "After the user replies, ask one open-ended follow-up that invites a little detail about the specific thing they want to achieve. Tailor it to their answer, but do not provide another list or hard-code the follow-up wording. Then continue normally after they answer.",
                    "This agent already exists. Do not propose creating an agent or ask the user to approve its creation.",
                  ].join("\n\n"),
            idempotencyKey: runId,
            deliver: false,
            suppressCommandInterpretation: true,
            systemInputProvenance: {
              kind: "internal_system",
              sourceTool: setup ? "template_add_setup" : "agents_create_onboarding",
            },
          },
          respond: (...args) => {
            if (!response) {
              response = args;
              if (args[0]) {
                onStarted?.();
              }
            }
          },
        },
        undefined,
        {
          transcript: { display: false },
          ...(setup ? { templateSetup: true as const } : { toolsAllow: [] }),
          ...(opening === "template" ? { deferWorkspaceBootstrap: true as const } : {}),
        },
      ),
    );
    if (response && !response[0]) {
      throw new Error(formatErrorMessage(response[2]));
    }
    if (opening === "template") {
      const terminal = await runOutsideAsyncWorkScope(() =>
        waitForAgentJob({
          runId,
          source: "chat",
          timeoutMs: setup
            ? resolveAgentTimeoutMs({
                overrideMs:
                  resolveAgentTimeoutMs({ cfg: options.context.getRuntimeConfig() }) + 60_000,
              })
            : 120_000,
        }),
      );
      if (terminal?.status !== "ok" || terminal.terminalReply?.disposition !== "visible") {
        throw new Error(
          `Template opening did not produce a visible greeting: ${terminal?.error ?? terminal?.status ?? "timed out waiting for chat completion"}. The agent and conversation were kept.`,
        );
      }
    }
  } catch (error) {
    if (opening === "template") {
      throw error;
    }
    options.context.logGateway.warn(
      `could not start onboarding for agent ${agentId}: ${formatErrorMessage(error)}`,
    );
  } finally {
    stopModelRequestWatch?.();
  }
}

export async function startTemplateDependencyConversation(
  options: GatewayRequestHandlerOptions,
  agent: { agentId: string; sessionKey: string },
  report: TemplateSetupReport,
): Promise<void> {
  await startAgentOnboardingConversation(
    options,
    agent.agentId,
    agent.sessionKey,
    "template",
    buildTemplateDependencyMessage(report),
  );
}
