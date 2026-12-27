import { toStringifiedError as asError } from "openclaw/plugin-sdk/error-runtime";
import { buildTimeoutAbortSignal } from "openclaw/plugin-sdk/extension-shared";
import { captureEffectAuthority } from "openclaw/plugin-sdk/fetch-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import { sha256Hex, signDeviceRequest, utf8 } from "../protocol/index.js";
import type { Envelope, SignedReceipt } from "../protocol/index.js";
import { ReefRelayUnavailableError, redactReefRelayErrorMessage } from "./transport-errors.js";
import type { InboxEntry, ReefKeys, RelayFriend } from "./types.js";

type FetchLike = typeof fetch;
type TimeoutConfig = { timeouts?: Record<string, number> };

const REEF_RELAY_JSON_MAX_BYTES = 16 * 1024 * 1024;
const REEF_RELAY_ERROR_JSON_MAX_BYTES = 64 * 1024;
const REEF_RELAY_ERROR_CODE_PATTERN = /^[a-z][a-z0-9_]{0,127}$/;
const REEF_RELAY_WEBSOCKET_MAX_PAYLOAD_BYTES = 64 * 1024;
const REEF_INBOX_LIVE_BUFFER_MAX_ENTRIES = 256;
const REEF_INBOX_REST_PAGE_SIZE = 200;
const REEF_INBOX_KEEPALIVE_MS = 45_000;

export class ReefRelayError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ReefRelayError";
  }
}

export class ReefProtocolCompatibilityError extends ReefRelayError {
  constructor(
    status: 400 | 409,
    code: "invalid_request" | "client_upgrade_required",
    readonly upgradeRequired: "reef-relay" | "openclaw-client",
    message: string,
  ) {
    super(status, message, code);
    this.name = "ReefProtocolCompatibilityError";
  }
}

export function isDefinitiveReefRegistrationFailure(error: unknown): boolean {
  return (
    error instanceof ReefRelayError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  );
}

export function isRetryableReefRelayFailure(error: unknown): boolean {
  if (error instanceof ReefRelayError) {
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  return (
    error instanceof ReefRelayUnavailableError ||
    (error instanceof Error && error.name === "TimeoutError")
  );
}

export function isReefOwnershipRejection(error: unknown): boolean {
  return error instanceof ReefRelayError && error.message === "unknown_handle";
}

async function readReefRelaySuccessJson<T>(response: Response, signal?: AbortSignal): Promise<T> {
  try {
    return await readProviderJsonResponse<T>(response, "reef.relay", {
      maxBytes: REEF_RELAY_JSON_MAX_BYTES,
    });
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason;
    }
    if (error instanceof TypeError) {
      throw new ReefRelayUnavailableError(error);
    }
    throw error;
  }
}

export class ReefTransportClient {
  private lastTs = 0;
  readonly fetcher: FetchLike;
  readonly timeoutConfig?: TimeoutConfig;

  constructor(
    readonly relayUrl: string,
    readonly handle: string,
    readonly keys: ReefKeys,
    fetchOrOptions: FetchLike | { config?: TimeoutConfig } = fetch,
    readonly clock: () => number = () => Math.floor(Date.now() / 1000),
    readonly requestTimeoutMs?: number,
  ) {
    this.fetcher = typeof fetchOrOptions === "function" ? fetchOrOptions : fetch;
    this.timeoutConfig = typeof fetchOrOptions === "function" ? undefined : fetchOrOptions.config;
  }

  async authStart(email: string): Promise<{ status: string; magicLink?: string }> {
    return await this.unsigned("POST", "/v1/auth/start", { email });
  }

  async authComplete(token: string): Promise<{ session: string; expires: number }> {
    return await this.unsigned("POST", "/v1/auth/complete", { token }, {}, [token]);
  }

  async createHandle(
    session: string,
    requestPolicy: string,
  ): Promise<{ handle: string; key_epoch: number }> {
    return await this.unsigned(
      "POST",
      "/v1/handles",
      {
        handle: this.handle,
        ed25519_pub: this.keys.signing.publicKey,
        x25519_pub: this.keys.encryption.publicKey,
        request_policy: requestPolicy,
      },
      { authorization: `Bearer ${session}` },
      [session],
    );
  }

  listOwnHandles(
    session: string,
  ): Promise<{ handles: Array<{ handle: string; key_epoch: number; request_policy: string }> }> {
    return this.unsigned("GET", "/v1/handles", undefined, { authorization: `Bearer ${session}` }, [
      session,
    ]);
  }

