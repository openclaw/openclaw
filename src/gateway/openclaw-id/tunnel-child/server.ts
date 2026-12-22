import {
  BROWSER_CHANNEL_ALPN,
  CONNECTION_CLOSE,
  HEAD_TIMEOUT_MS,
  MAX_CONCURRENT_STREAMS,
  MAX_HEAD_FRAME_BYTES,
  parseRequestHead,
  SHUTDOWN_GRACE_MS,
  STREAM_RESET,
  syntheticPeerAddress,
  TUNNEL_ALPN,
  type IrohEndpointKey,
  type TunnelRequestHead,
} from "../../../../packages/openclaw-id-protocol/src/index.js";
import type { AnswerBrowserChannel } from "../tunnel-ipc.js";
import type { IrohConnection, IrohEndpoint, IrohRecvStream, IrohSendStream } from "./addon.js";
import { exchangeBrowserChannel } from "./browser-channel.js";
import { FrameReader } from "./frames.js";
import { upstreamHeaders } from "./headers.js";
import { proxyHttp, type GatewayIngressTarget } from "./http-proxy.js";
import { logFingerprint } from "./keyfile.js";
import { proxyWs } from "./ws-proxy.js";

export const TUNNEL_ALPN_BYTES = new TextEncoder().encode(TUNNEL_ALPN);

export const BROWSER_CHANNEL_ALPN_BYTES = new TextEncoder().encode(BROWSER_CHANNEL_ALPN);

type BrowserConnection = { id?: number; peerKey: IrohEndpointKey; controller: AbortController };

export class IngressServer {
  private nextChannelId = 0;
  private pendingCount = 0;
  private readonly channels = new Map<IrohConnection, BrowserConnection>();
  private readonly conns = new Map<string, Set<IrohConnection>>();
  private admitted = new Set<string>();
  private stopping = false;

  constructor(
    private readonly params: {
      endpoint: IrohEndpoint;
      answerBrowserChannel?: AnswerBrowserChannel;
      target: GatewayIngressTarget;
      proxyToken: string;
      forwardedProto: "http" | "https";
      log: (message: string) => void;
      onConnectionsChanged?: (count: number) => void;
      idleMs?: number;
    },
  ) {}

  setMembership(admitted: readonly string[]): void {
    this.admitted = new Set(admitted);
    for (const { peerKey, controller } of this.channels.values()) {
      if (!this.admitted.has(peerKey)) {
        controller.abort();
      }
    }
    for (const [peerKey, set] of this.conns) {
      if (!this.admitted.has(peerKey)) {
        this.conns.delete(peerKey);
        for (const conn of set) {
          conn.close(CONNECTION_CLOSE.revoked, "revoked");
        }
        this.params.log(
          `peer removed: peer=${logFingerprint(hexOf(peerKey))} closed_conns=${set.size}`,
        );
        this.notifyConnections();
      }
    }
  }

  connectionCount(): number {
    let count = 0;
    for (const set of this.conns.values()) {
      count += set.size;
    }
    return count;
  }

  async run(): Promise<void> {
    for (;;) {
      let conn: IrohConnection | null;
      try {
        conn = await this.params.endpoint.accept();
      } catch {
        continue;
      }
      if (!conn) {
        return;
      }
      this.handleConnection(conn).catch((error: unknown) =>
        this.params.log(`connection error: ${short(error)}`),
      );
    }
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    for (const { controller } of this.channels.values()) {
      controller.abort();
    }
    for (const set of this.conns.values()) {
      for (const conn of set) {
        conn.close(CONNECTION_CLOSE.shutdown, "shutdown");
      }
    }
    this.conns.clear();
    await Promise.race([
      this.params.endpoint.close(),
      new Promise<void>((resolve) => {
        setTimeout(resolve, SHUTDOWN_GRACE_MS).unref();
      }),
    ]);
  }

  private async handleConnection(conn: IrohConnection): Promise<void> {
    const hex = conn.remoteId();
    // SAFETY: remoteId() is the 64-hex endpoint id, so iroh:<hex> is the formatted key.
    const peerKey = `iroh:${hex}` as IrohEndpointKey;
    const fp = logFingerprint(hex);
    if (this.stopping || !this.admitted.has(peerKey)) {
      conn.close(CONNECTION_CLOSE.not_a_member, "not a member");
      this.params.log(`admission rejected: peer=${fp}`);
      return;
    }
    if (
      this.params.answerBrowserChannel &&
      !(await this.admitBrowser(conn, peerKey, this.params.answerBrowserChannel))
    ) {
      conn.close(CONNECTION_CLOSE.not_a_member, "browser channel refused");
      return;
    }
    conn.setMaxConcurrentBiStreams(MAX_CONCURRENT_STREAMS);
    this.track(peerKey, conn);
    this.params.log(`admission allowed: peer=${fp} path=${conn.pathKind()}`);
    const peerAddress = await syntheticPeerAddress(peerKey);
    await this.serveStreams(conn, peerKey, peerAddress, fp);
  }

