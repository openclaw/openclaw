import {
  isRelayListenerAudience,
  type RelayListenerAudience,
} from "../../../chrome-extension/modules/relay-listener.js";
import { hasExactKeys } from "../../../chrome-extension/modules/strict-json.js";
import { browserRelayV2DeadlineDelay, effectiveBrowserRelayAuthRelease } from "./auth-release.js";
import {
  createRelayProof,
  isBase64UrlText,
  isCanonicalBase64UrlBytes,
  randomRelayId,
  randomRelayNonce,
  relayKeyIdFromHex,
  verifyRelayProof,
  type BrowserRelayAuthChallenge,
  type BrowserRelayAuthOk,
  type BrowserRelayProofFields,
} from "./auth-v3-crypto.js";

export type BrowserRelayAuthInvalidation = "key-rotated" | "v2-expired";

export const BROWSER_RELAY_EXTENSION_SUBPROTOCOL = "openclaw-extension-relay.v3";
export const BROWSER_RELAY_AUTH_CHALLENGE_PATH = "/_openclaw/relay/auth/v3/challenge";
export const BROWSER_RELAY_AUTH_COMPLETE_PATH = "/_openclaw/relay/auth/v3/complete";
export const BROWSER_RELAY_CHALLENGE_TTL_MS = 10_000;

const MAX_PENDING_AUTH_CONNECTIONS = 128;
// Match Gateway pre-auth admission: reconnect bursts fit while one source
// cannot consume the shared Browser relay proof budget.
const MAX_PENDING_AUTH_CONNECTIONS_PER_SOURCE = 32;
const MAX_AUTHENTICATED_CONNECTIONS = 128;
const MAX_REPLAY_ENTRIES = 1_024;
const MAX_REPLAY_ENTRIES_PER_SOURCE = MAX_PENDING_AUTH_CONNECTIONS_PER_SOURCE * 8;
const LOOPBACK_AUTH_SOURCE = "loopback";

function normalizeAuthSource(source: string): string {
  const normalized = source.trim().toLowerCase();
  // A local process can choose any 127/8 alias. Treat mapped and native
  // loopback addresses as one principal or the per-source bound is bypassable.
  if (
    normalized === "::1" ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized) ||
    /^::ffff:127(?:\.\d{1,3}){3}$/.test(normalized)
  ) {
    return LOOPBACK_AUTH_SOURCE;
  }
  return normalized || "unknown";
}

type BrowserRelayAuthHello = {
  type: "auth.hello";
  v: 2 | 3;
  keyId: string;
  clientNonce: string;
};

type BrowserRelayAuthResponse = {
  type: "auth.response";
  v: 2 | 3;
  sessionId: string;
  clientProof: string;
};

type BrowserRelayHttpChallengeRequest = {
  v: 2 | 3;
  keyId: string;
  clientNonce: string;
  audience?: RelayListenerAudience;
  role: "cdp";
  transport: "connection";
  method: "SEQUENCE" | "GET";
  resource: "/json/version -> /cdp" | "/json/list";
  flow: "cdp" | "json-list";
};

type BrowserRelayHttpCompleteRequest = Omit<BrowserRelayAuthResponse, "type">;

type BrowserRelayBinding = Pick<
  BrowserRelayProofFields,
  "audience" | "role" | "transport" | "method" | "resource" | "flow"
>;

type ChallengeState = {
  binding: object;
  version: 2 | 3;
  fields: BrowserRelayProofFields;
};

export function parseRelayAuthHello(
  record: unknown,
  version: 2 | 3 = 3,
): BrowserRelayAuthHello | null {
  if (
    !hasExactKeys(record, ["type", "v", "keyId", "clientNonce"]) ||
    record.type !== "auth.hello" ||
    record.v !== version ||
    typeof record.keyId !== "string" ||
    record.keyId.length !== 22 ||
    !isBase64UrlText(record.keyId) ||
    !isCanonicalBase64UrlBytes(record.clientNonce, 32)
  ) {
    return null;
  }
  return {
    type: "auth.hello",
    v: version,
    keyId: record.keyId,
    clientNonce: record.clientNonce,
  };
}

