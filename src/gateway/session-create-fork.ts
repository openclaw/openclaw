import { rememberCliForkRequester } from "../agents/cli-fork-requester.js";
import { captureGatewayForkRequester } from "../agents/tools/gateway-caller-context.js";
import { prepareSessionForkFromParent } from "../auto-reply/reply/session-fork.js";
import type { SessionEntry } from "../config/sessions.js";
import { runWithSessionEntryCreationPublication } from "../config/sessions/session-accessor.sqlite-entry-cache.js";
import type { SessionEntryCreationOperation } from "../config/sessions/session-accessor.sqlite-entry-cache.types.js";
import {
  isExplicitChatFork,
  type SessionEntryWithForkRequesterInput,
} from "../config/sessions/session-entry-lineage.js";
import { buildForkedGatewaySessionEntry } from "./session-create-fork-entry.js";
import { resolveSessionForkAdmission } from "./session-create-model-selection.js";
import type {
  CreateGatewaySessionParams,
  PreparedGatewaySessionLifecycle,
} from "./session-create-service.types.js";
import { invalidSessionRequest, unavailableSessionRequest } from "./session-request-error.js";
import type {
  GatewaySessionStoreTarget,
  GatewaySessionStoreTargetWithStore,
} from "./session-utils-store.types.js";

export async function prepareGatewaySessionFork(params: {
  request: Pick<
    CreateGatewaySessionParams,
    "cfg" | "creation" | "spawnDepth" | "forkFrom" | "loadGatewayModelCatalogSnapshot"
  >;
  target: GatewaySessionStoreTargetWithStore;
  entry: SessionEntry;
  existingEntry?: SessionEntry;
  parent: { entry: SessionEntry; target: GatewaySessionStoreTarget };
  commitGuard?: () => void;
  withCommit?: PreparedGatewaySessionLifecycle["withCommit"];
  creationOperation?: SessionEntryCreationOperation;
}) {
  const { request, target, parent, commitGuard, creationOperation } = params;
  const admission = await resolveSessionForkAdmission({
    explicitChatFork: isExplicitChatFork(
      target.canonicalKey,
      request.creation?.via,
      request.spawnDepth,
    ),
    cfg: request.cfg,
    agentId: target.agentId,
    sessionKey: target.canonicalKey,
    entry: params.entry,
    loadGatewayModelCatalogSnapshot: request.loadGatewayModelCatalogSnapshot,
  });
  const transcriptSourceId = parent.entry.sessionId;
  const forkFromParent = async (assertSourceCurrent?: () => void) =>
    await prepareSessionForkFromParent({
      parentEntry: parent.entry,
      agentId: parent.target.agentId,
      ...(commitGuard || assertSourceCurrent
        ? {
            commitGuard: () => {
              commitGuard?.();
              assertSourceCurrent?.();
            },
          }
        : {}),
      parentSessionKey: parent.target.canonicalKey,
      sessionKey: target.canonicalKey,
      storePath: parent.target.storePath,
      ...admission,
      targetStorePath: target.storePath,
      ...(request.forkFrom ? { forkFrom: request.forkFrom } : {}),
    });
  const forkWithCreation = (assertSourceCurrent?: () => void) =>
    creationOperation
      ? runWithSessionEntryCreationPublication(creationOperation, () =>
          forkFromParent(assertSourceCurrent),
        )
      : forkFromParent(assertSourceCurrent);
  const fork = params.withCommit
    ? await params.withCommit(forkWithCreation)
    : await forkWithCreation();
  if (fork.status === "too-large") {
    return invalidSessionRequest(
      `parent session is too large to fork (${fork.decision.parentTokens}/${fork.decision.maxTokens} tokens)`,
    );
  }
  if (fork.status !== "prepared") {
    return unavailableSessionRequest("failed to fork parent chat history");
  }
  const entry: SessionEntryWithForkRequesterInput = buildForkedGatewaySessionEntry(
    params.entry,
    fork.transcript,
    { sessionKey: parent.target.canonicalKey, entry: parent.entry },
    params.existingEntry,
  );
  if (request.creation?.via === "spawn") {
    const requester = captureGatewayForkRequester(
      parent.target.canonicalKey,
      parent.target.agentId,
    );
    entry.forkRequesterUserEntryId = requester?.userEntryId;
    rememberCliForkRequester(target, entry, requester);
  }
  const sameStoreFork =
    parent.target.agentId === target.agentId &&
    parent.target.storePath === target.storePath &&
    !parent.entry.incognito &&
    !entry.incognito &&
    transcriptSourceId === parent.entry.sessionId &&
    transcriptSourceId !== entry.sessionId;
  return {
    ok: true as const,
    transcriptEvents: fork.events,
    ...(sameStoreFork && transcriptSourceId ? { transcriptSourceId } : {}),
    entry,
  };
}