  mintFriendCode(signal?: AbortSignal): Promise<{ code: string; expires: number }> {
    return this.signed("POST", "/v1/friend-codes", undefined, signal);
  }
  mintInvite(to: string, signal?: AbortSignal): Promise<{ invite: string; expires: number }> {
    return this.signed("POST", "/v1/friend-invites", { to }, signal);
  }
  requestFriend(
    to: string,
    code?: string | { invite: string },
    signal?: AbortSignal,
  ): Promise<{ status: string }> {
    const proof = typeof code === "string" ? (code ? { code } : undefined) : code;
    return this.signed(
      "POST",
      "/v1/friends/request",
      { to, ...proof },
      signal,
      proof ? Object.values(proof) : [],
    );
  }
  async respondFriend(
    friend: RelayFriend,
    accept: boolean,
    signal?: AbortSignal,
  ): Promise<{ peer: string; status: "active" | "blocked" }> {
    const request = {
      peer: friend.peer,
      accept,
      expected_key_epoch: friend.key_epoch,
      expected_ed25519_pub: friend.ed25519_pub,
      expected_x25519_pub: friend.x25519_pub,
    };
    let result: unknown;
    try {
      result = await this.signed("POST", "/v1/friends/respond", request, signal);
    } catch (error) {
      if (error instanceof ReefRelayError) {
        if (error.status === 400 && error.code === "invalid_request") {
          throw new ReefProtocolCompatibilityError(
            400,
            error.code,
            "reef-relay",
            "The Reef relay is likely incompatible or outdated. Update OpenClaw and the Reef relay together, then approve the fresh pairing challenge again.",
          );
        }
        if (error.status === 409 && error.code === "client_upgrade_required") {
          throw new ReefProtocolCompatibilityError(
            409,
            error.code,
            "openclaw-client",
            "OpenClaw is outdated for this Reef relay. Update OpenClaw, then approve the fresh pairing challenge again.",
          );
        }
      }
      throw error;
    }
    const status = accept ? "active" : "blocked";
    if (!isRecord(result) || result.peer !== friend.peer || result.status !== status) {
      throw new Error("invalid Reef relay friendship response");
    }
    return { peer: friend.peer, status };
  }
  listFriends(signal?: AbortSignal): Promise<{ friendships: RelayFriend[] }> {
    return this.signed("GET", "/v1/friends", undefined, signal);
  }
  removeFriend(peer: string, signal?: AbortSignal): Promise<void> {
    return this.signed("DELETE", `/v1/friends/${encodeURIComponent(peer)}`, undefined, signal);
  }
  sendEnvelope(
    peer: string,
    envelope: Envelope,
    signal?: AbortSignal,
    assertCurrent?: () => void,
  ): Promise<{ id: string; status: string }> {
    return this.signed(
      "POST",
      `/v1/mail/${encodeURIComponent(peer)}`,
      envelope,
      signal,
      [],
      assertCurrent,
    );
  }
  acknowledge(peer: string, id: string, receipt: SignedReceipt): Promise<{ result: string }> {
    return this.signed("POST", `/v1/mail/${encodeURIComponent(peer)}/ack`, { id, receipt });
  }
  pull(after: number, signal?: AbortSignal): Promise<{ entries: InboxEntry[]; cursor: number }> {
    return this.signed("GET", `/v1/mail?after=${after}`, undefined, signal);
  }

  websocketUrl(): string {
    const path = "/v1/mail/ws";
    const auth = this.auth(path, new Uint8Array(), "GET");
    const url = new URL(path, this.relayUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("handle", this.handle);
    url.searchParams.set("ts", String(auth.ts));
    url.searchParams.set("sig", auth.signature);
    return url.toString();
  }

  async signed<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    secrets: readonly string[] = [],
    assertCurrent?: () => void,
  ): Promise<T> {
    const bytes = body === undefined ? new Uint8Array() : utf8(JSON.stringify(body));
    const auth = this.auth(path, bytes, method);
    return await this.request(
      method,
      path,
      bytes,
      {
        "x-reef-handle": this.handle,
        "x-reef-ts": String(auth.ts),
        "x-reef-sig": auth.signature,
      },
      signal,
      [auth.signature, ...secrets],
      assertCurrent,
    );
  }

  private auth(path: string, bytes: Uint8Array, method: string): { ts: number; signature: string } {
    const ts = Math.max(this.clock(), this.lastTs + 1);
    this.lastTs = ts;
    const signature = signDeviceRequest(
      {
        method: method.toUpperCase(),
        path,
        ts,
        bodySha256: sha256Hex(bytes),
      },
      this.keys.signing.secretKey,
    );
    return { ts, signature };
  }