export function parseRelayAuthResponse(
  record: unknown,
  version: 2 | 3 = 3,
): BrowserRelayAuthResponse | null {
  if (
    !hasExactKeys(record, ["type", "v", "sessionId", "clientProof"]) ||
    record.type !== "auth.response" ||
    record.v !== version ||
    !isCanonicalBase64UrlBytes(record.sessionId, 16) ||
    !isCanonicalBase64UrlBytes(record.clientProof, 32)
  ) {
    return null;
  }
  return {
    type: "auth.response",
    v: version,
    sessionId: record.sessionId,
    clientProof: record.clientProof,
  };
}

export function parseRelayHttpChallengeRequest(
  record: unknown,
  version: 2 | 3 = 3,
): BrowserRelayHttpChallengeRequest | null {
  if (
    !hasExactKeys(record, [
      "v",
      "keyId",
      "clientNonce",
      ...(version === 3 ? ["audience"] : []),
      "role",
      "transport",
      "method",
      "resource",
      "flow",
    ]) ||
    record.v !== version ||
    typeof record.keyId !== "string" ||
    record.keyId.length !== 22 ||
    !isBase64UrlText(record.keyId) ||
    !isCanonicalBase64UrlBytes(record.clientNonce, 32) ||
    (version === 3 && !isRelayListenerAudience(record.audience, "relay")) ||
    record.role !== "cdp" ||
    record.transport !== "connection" ||
    !(
      (record.flow === "cdp" &&
        record.method === "SEQUENCE" &&
        record.resource === "/json/version -> /cdp") ||
      (record.flow === "json-list" && record.method === "GET" && record.resource === "/json/list")
    )
  ) {
    return null;
  }
  return {
    v: version,
    keyId: record.keyId,
    clientNonce: record.clientNonce,
    ...(isRelayListenerAudience(record.audience, "relay") ? { audience: record.audience } : {}),
    role: "cdp",
    transport: "connection",
    method: record.flow === "cdp" ? "SEQUENCE" : "GET",
    resource: record.flow === "cdp" ? "/json/version -> /cdp" : "/json/list",
    flow: record.flow,
  };
}

export function parseRelayHttpCompleteRequest(
  record: unknown,
  version: 2 | 3 = 3,
): BrowserRelayHttpCompleteRequest | null {
  if (
    !hasExactKeys(record, ["v", "sessionId", "clientProof"]) ||
    record.v !== version ||
    !isCanonicalBase64UrlBytes(record.sessionId, 16) ||
    !isCanonicalBase64UrlBytes(record.clientProof, 32)
  ) {
    return null;
  }
  return {
    v: version,
    sessionId: record.sessionId,
    clientProof: record.clientProof,
  };
}

export function parseExtensionRelayResource(rawUrl: string, expectedPath: string): string | null {
  const url = URL.parse(rawUrl, "http://127.0.0.1");
  if (!url || url.pathname !== expectedPath || url.hash) {
    return null;
  }
  const entries = [...url.searchParams.entries()];
  if (entries.some(([key]) => key !== "profile") || url.searchParams.getAll("profile").length > 1) {
    return null;
  }
  const profile = url.searchParams.get("profile");
  if (profile !== null && !/^[a-z0-9-]+$/u.test(profile)) {
    return null;
  }
  return profile === null ? expectedPath : `${expectedPath}?profile=${encodeURIComponent(profile)}`;
}

export class BrowserRelayAuthV3Authority {
  readonly keyId: string;
  readonly instanceId = randomRelayId();
  private readonly challenges = new Map<string, ChallengeState>();
  private readonly pendingConnections = new Map<
    object,
    { onInvalidate: (reason: BrowserRelayAuthInvalidation) => void; source: string; version: 2 | 3 }
  >();
  private readonly authenticatedConnections = new Map<
    object,
    { onInvalidate: (reason: BrowserRelayAuthInvalidation) => void; version: 2 | 3 | null }
  >();
  private expiryTimer: NodeJS.Timeout | undefined;
  private readonly replay = new Map<string, { expiresAtMs: number; source: string }>();
  private disposed = false;

