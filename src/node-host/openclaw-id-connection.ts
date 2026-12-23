import { sleepWithAbort } from "@openclaw/retry";
import type { Connection, Endpoint } from "../../crates/openclaw-iroh-node/index.js";
import {
  ADMISSION_WAIT_MS,
  BROWSER_CHANNEL_ALPN,
  CONNECTION_CLOSE,
  LIVENESS_PROBE_TIMEOUT_MS,
  LIVENESS_REPROBE_MS,
  LIVENESS_SILENCE_MS,
  RELAY_DENIAL_BACKOFF_INITIAL_MS,
  RELAY_DENIAL_BACKOFF_MAX_MS,
  TUNNEL_ALPN,
} from "../../packages/openclaw-id-protocol/src/index.js";
import { NodeDiscoveryError, OpenClawIdNodeRemovedError } from "./openclaw-id-discovery.js";

const TICK_MS = 1_000;
const ROUTE_CHECK_MS = 60_000;
const ROUTE_CHECK_JITTER_MS = 10_000;

function receivedDatagrams(
  conn: Partial<Pick<Connection, "receivedDatagrams">>,
): number | undefined {
  return conn.receivedDatagrams?.();
}

type NodeDialTarget = {
  serverKey: string;
  relayUrl?: string;
  admit?: (conn: Connection, signal: AbortSignal) => Promise<void>;
};

