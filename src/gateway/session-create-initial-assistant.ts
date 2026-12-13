import { normalizeOptionalAgentRuntimeId } from "../agents/agent-runtime-id.js";
import { prepareInitialAssistantTranscript } from "../config/sessions/session-accessor.sqlite-transcript-message-append.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../config/sessions/types.js";
import {
  AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE,
  isAgentHarnessSessionKey,
  isAgentHarnessSessionKeyOwnedBy,
} from "../sessions/agent-harness-session-key.js";
import type { CreateGatewaySessionParams } from "./session-create-service.types.js";
import { invalidSessionRequest, unavailableSessionRequest } from "./session-request-error.js";

export function validateSessionCreateTarget(
  key: string | undefined,
  entry: Pick<SessionEntry, "modelSelectionLocked"> | undefined,
  authorizedHarnessCreation: boolean,
) {
  if (
    key &&
    isAgentHarnessSessionKey(key) &&
    !authorizedHarnessCreation &&
    (!entry || entry.modelSelectionLocked === true)
  ) {
    return invalidSessionRequest(AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE);
  }
  return undefined;
}

export function validateNewOrdinarySessionTarget(
  params: Pick<CreateGatewaySessionParams, "deferInitialization" | "requireNewSession">,
  existingEntry: Pick<SessionEntry, "initializationPending"> | undefined,
) {
  if (
    !(params.deferInitialization || params.requireNewSession) ||
    existingEntry === undefined ||
    existingEntry.initializationPending === true
  ) {
    return undefined;
  }
  return {
    ...invalidSessionRequest(
      params.deferInitialization
        ? "deferred initialization requires a new ordinary session"
        : "session creation requires a new ordinary session",
    ),
    existingSessionConflict: true as const,
  };
}

type FreshSessionConstraints = {
  params: Pick<
    CreateGatewaySessionParams,
    | "initialEntry"
    | "initialCatalogContinuation"
    | "initialAssistantMessage"
    | "fork"
    | "atomicInitialization"
    | "deferInitialization"
    | "requireNewSession"
    | "deviceFolder"
    | "catalogTarget"
  >;
  existingEntry: Pick<SessionEntry, "initializationPending" | "deviceFolder"> | undefined;
  sessionKey: string;
  hasWorkspacePreparation: boolean;
  hasSpawnToolPolicy: boolean;
};

export function validateFreshSessionConstraints(
  input: FreshSessionConstraints,
): (ReturnType<typeof invalidSessionRequest> & { existingSessionConflict?: true }) | undefined {
  const { params, existingEntry } = input;
  if (!params.initialEntry && existingEntry?.initializationPending === true) {
    return unavailableSessionRequest(
      `Session ${input.sessionKey} is still initializing; retry creation later.`,
    );
  }
  if (
    params.initialAssistantMessage &&
    (existingEntry !== undefined ||
      params.fork === true ||
      params.atomicInitialization === true ||
      params.deferInitialization === true ||
      params.initialEntry?.initializationPending === true)
  ) {
    return invalidSessionRequest(
      "initial assistant transcript requires a new session without fork or deferred initialization",
    );
  }
  const newOrdinarySessionError = validateNewOrdinarySessionTarget(params, existingEntry);
  if (newOrdinarySessionError) {
    return newOrdinarySessionError;
  }
  if ((params.initialEntry || params.initialCatalogContinuation) && existingEntry !== undefined) {
    return invalidSessionRequest("trusted initial session state requires a new session");
  }
  if (
    params.deviceFolder &&
    existingEntry !== undefined &&
    (existingEntry.deviceFolder?.deviceId !== params.deviceFolder.deviceId ||
      existingEntry.deviceFolder.path !== params.deviceFolder.path)
  ) {
    return invalidSessionRequest("device folder requires a new session or its original folder");
  }
  if (params.catalogTarget && existingEntry !== undefined) {
    return invalidSessionRequest("catalog session target requires a new session");
  }
  if (input.hasWorkspacePreparation && existingEntry !== undefined) {
    return invalidSessionRequest("workspace preparation requires a new session");
  }
  if (input.hasSpawnToolPolicy && existingEntry !== undefined) {
    return invalidSessionRequest("spawn tool policy requires a new session");
  }
  return undefined;
}

export function withInitialSessionTranscript<T extends object>(
  result: T,
  entry: SessionEntry,
  params: Pick<
    CreateGatewaySessionParams,
    "initialEntry" | "initialAssistantMessage" | "initialCatalogContinuation"
  >,
  options: { cwd: string | undefined; isNew: boolean },
) {
  const message = params.initialAssistantMessage;
  if (
    options.isNew &&
    !entry.initializationPending &&
    !params.initialEntry &&
    !message &&
    !params.initialCatalogContinuation
  ) {
    entry.totalTokens = 0;
    entry.totalTokensFresh = true;
    entry.totalTokensVersion = SESSION_TOTAL_TOKENS_VERSION;
  }
  return {
    ...result,
    entry,
    ...(message
      ? {
          transcriptEvents: prepareInitialAssistantTranscript({
            ...message,
            sessionId: entry.sessionId,
            cwd: options.cwd,
          }),
        }
      : {}),
  };
}

export function resolveSessionCreateTrustedOwners(
  params: CreateGatewaySessionParams,
  explicitTargetKey: string | undefined,
) {
  const authorizedHarnessCreation = Boolean(
    explicitTargetKey &&
    params.initialEntry &&
    normalizeOptionalAgentRuntimeId(params.authorizedAgentHarnessId) ===
      normalizeOptionalAgentRuntimeId(params.initialEntry.agentHarnessId) &&
    isAgentHarnessSessionKeyOwnedBy(explicitTargetKey, params.authorizedAgentHarnessId),
  );
  const authorizedPluginCreation = Boolean(
    explicitTargetKey &&
    params.initialEntry?.pluginOwnerId &&
    params.authorizedPluginId === params.initialEntry.pluginOwnerId,
  );
  return { authorizedHarnessCreation, authorizedPluginCreation };
}