  private async admitBrowser(
    conn: IrohConnection,
    peerKey: IrohEndpointKey,
    answer: AnswerBrowserChannel,
  ): Promise<boolean> {
    if (
      this.pendingCount >= MAX_CONCURRENT_STREAMS ||
      this.nextChannelId >= Number.MAX_SAFE_INTEGER
    ) {
      return false;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const channel: BrowserConnection = { peerKey, controller };
    const cancel = () => {
      controller.abort();
      this.channels.delete(conn);
    };
    this.pendingCount++;
    this.channels.set(conn, channel);
    const timer = setTimeout(cancel, HEAD_TIMEOUT_MS).unref();
    const deadline = performance.now() + HEAD_TIMEOUT_MS;
    try {
      conn.setMaxConcurrentBiStreams(1);
      void conn.closed().then(cancel, cancel);
      await Promise.race([
        exchangeBrowserChannel({
          conn,
          clientKey: peerKey,
          serverKey: `iroh:${this.params.endpoint.id()}`,
          answer: (facts) => {
            channel.id = ++this.nextChannelId;
            return answer({ ...facts, id: channel.id });
          },
          signal,
        }),
        new Promise<never>((_, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new Error("Browser channel admission stopped", { cause: signal.reason })),
            { once: true },
          );
        }),
      ]);
      if (signal.aborted || performance.now() >= deadline) {
        cancel();
        return false;
      }
      return true;
    } catch {
      cancel();
      return false;
    } finally {
      clearTimeout(timer);
      this.pendingCount--;
    }
  }

  private track(peerKey: string, conn: IrohConnection): void {
    let set = this.conns.get(peerKey);
    if (!set) {
      set = new Set();
      this.conns.set(peerKey, set);
    }
    set.add(conn);
    this.notifyConnections();
    void conn.closed().then(() => {
      this.conns.get(peerKey)?.delete(conn);
      if (this.conns.get(peerKey)?.size === 0) {
        this.conns.delete(peerKey);
      }
      this.notifyConnections();
    });
  }

  private notifyConnections(): void {
    this.params.onConnectionsChanged?.(this.connectionCount());
  }

  private async serveStreams(
    conn: IrohConnection,
    peerKey: IrohEndpointKey,
    peerAddress: string,
    fp: string,
  ): Promise<void> {
    const slots = new Slots(MAX_CONCURRENT_STREAMS);
    for (;;) {
      await slots.acquire();
      let bi: { send: IrohSendStream; recv: IrohRecvStream };
      try {
        bi = await conn.acceptBi();
      } catch {
        return;
      }
      this.handleStream(conn, bi, peerKey, peerAddress, fp)
        .catch((error: unknown) => this.params.log(`stream error peer=${fp}: ${short(error)}`))
        .finally(() => slots.release());
    }
  }

  private async handleStream(
    conn: IrohConnection,
    bi: { send: IrohSendStream; recv: IrohRecvStream },
    peerKey: IrohEndpointKey,
    peerAddress: string,
    fp: string,
  ): Promise<void> {
    const reader = new FrameReader(bi.recv);
    const head = await readHead(reader);
    if (!head) {
      await bi.send.reset(STREAM_RESET.bad_request).catch(() => {});
      return;
    }
    const channel = this.channels.get(conn);
    if (
      !this.admitted.has(peerKey) ||
      (this.params.answerBrowserChannel && (!channel?.id || channel.controller.signal.aborted))
    ) {
      conn.close(CONNECTION_CLOSE.revoked, "revoked");
      return;
    }
    const headers = upstreamHeaders(
      head.headers,
      {
        peerKey,
        channelId: channel?.id,
        proxyToken: this.params.proxyToken,
        peerAddress,
        forwardedProto: this.params.forwardedProto,
      },
      head.kind,
    );
    const startedAt = Date.now();
    const status =
      head.kind === "ws"
        ? await proxyWs({ head, reader, send: bi.send, headers, target: this.params.target })
        : await proxyHttp({
            head,
            reader,
            send: bi.send,
            headers,
            target: this.params.target,
            idleMs: this.params.idleMs,
          });
    const method = head.kind === "http" ? head.method : "GET";
    this.params.log(
      `${head.kind} peer=${fp} ${method} ${head.path.split("?")[0]} -> ${status} (${Date.now() - startedAt}ms)`,
    );
  }
}

async function readHead(reader: FrameReader): Promise<TunnelRequestHead | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const frame = await Promise.race([
      reader.next(MAX_HEAD_FRAME_BYTES),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("HEAD timeout")), HEAD_TIMEOUT_MS);
      }),
    ]);
    if (!frame) {
      return null;
    }
    const head = parseRequestHead(frame);
    return head.path.startsWith("//") || hasControlOrSpace(head.path) ? null : head;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

class Slots {
  private waiters: Array<() => void> = [];

  constructor(private free: number) {}

  acquire(): Promise<void> {
    if (this.free > 0) {
      this.free -= 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  release(): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter();
    } else {
      this.free += 1;
    }
  }
}

function hexOf(peerKey: string): string {
  return peerKey.startsWith("iroh:") ? peerKey.slice("iroh:".length) : peerKey;
}

function short(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 160);
}
