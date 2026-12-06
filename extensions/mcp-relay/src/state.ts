import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { PluginRuntime } from "openclaw/plugin-sdk/core";
import type { GatewayIngressPrincipal } from "openclaw/plugin-sdk/gateway-ingress";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { identityFromPrivateKey, RelayError } from "./protocol.js";

export type RelayGrantAuthority = {
  readonly principal: Readonly<GatewayIngressPrincipal>;
  readonly ceiling: readonly string[];
  readonly principalLabel?: string;
};

export type RelayGrant = RelayGrantAuthority & {
  grantId: string;
  clientId: string;
  clientName: string;
  createdAt: number;
  issuanceId: string;
  lastUsedAt?: number;
};

const OWNER_AUTHORITY: RelayGrantAuthority = {
  principal: { kind: "owner" },
  ceiling: ["operator.read", "operator.write"],
};

function stateError(): RelayError {
  return new RelayError(
    "unavailable",
    "MCP relay state is missing or invalid. Restore a valid OpenClaw state backup before enabling the plugin again.",
  );
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseAuthority(value: Record<string, unknown>): RelayGrantAuthority {
  const { principal, ceiling, principalLabel } = value;
  if (
    !isRecord(principal) ||
    !Array.isArray(ceiling) ||
    !ceiling.every((scope): scope is string => typeof scope === "string" && scope.length > 0) ||
    (principalLabel !== undefined && typeof principalLabel !== "string")
  ) {
    throw stateError();
  }
  let parsedPrincipal: GatewayIngressPrincipal;
  if (principal.kind === "owner") {
    parsedPrincipal = { kind: "owner" };
  } else if (
    (principal.kind === "person" || principal.kind === "delegated-person") &&
    typeof principal.profileId === "string" &&
    principal.profileId.trim()
  ) {
    if (principal.kind === "delegated-person") {
      if (
        typeof principal.admission !== "string" ||
        !principal.admission ||
        principal.admission.length > 4096
      ) {
        throw stateError();
      }
      parsedPrincipal = {
        kind: "delegated-person",
        profileId: principal.profileId,
        admission: principal.admission,
      };
    } else {
      parsedPrincipal = { kind: "person", profileId: principal.profileId };
    }
  } else {
    throw stateError();
  }
  return {
    principal: parsedPrincipal,
    ceiling: [...ceiling],
    ...(principalLabel === undefined ? {} : { principalLabel }),
  };
}

type StoredRelayGrant = Omit<RelayGrant, "issuanceId"> & { issuanceId?: string };

function parseGrant(value: unknown): StoredRelayGrant {
  if (
    !isRecord(value) ||
    typeof value.grantId !== "string" ||
    typeof value.clientId !== "string" ||
    typeof value.clientName !== "string" ||
    !timestamp(value.createdAt) ||
    (value.issuanceId !== undefined &&
      (typeof value.issuanceId !== "string" || !value.issuanceId)) ||
    (value.lastUsedAt !== undefined && !timestamp(value.lastUsedAt))
  ) {
    throw stateError();
  }
  return {
    grantId: value.grantId,
    clientId: value.clientId,
    clientName: value.clientName,
    createdAt: value.createdAt,
    ...(value.issuanceId === undefined ? {} : { issuanceId: value.issuanceId }),
    ...parseAuthority(value),
    ...(value.lastUsedAt === undefined ? {} : { lastUsedAt: value.lastUsedAt }),
  };
}

export class RelayState {
  readonly #store: PluginStateKeyedStore<unknown, 2>;
  readonly #relayOrigin: string;
  readonly #assertCurrent: () => void;
  readonly #grants = new Map<
    string,
    { grant: RelayGrant; lifetime: AbortController; lastUsedQueued?: boolean }
  >();
  #updates: Promise<void> = Promise.resolve();

  constructor(runtime: Pick<PluginRuntime, "state">, relayUrl: string, assertCurrent: () => void) {
    this.#relayOrigin = new URL(relayUrl).origin;
    this.#assertCurrent = assertCurrent;
    this.#store = runtime.state.openKeyedStoreV2<unknown>(
      { namespace: "mcp-relay-authority", maxEntries: 1_101, overflowPolicy: "reject-new" },
      { assertCurrent },
    );
  }

  async initialize(): Promise<ReturnType<typeof identityFromPrivateKey>> {
    let identity = await this.#store.lookup("identity");
    if (identity === undefined) {
      identity = {
        relayOrigin: this.#relayOrigin,
        privateKey: generateKeyPairSync("ed25519")
          .privateKey.export({ type: "pkcs8", format: "der" })
          .toString("base64url"),
      };
      await this.#store.register("identity", identity);
    }
    if (
      !isRecord(identity) ||
      typeof identity.privateKey !== "string" ||
      typeof identity.relayOrigin !== "string"
    ) {
      throw stateError();
    }
    if (identity.relayOrigin !== this.#relayOrigin) {
      throw new RelayError(
        "unavailable",
        `MCP relay identity is bound to ${identity.relayOrigin}. Restore the matching relayUrl in the plugin configuration.`,
      );
    }
    let resolvedIdentity: ReturnType<typeof identityFromPrivateKey>;
    try {
      resolvedIdentity = identityFromPrivateKey(identity.privateKey);
    } catch {
      throw stateError();
    }
    for (const { lifetime } of this.#grants.values()) {
      lifetime.abort();
    }
    this.#grants.clear();
    for (const entry of await this.#store.entries()) {
      if (entry.key.startsWith("grant:")) {
        const stored = parseGrant(entry.value);
        const grant: RelayGrant = { ...stored, issuanceId: stored.issuanceId ?? randomUUID() };
        if (stored.issuanceId === undefined) {
          // Normalize legacy rows once, before startup can issue recovery sources.
          await this.#store.register(entry.key, grant);
          this.#assertCurrent();
        }
        this.#installGrant(grant);
      }
    }
    return resolvedIdentity;
  }

  async #update<T>(action: () => Promise<T>): Promise<T> {
    // Grant row writes and deletions share an order so a write cannot restore a deleted row.
    const update = this.#updates.then(action);
    this.#updates = update.then(
      () => {},
      () => {},
    );
    return update;
  }

  assertGrantCurrent(grantId: string): void {
    this.getGrantSignal(grantId);
  }

  // A revoked grant stays listed until its row is deleted, so a failed deletion can be retried.
  #liveGrant(grantId: string) {
    this.#assertCurrent();
    const active = this.#grants.get(grantId);
    return active?.lifetime.signal.aborted ? undefined : active;
  }

  getGrantSignal(grantId: string): AbortSignal {
    const active = this.#liveGrant(grantId);
    if (!active) {
      throw new RelayError(
        "grant_revoked",
        "This connection was revoked. Run openclaw mcp-relay pair and connect again.",
      );
    }
    return active.lifetime.signal;
  }

  getGrant(grantId: string): Readonly<RelayGrant> | undefined {
    return this.#liveGrant(grantId)?.grant;
  }

  #installGrant(grant: RelayGrant): void {
    // Recovered runs and live connections share the persisted issuance's lifetime.
    const previous = this.#grants.get(grant.grantId);
    this.#grants.set(grant.grantId, { grant, lifetime: new AbortController() });
    previous?.lifetime.abort();
  }

  async issue(
    codeHash: string,
    expiresAt: number,
    now: number,
    assertCommandCurrent?: () => void,
    authority: RelayGrantAuthority = OWNER_AUTHORITY,
    issuerGrantId?: string,
  ): Promise<void> {
    const issuer = issuerGrantId === undefined ? undefined : this.getGrant(issuerGrantId);
    if (issuerGrantId !== undefined && !issuer) {
      throw new RelayError(
        "grant_revoked",
        "This connection was revoked. Run openclaw mcp-relay pair and connect again.",
      );
    }
    const code = issuer
      ? { ...authority, issuer: { grantId: issuer.grantId, issuanceId: issuer.issuanceId } }
      : authority;
    await this.#store.register(`code:${codeHash}`, code, {
      ttlMs: expiresAt - now,
      assertCurrent: assertCommandCurrent,
    });
  }

  async createGrant(
    params: { grantId: string; codeHash: string; client: { id: string; name: string } },
    now: number,
  ): Promise<boolean> {
    return this.#update(async () => {
      // Active IDs keep their authority because principal bindings are cached by grant ID.
      if (this.getGrant(params.grantId)) {
        throw new RelayError("invalid_params", "This grant ID is already connected.");
      }
      const value = await this.#store.consume(`code:${params.codeHash}`);
      if (value === undefined) {
        return false;
      }
      if (!isRecord(value)) {
        throw stateError();
      }
      const code = parseAuthority(value);
      if (value.issuer !== undefined) {
        const issuer = value.issuer;
        if (
          !isRecord(issuer) ||
          typeof issuer.grantId !== "string" ||
          !issuer.grantId ||
          typeof issuer.issuanceId !== "string" ||
          !issuer.issuanceId
        ) {
          throw stateError();
        }
        // Redemption starts a new grant. The original issuance must still be live.
        if (this.getGrant(issuer.grantId)?.issuanceId !== issuer.issuanceId) {
          return false;
        }
      }
      // A crash after consuming a code requires a fresh pairing code, not recovery machinery.
      const grant: RelayGrant = {
        grantId: params.grantId,
        clientId: params.client.id,
        clientName: params.client.name,
        createdAt: now,
        issuanceId: randomUUID(),
        principal: code.principal,
        ceiling: code.ceiling,
        ...(code.principalLabel === undefined ? {} : { principalLabel: code.principalLabel }),
      };
      await this.#store.register(`grant:${grant.grantId}`, grant);
      this.#installGrant(grant);
      return true;
    });
  }

  async approveGrant(
    grant: Omit<RelayGrant, "lastUsedAt" | "issuanceId">,
    assertCommandCurrent: () => void,
  ): Promise<void> {
    return this.#update(async () => {
      const issued: RelayGrant = { ...grant, issuanceId: randomUUID() };
      await this.#store.register("grant:" + issued.grantId, issued, {
        assertCurrent: assertCommandCurrent,
      });
      this.#installGrant(issued);
    });
  }

  // lastUsedAt is best-effort display data: requests never wait for it, and a grant has at most
  // one queued write however many requests it sends.
  authorize(grantId: string, now: number): Readonly<RelayGrant> | undefined {
    const active = this.#liveGrant(grantId);
    if (!active) {
      return undefined;
    }
    active.grant = { ...active.grant, lastUsedAt: now };
    if (!active.lastUsedQueued) {
      active.lastUsedQueued = true;
      void this.#update(async () => {
        active.lastUsedQueued = false;
        if (this.#liveGrant(grantId) === active) {
          await this.#store.register(`grant:${grantId}`, active.grant);
        }
      }).catch(() => {
        // A lost write only leaves an older lastUsedAt on display.
      });
    }
    return active.grant;
  }

  async revoke(grantId: string): Promise<boolean> {
    // The grant ends now. Only its row deletion waits for grant writes already queued.
    this.#grants.get(grantId)?.lifetime.abort();
    return this.#update(async () => {
      const removed = await this.#store.delete(`grant:${grantId}`);
      const active = this.#grants.get(grantId);
      this.#grants.delete(grantId);
      active?.lifetime.abort();
      return removed;
    });
  }

  async grants(): Promise<RelayGrant[]> {
    this.#assertCurrent();
    return [...this.#grants.values()].map(({ grant }) => grant);
  }
}
