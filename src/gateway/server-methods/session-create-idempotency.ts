import { stableStringify } from "@openclaw/normalization-core";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import {
  ErrorCodes,
  SESSION_CREATE_IDEMPOTENCY_RETENTION_MS,
  errorShape,
  missingScopeErrorShape,
  type ErrorShape,
} from "../../../packages/gateway-protocol/src/index.js";
import { getOrCreateWeakOwnerMap } from "../../shared/weak-owner-map.js";
import { DEDUPE_MAX } from "../server-constants.js";
import { projectSessionFastModeEntryResult } from "../session-fast-mode-presentation.js";
import type { GatewayInflightResult } from "./inflight.js";
import { respondError } from "./response.js";
import { bindGatewayRequestHandlerMutationAuthority } from "./session-mutation-guards.js";
import type {
  GatewayClient,
  GatewayRequestContext,
  GatewayRequestHandler,
  GatewayRequestHandlerOptions,
  RespondFn,
} from "./types.js";

export type SessionCreateAuthorization = { role: string | null; scopes: readonly string[] };
type SessionCreateEntry = {
  requestIdentity: string;
  authorization: SessionCreateAuthorization;
  expiresAt: number;
  state:
    | { kind: "inflight"; work: Promise<GatewayInflightResult> }
    | { kind: "completed"; result: GatewayInflightResult };
};

const sessionCreatesByContext = new WeakMap<
  GatewayRequestContext,
  Map<string, Map<string, SessionCreateEntry>>
>();

export function resolveSessionCreateIdempotencyIdentity(
  client: GatewayClient | null | undefined,
  params: unknown,
): { owner: string; requestIdentity: string; authorization: SessionCreateAuthorization } | null {
  // Hosted tools retain a live operator source without impersonating a human connection.
  const principal =
    client?.authenticatedUserProfile?.profileId ??
    client?.authenticatedUserId ??
    client?.internal?.operatorRunAuthority?.profileId;
  const deviceId = client?.connect.device?.id?.trim();
  if (!principal && !deviceId) {
    return null;
  }
  return {
    owner: principal ? `principal:${principal}` : `device:${deviceId}`,
    requestIdentity: sha256Hex(stableStringify(params)),
    authorization: {
      role: client?.connect.role ?? null,
      scopes: client?.connect.scopes?.toSorted() ?? [],
    },
  };
}

export function validateSessionCreateReplayMatch(
  stored: { requestIdentity: string; authorization: SessionCreateAuthorization },
  current: { requestIdentity: string; authorization: SessionCreateAuthorization },
): ErrorShape | undefined {
  if (stored.requestIdentity !== current.requestIdentity) {
    return errorShape(
      ErrorCodes.INVALID_REQUEST,
      "session creation idempotency key was reused with different parameters",
    );
  }
  if (stored.authorization.role !== current.authorization.role) {
    return errorShape(ErrorCodes.FORBIDDEN, "session creation authorization changed; start again");
  }
  const missingScope = stored.authorization.scopes.find(
    (s) => !current.authorization.scopes.includes(s),
  );
  return missingScope
    ? missingScopeErrorShape({ missingScope, requiredScopes: stored.authorization.scopes })
    : undefined;
}

function sweepExpiredEntries(
  entriesByOwner: Map<string, Map<string, SessionCreateEntry>>,
  now: number,
): number {
  let retained = 0;
  for (const [entryOwner, ownerEntries] of entriesByOwner) {
    for (const [key, entry] of ownerEntries) {
      if (entry.state.kind === "completed" && entry.expiresAt <= now) {
        ownerEntries.delete(key);
      }
    }
    if (ownerEntries.size === 0) {
      entriesByOwner.delete(entryOwner);
    } else {
      retained += ownerEntries.size;
    }
  }
  return retained;
}

export function idempotentSessionCreate(
  handler: GatewayRequestHandler,
  replay?: (
    request: GatewayRequestHandlerOptions,
    result: GatewayInflightResult,
  ) => Promise<GatewayInflightResult>,
): GatewayRequestHandler {
  return async (request) => {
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
    const identity = resolveSessionCreateIdempotencyIdentity(request.client, request.params);
    if (!identity) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "idempotent session creation requires an authenticated principal or device identity",
      );
      return;
    }
    const { owner, requestIdentity, authorization } = identity;
    const entriesByOwner = getOrCreateWeakOwnerMap(sessionCreatesByContext, request.context);
    const now = Date.now();
    let entries = entriesByOwner.get(owner);
    const deleteEntry = () => {
      entries?.delete(idempotencyKey);
      if (entries?.size === 0) {
        entriesByOwner.delete(owner);
        entries = undefined;
      }
    };
    let existing = entries?.get(idempotencyKey);
    if (existing?.state.kind === "completed" && existing.expiresAt <= now) {
      deleteEntry();
      existing = undefined;
    }
    if (existing) {
      const mismatch = validateSessionCreateReplayMatch(existing, identity);
      if (mismatch) {
        respond(false, undefined, mismatch);
        return;
      }
      let result =
        existing.state.kind === "completed" ? existing.state.result : await existing.state.work;
      if (replay && result.ok) {
        result = await replay(request, result);
      }
      respond(result.ok, result.payload, result.error, { ...result.meta, cached: true });
      return;
    }
    // Reserve a full owner's capacity for other principals while bounding process-wide state.
    const isOverCap = (retained: number) =>
      (entries?.size ?? 0) >= DEDUPE_MAX || retained >= DEDUPE_MAX * 2;
    const retainedCount = () => {
      let total = 0;
      for (const ownerEntries of entriesByOwner.values()) {
        total += ownerEntries.size;
      }
      return total;
    };
    if (isOverCap(retainedCount())) {
      const retained = sweepExpiredEntries(entriesByOwner, now);
      entries = entriesByOwner.get(owner);
      if (isOverCap(retained)) {
        respondError(
          respond,
          ErrorCodes.UNAVAILABLE,
          "session creation capacity is full; retry later",
        );
        return;
      }
    }
    if (!entries) {
      entries = new Map();
      entriesByOwner.set(owner, entries);
    }
    // The entry is installed before work begins; in-flight identity is never TTL/cap-evictable.
    const work = Promise.resolve().then(async (): Promise<GatewayInflightResult> => {
      try {
        let result: GatewayInflightResult | undefined;
        await handler(
          bindGatewayRequestHandlerMutationAuthority(
            request,
            {
              ...request,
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
        if (result.ok) {
          entry.expiresAt = Date.now() + SESSION_CREATE_IDEMPOTENCY_RETENTION_MS;
          entry.state = { kind: "completed", result };
        } else {
          deleteEntry();
        }
        return result;
      } catch (error) {
        deleteEntry();
        throw error;
      }
    });
    const entry: SessionCreateEntry = {
      requestIdentity,
      authorization,
      expiresAt: now + SESSION_CREATE_IDEMPOTENCY_RETENTION_MS,
      state: { kind: "inflight", work },
    };
    entries.set(idempotencyKey, entry);
    const result = await work;
    respond(result.ok, result.payload, result.error, result.meta);
  };
}