  private async unsigned<T>(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    secrets: readonly string[] = [],
  ): Promise<T> {
    const bytes = body === undefined ? new Uint8Array() : utf8(JSON.stringify(body));
    return await this.request(method, path, bytes, headers, undefined, secrets);
  }

  private async request<T>(
    method: string,
    path: string,
    bytes: Uint8Array,
    headers: Record<string, string>,
    signal?: AbortSignal,
    secrets: readonly string[] = [],
    assertCurrent?: () => void,
  ): Promise<T> {
    const effect = captureEffectAuthority();
    const url = new URL(path, this.relayUrl).toString();
    const timeout = buildTimeoutAbortSignal({
      timeoutMs:
        this.requestTimeoutMs ??
        resolveTimeoutMs("plugin.reef.relay-request", 15_000, this.timeoutConfig),
      signal,
      operation: "reef.relay",
      url,
    });
    try {
      let response: Response;
      let initiated = false;
      try {
        const initiate = () => {
          timeout.signal?.throwIfAborted();
          assertCurrent?.();
          initiated = true;
          return this.fetcher(url, {
            method,
            headers: {
              ...headers,
              ...(bytes.length ? { "content-type": "application/json" } : {}),
            },
            ...(bytes.length ? { body: bytes as BodyInit } : {}),
            signal: timeout.signal,
          });
        };
        response = await effect.initiate(initiate);
      } catch (error) {
        if (!initiated) {
          throw error;
        }
        if (timeout.signal?.aborted) {
          throw timeout.signal.reason;
        }
        throw new ReefRelayUnavailableError(error);
      }
      if (!response.ok) {
        let message = `relay HTTP ${response.status}`;
        let code: string | undefined;
        try {
          const parsed = await readProviderJsonResponse<unknown>(response, "reef.relay.error", {
            maxBytes: REEF_RELAY_ERROR_JSON_MAX_BYTES,
          });
          if (isRecord(parsed) && typeof parsed.error === "string" && parsed.error) {
            message = redactReefRelayErrorMessage(parsed.error, secrets);
            if (REEF_RELAY_ERROR_CODE_PATTERN.test(parsed.error)) {
              code = parsed.error;
            }
          }
        } catch {
          if (timeout.signal?.aborted) {
            throw timeout.signal.reason;
          }
        }
        throw new ReefRelayError(response.status, message, code);
      }
      if (response.status === 204) {
        return undefined as T;
      }
      return await readReefRelaySuccessJson<T>(response, timeout.signal);
    } finally {
      timeout.cleanup();
    }
  }
}

export interface WebSocketLike {
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(
    type: "close",
    listener: (event: { code?: number; reason?: string }) => void,
  ): void;
  addEventListener(
    type: "error",
    listener: (event: { error?: unknown; message?: string }) => void,
  ): void;
  send(data: string): void;
  close(): void;
  terminate(): void;
}

export class ReefInboxEntryParkedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReefInboxEntryParkedError";
  }
}

interface ReefInboxConnectionOptions {
  initialCursor?: number;
  persistCursor?: ((cursor: number) => void) | ((cursor: number) => Promise<void>);
  onState?: (state: "connected" | "disconnected") => void;
  onError?: (error: Error) => void;
}

export function createReefWebSocket(
  url: string,
  options: { handshakeTimeoutMs?: number; config?: TimeoutConfig } = {},
): WebSocketLike {
  return new WebSocket(url, {
    maxPayload: REEF_RELAY_WEBSOCKET_MAX_PAYLOAD_BYTES,
    handshakeTimeout:
      options.handshakeTimeoutMs ??
      resolveTimeoutMs("plugin.reef.websocket-handshake", 30_000, options.config),
  });
}

export class ReefInboxConnection {
  private cursor: number;
  private processing = Promise.resolve();
  private stopped = false;
  private parked = false;
  private reconciledThrough = 0;
  private readonly processedAboveCursor = new Set<number>();
  constructor(
    readonly client: ReefTransportClient,
    readonly onEntries: (entries: InboxEntry[]) => Promise<void>,
    readonly webSocketFactory: (url: string) => WebSocketLike,
    readonly options: ReefInboxConnectionOptions = {},
  ) {
    const initialCursor = options.initialCursor ?? 0;
    if (!Number.isSafeInteger(initialCursor) || initialCursor < 0) {
      throw new Error("invalid Reef inbox cursor");
    }
    this.cursor = initialCursor;
  }

