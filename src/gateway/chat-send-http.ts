import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isDeepStrictEqual } from "node:util";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../packages/gateway-protocol/src/client-info.js";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/index.js";
import { validateChatSendParams } from "../../packages/gateway-protocol/src/validators/conversations.js";
import { getRuntimeConfig } from "../config/io.js";
import {
  isPairedDeviceTokenIdentityCurrent,
  resolveAuthenticatedDeviceTokenIdentity,
} from "../infra/device-pairing-identity.js";
import { isPublishedPairedDeviceTokenExact } from "../infra/device-pairing-publication.js";
import { loadPairedDevicePairingStoreRecordReadOnly } from "../infra/device-pairing-store-readonly.js";
import { resolveHostAccountName } from "../infra/host-account-name.js";
import { isRequestBodyLimitError, readRequestBodyWithLimit } from "../infra/http-body.js";
import { sendHttpRequestRejection } from "../infra/http-request-lifecycle.js";
import { GatewayRequestAuthorityExpiredError } from "../infra/operator-authority-error.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runOutsideAsyncWorkScope } from "../shared/async-work-scope.js";
import { extractAssistantPhaseText } from "../shared/chat-message-content.js";
import { CHAT_REPLY_HTTP_PATH } from "../shared/chat-send-http-proof.js";
import { isIncognitoSessionKey } from "../shared/incognito-session-key.js";
import { intersectOperatorScopes } from "../shared/operator-scope-compat.js";
import { ensureCanonicalGatewayOwnerProfile } from "../state/user-profile-writes.js";
import { captureGatewayAuthPolicy, isGatewayAuthPolicyCurrent } from "./auth-policy.js";
import { authorizeWsControlUiGatewayConnect } from "./auth.js";
import { buildAuthenticatedOperatorClientFields } from "./authenticated-operator-client.js";
import { createChatSendHttpAdmission } from "./chat-send-http-admission.js";
import { CONTROL_UI_OPERATOR_SCOPES } from "./control-ui-bootstrap-contract.js";
import { prepareGatewayRecipientProfile } from "./expected-profile.js";
import { shouldUseGatewayOwnerProfile } from "./gateway-owner-profile.js";
import { authorizeSignedChatDevice, resolveHttpBrowserOriginPolicy } from "./http-auth-utils.js";
import {
  sendJson,
  sendMethodNotAllowed,
  sendMissingScopeForbidden,
  sendUnauthorized,
} from "./http-common.js";
import type { GatewayHttpRequestAuthOptions } from "./http-request-authority.js";
import { authorizeOperatorScopesForMethod } from "./method-scopes.js";
import { hasCurrentGatewayOperatorAccess } from "./operator-access-policy.js";
import { resolveAcceptedBrowserOrigin } from "./origin-check.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/types.js";
import { prepareGatewayConnectOperatorAccess } from "./server/ws-connection/connect-operator-access.js";
import { resolveGatewayOperatorAdmission } from "./server/ws-connection/connect-operator-admission.js";
import { resolveAuthenticatedProfile } from "./server/ws-connection/connect-user-profile.js";
import { resolveSharedGatewaySessionGeneration } from "./server/ws-shared-generation.js";

const proxyLog = createSubsystemLogger("gateway/chat-http");
const MAX_BODY_BYTES = 1024 * 1024;
const OPENING_SEND_FIELDS = new Set([
  "sessionKey",
  "sessionId",
  "agentId",
  "expectedSessionId",
  "message",
  "idempotencyKey",
  "deliver",
]);
const invalid = { ok: false, error: { message: "Invalid chat send request" } };