export class NodeTunnelConnection {
  private current?: Promise<Connection>;
  private connected?: Connection;
  private lastProbe = 0;
  private terminal?: Error;
  private readonly abort = new AbortController();
  private backoff = RELAY_DENIAL_BACKOFF_INITIAL_MS;
  private nextDialAt = 0;
  private checking = false;
  private heard?: number;
  private silentTicks = 0;
  private lastTick = Date.now();
  private nextRouteCheck = 0;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly options: {
      endpoint: Endpoint;
      resolveTarget: (signal: AbortSignal) => Promise<NodeDialTarget>;
      directAddrs?: string[];
      onTerminal: (error: Error) => void;
    },
  ) {
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }

  pathKind(): string {
    return this.connected?.pathKind() ?? "none";
  }

  private checkStopped(): void {
    this.abort.signal.throwIfAborted();
    if (this.terminal) {
      throw this.terminal;
    }
  }

  private nodeRemoved(): never {
    if (!this.terminal) {
      this.terminal = new OpenClawIdNodeRemovedError();
      this.options.onTerminal(this.terminal);
    }
    throw this.terminal;
  }

  private checkClosed(code?: number): void {
    if (code === CONNECTION_CLOSE.not_a_member || code === CONNECTION_CLOSE.revoked) {
      this.nodeRemoved();
    }
  }

  private retire(conn: Connection, reason: string): void {
    if (this.connected === conn) {
      this.connected = undefined;
      this.current = undefined;
    }
    conn.close(CONNECTION_CLOSE.claw_lost, reason);
  }

  private async resolveRoute(): Promise<NodeDialTarget> {
    const target = await this.options.resolveTarget(this.abort.signal).catch((error: unknown) => {
      if (error instanceof OpenClawIdNodeRemovedError) {
        this.nodeRemoved();
      }
      if (error instanceof NodeDiscoveryError) {
        this.nextDialAt = Date.now() + Math.max(this.backoff, error.retryAfterMs);
        this.backoff = Math.min(this.backoff * 2, RELAY_DENIAL_BACKOFF_MAX_MS);
      }
      throw error;
    });
    this.checkStopped();
    const routeCheckDelay = ROUTE_CHECK_MS - Math.random() * ROUTE_CHECK_JITTER_MS;
    this.nextRouteCheck = Date.now() + routeCheckDelay;
    if (this.connected && this.connected.remoteId() !== target.serverKey.slice(5)) {
      this.retire(this.connected, "server identity changed; reconnect");
    }
    return target;
  }

  private async dial(): Promise<Connection> {
    this.checkStopped();
    await sleepWithAbort(Math.max(0, this.nextDialAt - Date.now()), this.abort.signal);
    this.checkStopped();
    const target = await this.resolveRoute();
    const pending = this.options.endpoint.connect(
      target.serverKey.slice(5),
      Buffer.from(target.admit ? BROWSER_CHANNEL_ALPN : TUNNEL_ALPN),
      {
        relayUrl: target.relayUrl,
        directAddrs: this.options.directAddrs,
      },
    );
    let expired = false;
    const timeout = new AbortController();
    const signal = AbortSignal.any([this.abort.signal, timeout.signal]);
    const deadline = sleepWithAbort(LIVENESS_PROBE_TIMEOUT_MS, signal).then(() => {
      expired = true;
      throw new Error("OpenClaw ID tunnel handshake timed out");
    });
    void pending.then(
      (conn) => {
        if (expired || this.abort.signal.aborted) {
          conn.close(CONNECTION_CLOSE.claw_lost, "dial cancelled");
        }
      },
      () => {},
    );
    let conn: Connection | undefined;
    try {
      conn = await Promise.race([pending, deadline]);
      const close = await Promise.race([
        conn.closed(),
        target.admit ? target.admit(conn, signal) : sleepWithAbort(ADMISSION_WAIT_MS, signal),
        deadline,
      ]);
      if (close) {
        this.checkClosed(close.code);
        throw new Error("OpenClaw ID tunnel closed before admission");
      }
      this.checkStopped();
      this.backoff = RELAY_DENIAL_BACKOFF_INITIAL_MS;
      this.nextDialAt = 0;
      return conn;
    } catch (error) {
      conn?.close(CONNECTION_CLOSE.claw_lost, "admission failed");
      if (this.options.endpoint.homeRelayStatus().some((status) => status.authDeniedReason)) {
        this.nextDialAt = Date.now() + this.backoff;
        this.backoff = Math.min(this.backoff * 2, RELAY_DENIAL_BACKOFF_MAX_MS);
      }
      throw error;
    } finally {
      timeout.abort();
    }
  }

  async connection(): Promise<Connection> {
    this.checkStopped();
    if (!this.current) {
      const pending = this.dial();
      this.current = pending;
      void pending.then(
        (conn) => this.activate(conn),
        () => {
          if (this.current === pending) {
            this.current = undefined;
          }
        },
      );
    }
    return this.current;
  }

  private activate(conn: Connection): void {
    this.current = Promise.resolve(conn);
    this.connected = conn;
    this.heard = receivedDatagrams(conn);
    this.silentTicks = 0;
    void conn.closed().then((close) => {
      if (this.connected === conn) {
        this.current = undefined;
        this.connected = undefined;
      }
      try {
        this.checkClosed(close.code);
      } catch {}
    });
  }

  private tick(): void {
    const now = Date.now();
    const elapsed = now - this.lastTick;
    this.lastTick = now;
    this.silentTicks++;
    if (elapsed < 0 || elapsed > LIVENESS_REPROBE_MS) {
      this.nextRouteCheck = 0;
      this.lastProbe = 0;
      this.silentTicks = 0;
    }
    const current = this.connected;
    if (!current || this.checking || this.terminal || this.abort.signal.aborted) {
      return;
    }
    const received = receivedDatagrams(current);
    if (received !== this.heard) {
      this.heard = received;
      this.silentTicks = 0;
      if (now >= this.nextRouteCheck) {
        void this.check(current, () => this.resolveRoute());
      }
    } else if (
      this.silentTicks > 0 &&
      this.silentTicks % (LIVENESS_SILENCE_MS / TICK_MS) === 0 &&
      now - this.lastProbe >= LIVENESS_REPROBE_MS
    ) {
      this.lastProbe = now;
      void this.check(current, () => this.probe(current, received));
    }
  }

  private async check(current: Connection, run: () => Promise<unknown>): Promise<void> {
    this.checking = true;
    try {
      await run();
    } catch {
      this.retire(current, "claw lost");
    } finally {
      this.checking = false;
    }
  }

  private async probe(current: Connection, received: number | undefined): Promise<void> {
    const fresh = await this.dial();
    if (received !== undefined && (await this.staysSilent(current, received))) {
      this.activate(fresh);
      current.close(CONNECTION_CLOSE.claw_lost, "claw lost");
    } else {
      fresh.close(CONNECTION_CLOSE.shutdown, "probe complete");
    }
  }

  private async staysSilent(current: Connection, received: number): Promise<boolean> {
    for (let polls = 0; ; polls++) {
      if (this.connected !== current || receivedDatagrams(current) !== received) {
        return false;
      }
      if (polls === 3) {
        return true;
      }
      await sleepWithAbort(500, this.abort.signal);
    }
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    this.abort.abort();
    await this.options.endpoint.close();
  }
}