  async start(signal?: AbortSignal): Promise<void> {
    let delay = 250;
    for (;;) {
      if (this.stopped || signal?.aborted) {
        await this.processing;
        return;
      }
      try {
        await this.live(signal, () => {
          delay = 250;
        });
      } catch (error) {
        this.options.onError?.(asError(error));
        await sleepWithAbort(delay, signal).catch(() => {});
        delay = Math.min(delay * 2, 30_000);
      }
    }
  }

  stop(): void {
    this.stopped = true;
  }

  async drain(signal?: AbortSignal): Promise<void> {
    while (true) {
      signal?.throwIfAborted();
      const page = await this.client.pull(this.cursor, signal);
      signal?.throwIfAborted();
      if (!Number.isSafeInteger(page.cursor) || page.cursor < this.cursor) {
        throw new Error("invalid Reef relay inbox cursor");
      }
      const previous = this.cursor;
      const parked = await this.processEntries(page.entries, page.cursor, signal);
      signal?.throwIfAborted();
      if (!page.entries.length || this.cursor === previous) {
        this.parked = parked;
        return;
      }
    }
  }

  private async processEntries(
    entries: readonly InboxEntry[],
    cursor?: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    let highestSequence = 0;
    for (const entry of entries) {
      if (!Number.isSafeInteger(entry.seq) || entry.seq < 1) {
        throw new Error("invalid Reef relay inbox sequence");
      }
      highestSequence = Math.max(highestSequence, entry.seq);
    }
    if (cursor !== undefined && entries.length > 0 && cursor !== highestSequence) {
      throw new Error("Reef relay inbox cursor does not match its entries");
    }
    const fresh = entries.toSorted((left, right) => left.seq - right.seq);
    let parked = cursor === undefined && this.parked;
    for (const entry of fresh) {
      if (
        entry.seq <= this.cursor ||
        (cursor === undefined && entry.seq <= this.reconciledThrough)
      ) {
        continue;
      }
      signal?.throwIfAborted();
      if (!this.processedAboveCursor.has(entry.seq)) {
        try {
          await this.onEntries([entry]);
        } catch (error) {
          if (error instanceof ReefInboxEntryParkedError) {
            this.parked = parked = true;
            continue;
          }
          throw error;
        }
      }
      if (parked) {
        this.processedAboveCursor.add(entry.seq);
      } else {
        await this.advanceCursor(entry.seq);
      }
    }
    if (cursor !== undefined) {
      const retained = new Set(fresh.map((entry) => entry.seq));
      this.reconciledThrough = Math.max(this.reconciledThrough, cursor);
      for (const seq of this.processedAboveCursor) {
        if ((seq <= cursor || fresh.length < REEF_INBOX_REST_PAGE_SIZE) && !retained.has(seq)) {
          this.processedAboveCursor.delete(seq);
          this.reconciledThrough = Math.max(this.reconciledThrough, seq);
        }
      }
      if (fresh.length === 0) {
        await this.advanceCursor(this.reconciledThrough);
      }
    }
    return parked;
  }

  async poll(signal?: AbortSignal): Promise<void> {
    if (this.stopped || signal?.aborted) {
      return;
    }
    await this.serialize(() => this.drain(signal));
  }

  private async advanceCursor(cursor: number): Promise<void> {
    if (cursor <= this.cursor) {
      return;
    }
    await this.options.persistCursor?.(cursor);
    if (cursor <= this.cursor) {
      return;
    }
    this.cursor = cursor;
    for (const seq of this.processedAboveCursor) {
      if (seq <= cursor) {
        this.processedAboveCursor.delete(seq);
      }
    }
  }

  private serialize(task: () => Promise<void>): Promise<void> {
    const scheduled = this.processing.then(task);
    this.processing = scheduled.catch(() => {});
    return scheduled;
  }