export function createChatSendHttpHandler() {
  const verify = createChatSendHttpAdmission();
  const replyCustody = new Map<string, { binding: string; acceptedAt: number; expires: number }>();
  return async (
    req: IncomingMessage,
    res: ServerResponse,
    opts: GatewayHttpRequestAuthOptions,
    context: GatewayRequestContext | undefined,
    readReply = false,
  ): Promise<true> => {
    const receivedAt = Date.now();
    const method = readReply ? "chat.history" : "chat.send";
    res.setHeader("cache-control", "no-store");
    if (req.method !== "POST") {
      sendMethodNotAllowed(res);
      return true;
    }
    const cfg = opts.cfg ?? getRuntimeConfig();
    const currentConfig = opts.getRuntimeConfig ?? getRuntimeConfig;
    const audience = resolveAcceptedBrowserOrigin({ req, cfg });
    if (!audience || new URL(audience).host !== req.headers.host?.toLowerCase()) {
      sendUnauthorized(res);
      return true;
    }
    const auth = opts.getResolvedAuth?.() ?? opts.auth;
    const useProxy = auth.mode === "trusted-proxy" && req.headers.authorization === undefined;
    const trustedProxies = opts.trustedProxies ?? cfg.gateway?.trustedProxies;
    const proxy = useProxy
      ? await authorizeWsControlUiGatewayConnect({
          auth,
          req,
          trustedProxies,
          allowRealIpFallback: opts.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
          rateLimiter: opts.rateLimiter,
          browserOriginPolicy: resolveHttpBrowserOriginPolicy(req, cfg),
        })
      : undefined;
    if (
      useProxy &&
      (!proxy?.ok ||
        proxy.method !== "trusted-proxy" ||
        !proxy.user?.trim() ||
        proxy.delegation ||
        proxy.openclawId ||
        !audience.startsWith("https://"))
    ) {
      sendUnauthorized(res);
      return true;
    }
    const device = useProxy
      ? await (async () => {
          const id = req.headers["x-openclaw-device-id"];
          if (typeof id !== "string" || !/^[a-f0-9]{64}$/u.test(id)) {
            return null;
          }
          const paired = await loadPairedDevicePairingStoreRecordReadOnly(id);
          const grant = paired?.tokens?.operator;
          if (!paired || !grant || grant.person || paired.approvedVia !== "trusted-proxy") {
            return null;
          }
          // The signed key proves possession. The server-side token generation is
          // only a revocation check; it is not presented or used as proxy auth.
          const identity = resolveAuthenticatedDeviceTokenIdentity(paired, {
            role: "operator",
            publicKey: paired.publicKey,
            token: grant.token,
            scopes: grant.scopes,
          });
          return identity
            ? {
                identity,
                publicKey: paired.publicKey,
                clientId: paired.clientId,
                scopes: grant.scopes,
                sharedGeneration: resolveSharedGatewaySessionGeneration(auth, trustedProxies),
              }
            : null;
        })()
      : await authorizeSignedChatDevice({ ...opts, req, res });
    if (!device) {
      if (useProxy) {
        sendUnauthorized(res);
      }
      return true;
    }
    if (device.clientId !== GATEWAY_CLIENT_IDS.CONTROL_UI) {
      sendUnauthorized(res);
      return true;
    }
    const deviceScopes = intersectOperatorScopes(CONTROL_UI_OPERATOR_SCOPES, device.scopes);
    let scopes = deviceScopes;
    const scopeAuth = authorizeOperatorScopesForMethod(method, scopes);
    if (!scopeAuth.allowed) {
      sendMissingScopeForbidden(res, scopeAuth.missingScope);
      return true;
    }
    let rawBody: Buffer;
    try {
      rawBody = Buffer.from(
        await readRequestBodyWithLimit(req, {
          maxBytes: readReply ? 4096 : MAX_BODY_BYTES,
          timeoutMs: 60_000,
          encoding: "latin1",
          destroyOnLimit: false,
        }),
        "latin1",
      );
    } catch (error) {
      if (!isRequestBodyLimitError(error)) {
        throw error;
      }
      if (error.code !== "CONNECTION_CLOSED") {
        await sendHttpRequestRejection(
          req,
          res,
          error.statusCode,
          JSON.stringify(invalid),
          "application/json",
        );
      }
      return true;
    }
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
    } catch {
      sendJson(res, 400, invalid);
      return true;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(res, 400, invalid);
      return true;
    }
    const { expectedProfileId, ...wireParams } = body as Record<string, unknown>;
    const replyShapeValid =
      !readReply ||
      (Object.keys(wireParams).every((key) =>
        ["sessionKey", "sessionId", "agentId", "idempotencyKey"].includes(key),
      ) &&
        [wireParams.sessionKey, wireParams.sessionId, wireParams.idempotencyKey].every(
          (value) => typeof value === "string" && value.trim() && value.length <= 512,
        ));
    const params = readReply
      ? { ...wireParams, expectedSessionId: wireParams.sessionId, message: "Reply read" }
      : wireParams;
    if (
      typeof expectedProfileId !== "string" ||
      !expectedProfileId.trim() ||
      expectedProfileId.length > 256 ||
      !replyShapeValid ||
      !validateChatSendParams(params) ||
      !params.expectedSessionId?.trim() ||
      Object.keys(params).some((key) => !OPENING_SEND_FIELDS.has(key)) ||
      (params.sessionId !== undefined && params.sessionId !== params.expectedSessionId) ||
      params.deliver === true ||
      isIncognitoSessionKey(params.sessionKey) ||
      !params.message.trim() ||
      params.message.trimStart().startsWith("/")
    ) {
      sendJson(res, 400, invalid);
      return true;
    }
    const { idempotencyKey, sessionKey } = params;
    if (
      !verify({
        headers: req.headers,
        path: readReply ? CHAT_REPLY_HTTP_PATH : undefined,
        audience,
        device: device.identity,
        registeredPublicKey: device.publicKey,
        sessionKey,
        idempotencyKey,
        rawBody,
      })
    ) {
      sendUnauthorized(res);
      return true;
    }
    if (!context) {
      sendJson(res, 503, { ok: false });
      return true;
    }
    // An ordinary WS device-token connection has no verified external login.
    // With named roles configured, it cannot synthesize an owner profile.
    if (
      !proxy &&
      !shouldUseGatewayOwnerProfile({
        role: "operator",
        authMethod: "device-token",
        rolesConfigured: Boolean(cfg.gateway?.roles?.default),
      })
    ) {
      sendUnauthorized(res);
      return true;
    }
    const authPolicy = captureGatewayAuthPolicy(cfg, {
      role: "operator",
      authMethod: proxy ? "trusted-proxy" : "device-token",
      verifiedIdentity: proxy?.user,
      authModeOverride: auth.modeSource === "override" ? auth.mode : undefined,
    });
    const policyCurrent = () => {
      const current = currentConfig();
      return (
        isGatewayAuthPolicyCurrent(authPolicy, current) &&
        (!device.sharedGeneration ||
          device.sharedGeneration ===
            context.sharedGatewaySessionGenerationState?.requiredGeneration) &&
        isDeepStrictEqual(cfg.gateway?.roles, current.gateway?.roles) &&
        resolveAcceptedBrowserOrigin({ req, cfg: current }) === audience
      );
    };
    const proxyPairingCurrent = () =>
      !proxy || isPublishedPairedDeviceTokenExact(device.identity, "operator", device.scopes);
    const admission = proxy
      ? await resolveGatewayOperatorAdmission({
          context: {
            configSnapshot: cfg,
            handler: { upgradeReq: req, connId: "http-chat", logWsControl: proxyLog },
          },
          state: {
            role: "operator",
            scopes,
            authResult: proxy,
            authMethod: "trusted-proxy",
            authPolicy,
          },
          authenticatedUserId: proxy.user?.trim(),
          shouldTrackPresence: false,
          assertCurrent: () => {
            if (!policyCurrent() || !proxyPairingCurrent()) {
              throw new GatewayRequestAuthorityExpiredError();
            }
          },
        })
      : undefined;
    const prepared = proxy
      ? admission?.preparedProfile
      : await (async () => {
          const owner = await ensureCanonicalGatewayOwnerProfile(resolveHostAccountName);
          return resolveAuthenticatedProfile(owner.id, owner.updatedAt);
        })();
    if (admission) {
      // Identity-derived scopes cannot extend the approved device ceiling on HTTP.
      scopes = intersectOperatorScopes(admission.scopes, deviceScopes);
    }
    if (!prepared || prepared.profile.profileId !== expectedProfileId || !policyCurrent()) {
      sendUnauthorized(res);
      return true;
    }
    const admittedScope = authorizeOperatorScopesForMethod(method, scopes);
    if (!admittedScope.allowed) {
      sendMissingScopeForbidden(res, admittedScope.missingScope);
      return true;
    }

    const client: GatewayClient = {
      connId: `http-chat:${randomUUID()}`,
      connect: {
        minProtocol: PROTOCOL_VERSION,
        maxProtocol: PROTOCOL_VERSION,
        role: "operator",
        scopes,
        client: {
          id: GATEWAY_CLIENT_IDS.CONTROL_UI,
          mode: GATEWAY_CLIENT_MODES.WEBCHAT,
          version: "http",
          platform: "web",
        },
        device: {
          id: device.identity.deviceId,
          publicKey: device.publicKey,
          signature: "",
          nonce: "",
          signedAt: receivedAt,
        },
      },
      isDeviceTokenAuth: !proxy,
      usesSharedGatewayAuth: device.sharedGeneration !== undefined,
      sharedGatewaySessionGeneration: device.sharedGeneration,
      authPolicy,
      authenticatedUserProfile: prepared.profile,
      internal: buildAuthenticatedOperatorClientFields({
        clientId: GATEWAY_CLIENT_IDS.CONTROL_UI,
        scopes,
        deviceSource: proxy ? null : device.identity,
        deviceScopes: device.scopes,
      }),
    };
    prepareGatewayConnectOperatorAccess(client);
    prepareGatewayRecipientProfile(client, { identity: prepared.recipient });
    const hasCurrentClientAuthority = () =>
      policyCurrent() &&
      proxyPairingCurrent() &&
      prepared.authority.isCurrent() &&
      hasCurrentGatewayOperatorAccess(client.internal?.operatorAccessAuthority);
    const checkDevice = async () =>
      isPairedDeviceTokenIdentityCurrent(
        await loadPairedDevicePairingStoreRecordReadOnly(device.identity.deviceId),
        "operator",
        device.identity,
        device.scopes,
      );
    if (!(await checkDevice()) || !hasCurrentClientAuthority()) {
      sendUnauthorized(res);
      return true;
    }
    const binding = JSON.stringify([
      expectedProfileId,
      device.identity.deviceId,
      device.identity.key,
      sessionKey,
      params.expectedSessionId,
      params.agentId ?? null,
    ]);
    if (readReply) {
      const custody = replyCustody.get(idempotencyKey);
      if (!custody || custody.expires <= Date.now() || custody.binding !== binding) {
        sendUnauthorized(res);
        return true;
      }
      await handleGatewayRequest({
        req: {
          type: "req",
          id: randomUUID(),
          method,
          expectedProfileId,
          params: {
            sessionKey,
            ...(params.agentId ? { agentId: params.agentId } : {}),
            limit: 40,
            maxBytes: 64 * 1024,
          },
        },
        client,
        isWebchatConnect: () => true,
        context,
        hasCurrentClientAuthority,
        respond: (ok, payload) => {
          if (res.destroyed || res.writableEnded) {
            return;
          }
          const history = payload as { sessionId?: string; messages?: unknown[] } | undefined;
          if (
            !ok ||
            !hasCurrentClientAuthority() ||
            history?.sessionId !== params.expectedSessionId
          ) {
            sendUnauthorized(res);
            return;
          }
          const result = context.dedupe.get(`chat:${idempotencyKey}`);
          const terminal = result && result.ts >= custody.acceptedAt ? result : undefined;
          const status = (terminal?.payload as { status?: string } | undefined)?.status;
          const messages =
            terminal?.ok && (status === "ok" || status === "completed")
              ? (history?.messages ?? []).filter((row) => {
                  const message = row as {
                    role?: string;
                    __openclaw?: { runId?: string; id?: string };
                  } | null;
                  return (
                    message?.role === "assistant" &&
                    message.__openclaw?.runId === idempotencyKey &&
                    typeof message.__openclaw.id === "string" &&
                    Boolean(extractAssistantPhaseText(message))
                  );
                })
              : [];
          sendJson(res, 200, {
            ok: true,
            payload: messages.length
              ? { status: "final", messages }
              : { status: terminal && !terminal.ok ? "failed" : "pending" },
          });
        },
      });
      return true;
    }
    context.logGateway.info(
      `chat.send receipt transport=http key=${JSON.stringify(idempotencyKey)} receivedAtMs=${receivedAt}`,
    );
    // The shared chat handler retains Gateway work through terminal persistence.
    // Do not attach it to the HTTP request scope, which closes after the ACK.
    await runOutsideAsyncWorkScope(() =>
      handleGatewayRequest({
        req: { type: "req", id: randomUUID(), method: "chat.send", expectedProfileId, params },
        client,
        isWebchatConnect: () => true,
        context,
        hasCurrentClientAuthority,
        respond: (ok, payload, error, meta) => {
          const ack = payload as { runId?: string; status?: string } | undefined;
          if (ok && ack?.runId === idempotencyKey && ack.status === "started" && !meta?.cached) {
            if (replyCustody.size >= 1024) {
              for (const [key, record] of replyCustody) {
                if (record.expires <= Date.now()) {
                  replyCustody.delete(key);
                }
              }
            }
            if (replyCustody.size < 1024 && !replyCustody.has(idempotencyKey)) {
              replyCustody.set(idempotencyKey, {
                binding,
                acceptedAt: Date.now(),
                expires: Date.now() + 180_000,
              });
            }
          }
          if (!res.destroyed && !res.writableEnded) {
            sendJson(res, ok ? 200 : 409, { ok, payload, error });
          }
        },
      }),
    );
    return true;
  };
}
