import { stableStringify } from "@openclaw/normalization-core";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import {
  ErrorCodes,
  SESSION_CREATE_IDEMPOTENCY_RETENTION_MS,
  errorShape,
  missingScopeErrorShape,
} from "../../../packages/gateway-protocol/src/index.js";
import { getOrCreateWeakOwnerMap } from "../../shared/weak-owner-map.js";
import { DEDUPE_MAX } from "../server-constants.js";
import { projectSessionFastModeEntryResult } from "../session-fast-mode-presentation.js";
import type { GatewayInflightResult } from "./inflight.js";
import { respondError } from "./response.js";
import { bindGatewayRequestHandlerMutationAuthority } from "./session-mutation-guards.js";
import type {
  GatewayRequestContext,
  GatewayRequestHandler,
  GatewayRequestHandlerOptions,
  RespondFn,
} from "./types.js";

type SessionCreateAuthorization = { role: string | null; scopes: readonly string[] };
type SessionCreateEntry = {
  requestIdentity: string;
  authorization: SessionCreateAuthorization;
  expiresAt: number;
  state:
    | {
        kind: "inflight";
        work: Promise<GatewayInflightResult>;
        canRetry: () => boolean;
      }
    | { kind: "completed"; work: Promise<GatewayInflightResult> };
};

const sessionCreatesByContext = new WeakMap<
  GatewayRequestContext,
  Map<string, Map<string, SessionCreateEntry>>
>();

function requestSourceEnded({ client, signal }: GatewayRequestHandlerOptions): boolean {
  return Boolean(signal?.aborted || client?.invalidated || client?.connectionSignal?.aborted);
}

export function idempotentSessionCreate(
  handler: GatewayRequestHandler,
  replay?: (
    request: GatewayRequestHandlerOptions,
    result: GatewayInflightResult | undefined,
  ) => Promise<GatewayInflightResult | undefined>,
): GatewayRequestHandler {
  const create: GatewayRequestHandler = async (request) => {
    const respond: RespondFn = (...args) => {
      if (args[0] && args.length > 1) {
        args[1] = projectSessionFastModeEntryResult(args[1], request.client);
      }
      request.respond(...args);
    };
    const idempotencyKey = request.params.idempotencyKey;
    if (typeof idempotencyKey !== "string" || !idempotencyKey) {
      await handler(
        bindGatewayRequestHandlerMutationAuthority(request, { ...request, respond }, undefined),
      );
      return;
    }
    // Hosted tools retain a live operator source without impersonating a human connection.
    const operatorAuthority = request.client?.internal?.operatorRunAuthority;
    operatorAuthority?.assertCurrent();
    const principal =
      request.client?.authenticatedUserProfile?.profileId ??
      request.client?.authenticatedUserId ??
      operatorAuthority?.profileId;
    const deviceId = request.client?.connect.device?.id?.trim();
    if (!principal && !deviceId) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "idempotent session creation requires an authenticated principal or device identity",
      );
      return;
    }
    const owner = principal ? `principal:${principal}` : `device:${deviceId}`;
    const entriesByOwner = getOrCreateWeakOwnerMap(sessionCreatesByContext, request.context);
    const now = Date.now();
    let retainedEntryCount = 0;
    for (const [entryOwner, ownerEntries] of entriesByOwner) {
      for (const [key, entry] of ownerEntries) {
        if (entry.state.kind === "completed" && entry.expiresAt <= now) {
          ownerEntries.delete(key);
        }
      }
      if (ownerEntries.size === 0) {
        entriesByOwner.delete(entryOwner);
      } else {
        retainedEntryCount += ownerEntries.size;
      }
    }
    let entries = entriesByOwner.get(owner);
    const requestIdentity = sha256Hex(stableStringify(request.params));
    const authorization: SessionCreateAuthorization = {
      role: request.client?.connect.role ?? null,
      scopes: request.client?.connect.scopes?.toSorted() ?? [],
    };
    const existing = entries?.get(idempotencyKey);
    if (existing) {
      if (existing.requestIdentity !== requestIdentity) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "session creation idempotency key was reused with different parameters",
        );
        return;
      }
      if (existing.authorization.role !== authorization.role) {
        respondError(
          respond,
          ErrorCodes.FORBIDDEN,
          "session creation authorization changed; start again",
        );
        return;
      }
      const missingScope = existing.authorization.scopes.find(
        (scope) => !authorization.scopes.includes(scope),
      );
      if (missingScope) {
        respond(
          false,
          undefined,
          missingScopeErrorShape({
            missingScope,
            requiredScopes: existing.authorization.scopes,
          }),
        );
        return;
      }
      const { state } = existing;
      let result = await state.work.catch(() => undefined);
      if (
        !result?.ok &&
        state.kind === "inflight" &&
        state.canRetry() &&
        !requestSourceEnded(request)
      ) {
        return await create(request);
      }
      if (replay && existing.state.kind === "completed") {
        result = (await replay(request, result)) ?? result;
      }
      result ??= await state.work;
      respond(result.ok, result.payload, result.error, {
        ...result.meta,
        cached: true,
      });
      return;
    }
    // Reserve a full owner's capacity for other principals while bounding process-wide state.
    if ((entries?.size ?? 0) >= DEDUPE_MAX || retainedEntryCount >= DEDUPE_MAX * 2) {
      respondError(
        respond,
        ErrorCodes.UNAVAILABLE,
        "session creation capacity is full; retry later",
      );
      return;
    }
    if (!entries) {
      entries = new Map();
      entriesByOwner.set(owner, entries);
    }
    let effectsStarted = false;
    const settle = (succeeded: boolean) => {
      if (succeeded || (effectsStarted && requestSourceEnded(request))) {
        entry.expiresAt = Date.now() + SESSION_CREATE_IDEMPOTENCY_RETENTION_MS;
        entry.state = { kind: "completed", work };
        return;
      }
      entries.delete(idempotencyKey);
      if (entries.size === 0) {
        entriesByOwner.delete(owner);
      }
    };
    // The entry is installed before work begins; in-flight identity is never TTL/cap-evictable.
    const work = Promise.resolve().then(async (): Promise<GatewayInflightResult> => {
      try {
        let result: GatewayInflightResult | undefined;
        await handler(
          bindGatewayRequestHandlerMutationAuthority(
            request,
            {
              ...request,
              markSessionCreateEffects: () => {
                effectsStarted = true;
              },
              respond: (ok, payload, error, meta) => {
                result = { ok, payload, error, meta };
              },
            },
            undefined,
          ),
        );
        result ??= {
          ok: false,
          error: errorShape(ErrorCodes.UNAVAILABLE, "session creation was interrupted"),
        };
        settle(result.ok);
        return result;
      } catch (error) {
        settle(false);
        throw error;
      }
    });
    const entry: SessionCreateEntry = {
      requestIdentity,
      authorization,
      expiresAt: now + SESSION_CREATE_IDEMPOTENCY_RETENTION_MS,
      state: {
        kind: "inflight",
        work,
        canRetry: () => !effectsStarted && requestSourceEnded(request),
      },
    };
    entries.set(idempotencyKey, entry);
    const result = await work;
    respond(result.ok, result.payload, result.error, result.meta);
  };
  return create;
}