  private live(signal?: AbortSignal, onReady?: () => void): Promise<void> {
    return new Promise((resolve, reject) => {
      const url = this.client.websocketUrl();
      const signature = new URL(url).searchParams.get("sig") ?? "";
      const socket = this.webSocketFactory(url);
      const closed = new Promise<void>((done) => {
        socket.addEventListener("close", () => done());
      });
      const workAbort = new AbortController();
      let finished = false;
      let disconnected = false;
      let aborting = false;
      let opened = false;
      let catchUpPending = false;
      let pumpScheduled = false;
      let pongTimer: ReturnType<typeof setTimeout> | undefined;
      let keepalive: ReturnType<typeof setInterval> | undefined;
      const bufferedEntries: InboxEntry[] = [];
      const abortListener = () => {
        if (finished) {
          return;
        }
        aborting = true;
        markDisconnected();
        socket.terminate();
        void this.processing.then(
          () => finish(),
          () => finish(),
        );
      };
      const finish = (error?: Error) => {
        if (finished) {
          return;
        }
        finished = true;
        clearTimeout(pongTimer);
        if (keepalive !== undefined) {
          clearInterval(keepalive);
        }
        signal?.removeEventListener("abort", abortListener);
        void closed.then(() => (error ? reject(error) : resolve()));
      };
      const markDisconnected = () => {
        if (disconnected) {
          return;
        }
        disconnected = true;
        bufferedEntries.length = 0;
        workAbort.abort();
        this.options.onState?.("disconnected");
      };
      const disconnect = (error?: Error) => {
        if (finished) {
          return;
        }
        markDisconnected();
        if (aborting) {
          return;
        }
        finish(error);
        if (error) {
          socket.terminate();
        }
      };
      const pump = () => {
        if (
          disconnected ||
          !opened ||
          pumpScheduled ||
          (!catchUpPending && bufferedEntries.length === 0)
        ) {
          return;
        }
        pumpScheduled = true;
        const scheduled = this.serialize(async () => {
          if (disconnected) {
            return;
          }
          if (catchUpPending) {
            catchUpPending = false;
            await this.drain(workAbort.signal);
            onReady?.();
          }
          while (bufferedEntries.length > 0) {
            if (disconnected) {
              return;
            }
            const entry = bufferedEntries.shift();
            if (!entry) {
              return;
            }
            await this.processEntries([entry], undefined, workAbort.signal);
          }
        });
        void scheduled.then(
          () => {
            pumpScheduled = false;
            pump();
          },
          (error: unknown) => {
            pumpScheduled = false;
            if (!disconnected) {
              disconnect(asError(error));
            }
          },
        );
      };
      signal?.addEventListener("abort", abortListener, { once: true });
      socket.addEventListener("open", () => {
        if (disconnected) {
          return;
        }
        opened = true;
        catchUpPending = true;
        keepalive = setInterval(() => {
          if (disconnected || finished) {
            return;
          }
          if (pongTimer !== undefined) {
            return;
          }
          pongTimer = setTimeout(
            () => disconnect(new Error("reef inbox keepalive timed out")),
            resolveTimeoutMs(
              "plugin.reef.websocket-pong",
              REEF_INBOX_KEEPALIVE_MS,
              this.client.timeoutConfig,
            ),
          );
          pongTimer.unref?.();
          try {
            socket.send("ping");
          } catch (error) {
            disconnect(asError(error));
          }
        }, REEF_INBOX_KEEPALIVE_MS);
        keepalive.unref?.();
        this.options.onState?.("connected");
        pump();
      });
      socket.addEventListener("message", (event) => {
        if (String(event.data) === "pong") {
          clearTimeout(pongTimer);
          pongTimer = undefined;
          return;
        }
        try {
          const frame = JSON.parse(String(event.data)) as { type?: string; entry?: InboxEntry };
          if (frame.type !== "entry" || !frame.entry) {
            return;
          }
          if (bufferedEntries.length >= REEF_INBOX_LIVE_BUFFER_MAX_ENTRIES) {
            disconnect(
              new Error("Reef inbox live buffer overflow; reconnecting for REST recovery"),
            );
            return;
          }
          bufferedEntries.push(frame.entry);
          pump();
        } catch (error) {
          disconnect(asError(error));
        }
      });
      socket.addEventListener("close", (event) => {
        if (aborting || finished) {
          return;
        }
        disconnect(reefInboxCloseError(event, [signature]));
      });
      socket.addEventListener("error", (event) =>
        disconnect(new Error(event.message?.trim() || "reef inbox socket error")),
      );
      if (signal?.aborted) {
        abortListener();
      }
    });
  }
}

function reefInboxCloseError(
  event: { code?: number; reason?: string },
  secrets: readonly string[] = [],
): Error {
  const code = Number.isInteger(event.code) ? ` code=${event.code}` : "";
  const reason = event.reason?.trim()
    ? ` reason=${redactReefRelayErrorMessage(event.reason.trim(), secrets)}`
    : "";
  return new Error(`reef inbox socket closed unexpectedly${code}${reason}`);
}
