import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../../../packages/gateway-protocol/src/client-info.js";
import type {
  ModelCatalogScope,
  ModelsListResult,
  ModelsSnapshotEvent,
  SessionsResolveResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import { listAgentIds } from "../../../agents/agent-scope-config.js";
import { racePromiseWithAbortSignal } from "../../../infra/abort-signal.js";
import { normalizeAgentId } from "../../../routing/session-key.js";
import { resolveGatewayAgentSelectionState } from "../../agent-list.js";
import type { createGatewayAuthenticatedRequestDispatcher } from "./authenticated-request-dispatch.js";
import type { GatewayWsMessageHandlerParams } from "./message-handler-types.js";

// Process-local, not lifecycle-local. Even an in-process restart recomputes
// the authorized projection before accepting a receipt.
const revisionKey = randomBytes(32);

/** Bootstrap uses ordinary request admission and delivery authority, including deferred identity. */
export async function publishConnectModelCatalog(
  handler: Pick<
    GatewayWsMessageHandlerParams,
    "getClient" | "startupMethodsReady" | "connId" | "buildRequestContext" | "send"
  >,
  dispatcher: ReturnType<typeof createGatewayAuthenticatedRequestDispatcher>,
  knownRevision?: string,
): Promise<void> {
  const client = handler.getClient();
  const requestedScope = client?.connect.modelCatalog;
  if (
    !client ||
    client.internal?.publicationTransport ||
    !hasGatewayClientCap(client.connect.caps, GATEWAY_CLIENT_CAPS.MODEL_CATALOG_SNAPSHOT) ||
    !requestedScope
  ) {
    return;
  }
  // Hello can precede catalog preparation; this one-shot publication must not lose its request.
  if (handler.startupMethodsReady) {
    await racePromiseWithAbortSignal(handler.startupMethodsReady, client.connectionSignal);
  }
  let scope: ModelCatalogScope;
  if ("shortId" in requestedScope) {
    const resolveRequest = {
      type: "req" as const,
      id: `catalog-session:${handler.connId}`,
      method: "sessions.resolve",
      params: requestedScope,
    };
    const resolution: { value?: SessionsResolveResult } = {};
    await dispatcher.dispatch(
      resolveRequest,
      client,
      Buffer.byteLength(JSON.stringify(resolveRequest)),
      undefined,
      (frame) => {
        if (!frame.ok) {
          return handler.send(frame);
        }
        // SAFETY: The registered sessions.resolve handler owns this response contract.
        resolution.value = frame.payload as SessionsResolveResult;
        return { kind: "sent" };
      },
    );
    const resolved = resolution.value;
    if (!resolved?.ok) {
      return;
    }
    scope = { agentId: resolved.agentId, sessionKey: resolved.key };
  } else if (requestedScope.sessionKey) {
    scope = requestedScope;
  } else {
    const cfg = handler.buildRequestContext().getRuntimeConfig();
    const requestedAgentId = requestedScope.agentId
      ? normalizeAgentId(requestedScope.agentId)
      : undefined;
    scope = {
      agentId:
        requestedAgentId && listAgentIds(cfg).includes(requestedAgentId)
          ? requestedAgentId
          : resolveGatewayAgentSelectionState(cfg).defaultId,
    };
  }
  const request = {
    type: "req" as const,
    id: `catalog:${handler.connId}`,
    method: "models.list",
    params: { ...scope, view: "configured" },
  };
  return dispatcher.dispatch(
    request,
    client,
    Buffer.byteLength(JSON.stringify(request)),
    undefined,
    (frame) => {
      if (!frame.ok) {
        return handler.send(frame);
      }
      // The authenticated dispatcher owns both the projection and delivery authorization.
      // SAFETY: A successful models.list dispatch returns the catalog projection.
      const catalog = frame.payload as ModelsListResult;
      const { connect, recoveryScope } = client;
      const identity = client.preparedRecipientProfileId ?? client.authenticatedUserId;
      const revision =
        knownRevision !== undefined && recoveryScope && (connect.device?.id || identity)
          ? createHmac("sha256", revisionKey)
              .update(
                // Cooldown expiry is an absolute deadline, not a clock sample.
                // Hash readiness and discovery state too: the UI consumes both.
                stableStringify([
                  recoveryScope,
                  connect.device?.id,
                  identity,
                  connect.role,
                  connect.scopes?.toSorted(),
                  client.authPolicy?.grantGeneration,
                  requestedScope,
                  request.params,
                  catalog,
                ]),
              )
              .digest("base64url")
          : undefined;
      const payload: ModelsSnapshotEvent =
        revision &&
        knownRevision &&
        Buffer.byteLength(knownRevision) === revision.length &&
        timingSafeEqual(Buffer.from(revision), Buffer.from(knownRevision))
          ? { target: requestedScope, scope, unchanged: true, revision }
          : { target: requestedScope, scope, catalog, ...(revision ? { revision } : {}) };
      return handler.send({ type: "event", event: "models.snapshot", payload });
    },
  );
}