  constructor(private readonly keyHex: string) {
    this.keyId = relayKeyIdFromHex(keyHex);
    this.armExpiry();
  }

  private armExpiry(): void {
    const delay = browserRelayV2DeadlineDelay();
    if (this.disposed || delay === null) {
      return;
    }
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined;
      if (effectiveBrowserRelayAuthRelease().minimumAuthVersion === 2) {
        this.armExpiry();
        return;
      }
      for (const [binding, connection] of [
        ...this.pendingConnections,
        ...this.authenticatedConnections,
      ]) {
        if (connection.version === 2) {
          this.releaseConnection(binding);
          connection.onInvalidate("v2-expired");
        }
      }
    }, delay).unref();
  }

  registerPendingConnection(
    binding: object,
    onInvalidate: (reason: BrowserRelayAuthInvalidation) => void,
    source: string,
    version: 2 | 3 = 3,
  ): boolean {
    const normalizedSource = normalizeAuthSource(source);
    let pendingForSource = 0;
    for (const pending of this.pendingConnections.values()) {
      pendingForSource += pending.source === normalizedSource ? 1 : 0;
    }
    if (
      this.disposed ||
      (version === 2 && effectiveBrowserRelayAuthRelease().minimumAuthVersion === 3) ||
      this.pendingConnections.has(binding) ||
      this.authenticatedConnections.has(binding) ||
      pendingForSource >= MAX_PENDING_AUTH_CONNECTIONS_PER_SOURCE ||
      this.pendingConnections.size >= MAX_PENDING_AUTH_CONNECTIONS
    ) {
      return false;
    }
    this.pendingConnections.set(binding, { onInvalidate, source: normalizedSource, version });
    return true;
  }

  registerAuthenticatedConnection(
    binding: object,
    onInvalidate: (reason: BrowserRelayAuthInvalidation) => void,
  ): boolean {
    if (
      this.disposed ||
      this.pendingConnections.has(binding) ||
      this.authenticatedConnections.has(binding) ||
      this.authenticatedConnections.size >= MAX_AUTHENTICATED_CONNECTIONS
    ) {
      return false;
    }
    this.authenticatedConnections.set(binding, { onInvalidate, version: null });
    return true;
  }

  releaseConnection(binding: object): void {
    this.pendingConnections.delete(binding);
    this.authenticatedConnections.delete(binding);
    for (const [sessionId, challenge] of this.challenges) {
      if (challenge.binding === binding) {
        this.challenges.delete(sessionId);
      }
    }
  }

  issueChallenge(
    binding: object,
    hello: BrowserRelayAuthHello & { v: 3 },
    expected: BrowserRelayBinding,
    nowMs?: number,
  ): BrowserRelayAuthChallenge | null;
  issueChallenge(
    binding: object,
    hello: BrowserRelayAuthHello,
    expected: BrowserRelayBinding,
    nowMs?: number,
  ):
    | (Omit<BrowserRelayAuthChallenge, "v" | "audience"> & {
        v: 2 | 3;
        audience?: RelayListenerAudience;
      })
    | null;
  issueChallenge(
    binding: object,
    hello: BrowserRelayAuthHello,
    expected: BrowserRelayBinding,
    nowMs = Date.now(),
  ):
    | (Omit<BrowserRelayAuthChallenge, "v" | "audience"> & {
        v: 2 | 3;
        audience?: RelayListenerAudience;
      })
    | null {
    const pending = this.pendingConnections.get(binding);
    if (
      this.disposed ||
      !pending ||
      pending.version !== hello.v ||
      (hello.v === 2 && effectiveBrowserRelayAuthRelease().minimumAuthVersion === 3) ||
      hello.keyId !== this.keyId ||
      this.challenges.size >= MAX_PENDING_AUTH_CONNECTIONS
    ) {
      return null;
    }
    const expiresAtMs = nowMs + BROWSER_RELAY_CHALLENGE_TTL_MS;
    let entriesForSource = 0;
    for (const [candidate, entry] of this.replay) {
      if (entry.expiresAtMs < nowMs) {
        this.replay.delete(candidate);
      } else {
        entriesForSource += entry.source === pending.source ? 1 : 0;
      }
    }
    const replayKey = `${this.keyId}:${hello.clientNonce}`;
    if (
      this.replay.has(replayKey) ||
      entriesForSource >= MAX_REPLAY_ENTRIES_PER_SOURCE ||
      this.replay.size >= MAX_REPLAY_ENTRIES
    ) {
      return null;
    }
    this.replay.set(replayKey, { expiresAtMs, source: pending.source });
    const fields: BrowserRelayProofFields = {
      keyId: this.keyId,
      instanceId: this.instanceId,
      sessionId: randomRelayId(),
      clientNonce: hello.clientNonce,
      serverNonce: randomRelayNonce(),
      issuedAtMs: nowMs,
      expiresAtMs,
      ...expected,
    };
    this.challenges.set(fields.sessionId, { binding, fields, version: hello.v });
    const { audience: _audience, ...v2Fields } = fields;
    return {
      type: "auth.challenge",
      v: hello.v,
      ...(hello.v === 3 ? fields : v2Fields),
      serverProof: createRelayProof(this.keyHex, "server", fields, undefined, hello.v),
    };
  }

  completeChallenge(
    binding: object,
    response: BrowserRelayAuthResponse,
    nowMs = Date.now(),
  ): { ok: Omit<BrowserRelayAuthOk, "v"> & { v: 2 | 3 }; fields: BrowserRelayProofFields } | null {
    const challenge = this.challenges.get(response.sessionId);
    if (
      !challenge ||
      challenge.binding !== binding ||
      challenge.version !== response.v ||
      this.disposed
    ) {
      return null;
    }
    // The exact socket owns one attempt. Consume before proof verification so
    // duplicate completion cannot race a successful verification.
    this.challenges.delete(response.sessionId);
    if (
      (challenge.version === 2 && effectiveBrowserRelayAuthRelease().minimumAuthVersion === 3) ||
      nowMs > challenge.fields.expiresAtMs ||
      !verifyRelayProof(
        this.keyHex,
        "client",
        challenge.fields,
        response.clientProof,
        undefined,
        challenge.version,
      )
    ) {
      return null;
    }
    const pending = this.pendingConnections.get(binding);
    if (!pending || this.authenticatedConnections.size >= MAX_AUTHENTICATED_CONNECTIONS) {
      return null;
    }
    // Promotion is synchronous and moves the exact binding between disjoint
    // registries, so pending admission can never consume active capacity.
    this.pendingConnections.delete(binding);
    this.authenticatedConnections.set(binding, {
      onInvalidate: pending.onInvalidate,
      version: challenge.version,
    });
    return {
      fields: challenge.fields,
      ok: {
        type: "auth.ok",
        v: challenge.version,
        sessionId: challenge.fields.sessionId,
        acceptProof: createRelayProof(
          this.keyHex,
          "accept",
          challenge.fields,
          response.clientProof,
          challenge.version,
        ),
      },
    };
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = undefined;
    }
    const invalidators = [
      ...Array.from(this.pendingConnections.values(), ({ onInvalidate }) => onInvalidate),
      ...Array.from(this.authenticatedConnections.values(), ({ onInvalidate }) => onInvalidate),
    ];
    this.pendingConnections.clear();
    this.authenticatedConnections.clear();
    this.challenges.clear();
    this.replay.clear();
    for (const invalidate of invalidators) {
      invalidate("key-rotated");
    }
  }
}

let activeAuthority: { keyHex: string; authority: BrowserRelayAuthV3Authority } | null = null;

/** One process-wide replay/session authority for the current host key. */
export function getBrowserRelayAuthV3Authority(keyHex: string): BrowserRelayAuthV3Authority {
  if (activeAuthority?.keyHex === keyHex) {
    return activeAuthority.authority;
  }
  activeAuthority?.authority.dispose();
  const authority = new BrowserRelayAuthV3Authority(keyHex);
  activeAuthority = { keyHex, authority };
  return authority;
}

export function invalidateBrowserRelayAuthV3Authority(): void {
  activeAuthority?.authority.dispose();
  activeAuthority = null;
}
