import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { RawData } from "ws";
import {
  WebSocket as NpmWebSocket,
  WebSocketServer as NpmWebSocketServer,
} from "../../../packages/gateway-client/src/websocket.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createOneTimeTicketStore } from "../../shared/one-time-ticket-store.js";
import {
  markWebSocketUpgradeAccepted,
  rejectWebSocketUpgrade,
} from "../../shared/websocket-upgrade-reject.js";
import { getRemoteControlUiIngressContext } from "../ingress-attribution.js";
import { startWebSocketKeepalive } from "../websocket-keepalive.js";
import { connectRfbAttachment, type DesktopRfbAttachment } from "./attachment.js";
import { mintDesktopAudioObserver } from "./audio-bridge.js";
import type { DesktopAudioSource } from "./managed-linux-audio.js";
import {
  hasCurrentDesktopObserveRequester,
  type DesktopObserveRequester,
} from "./observe-requester.js";
import {
  preauthenticateRfb,
  RfbAuthenticationRejectedError,
  RfbPreauthBuffer,
  type RfbPreauthDescriptor,
  type RfbPreauthPeer,
  RfbPreauthTimeoutError,
  writeRfbPreauthFrame,
} from "./rfb-preauth.js";
import { createRfbClientMessageFilter } from "./rfb-view-only-filter.js";
import type { DesktopSessionRegistry } from "./session-registry.js";

type WebSocket = import("ws").WebSocket;

export const DESKTOP_OBSERVE_PATH = "/desktop/observe";
const TOKEN_TTL_MS = 60_000;
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const PAUSE_BUFFERED_BYTES = 4 * 1024 * 1024;
const RESUME_CHECK_MS = 25;
const observerLog = createSubsystemLogger("gateway/desktop");

type DesktopCloseTrigger =
  | "owner-close"
  | "browser-close"
  | "browser-error"
  | "stream-close"
  | "stream-error"
  | "authority-revoked"
  | "invalid-view-only-stream"
  | "authentication-failed";

type DesktopObserverTokenEntry = {
  sourceKey: string;
  ownerEpoch: number;
  control: boolean;
  attachment: DesktopRfbAttachment;
  preauth?: RfbPreauthDescriptor;
  requester?: DesktopObserveRequester;
  isAdmitted?: () => Promise<boolean>;
  onAbandon?: () => Promise<void>;
  release?: () => void;
  audio?: ReturnType<typeof mintDesktopAudioObserver>;
};

const observerTokens = createOneTimeTicketStore<DesktopObserverTokenEntry>({
  ttlMs: TOKEN_TTL_MS,
  onExpire: (entry) => {
    entry.audio?.close();
    entry.release?.();
  },
});
const desktopObserverWss = new NpmWebSocketServer({
  noServer: true,
  maxPayload: MAX_PAYLOAD_BYTES,
});

export function mintDesktopObserverToken(params: {
  sourceKey: string;
  ownerEpoch: number;
  control: boolean;
  attachment: DesktopRfbAttachment;
  preauth?: RfbPreauthDescriptor;
  requester?: DesktopObserveRequester;
  isAdmitted?: () => Promise<boolean>;
  onAbandon?: () => Promise<void>;
  release?: () => void;
  nowMs?: number;
  audio?: DesktopAudioSource;
}) {
  const { nowMs, audio: source, ...payload } = params;
  const audio =
    source && params.preauth
      ? mintDesktopAudioObserver({ source, requester: params.requester })
      : undefined;
  const minted = observerTokens.mint(
    { ...payload, ...(audio ? { audio } : {}) },
    {
      nowMs,
      revokeSignal:
        params.requester?.isCurrent() === false ? AbortSignal.abort() : params.requester?.signal,
    },
  );
  return { ...minted, ...(audio ? { audio: audio.descriptor } : {}) };
}

export async function releaseDesktopObserverToken(
  wsPath: string,
  requester: DesktopObserveRequester | undefined,
): Promise<boolean> {
  const connId = requester?.connId;
  if (!connId || !requester.isCurrent()) {
    return false;
  }
  const resource = URL.parse(wsPath, "http://127.0.0.1");
  if (resource?.pathname !== DESKTOP_OBSERVE_PATH) {
    return false;
  }
  const entry = observerTokens.consume(
    resource.searchParams.get("token") ?? "",
    Date.now(),
    (candidate) =>
      candidate.requester?.connId === connId &&
      candidate.requester.isCurrent() &&
      requester.isCurrent(),
  );
  if (!entry) {
    return false;
  }
  entry.audio?.close();
  entry.release?.();
  await entry.onAbandon?.();
  return true;
}

function rawDataBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data);
  }
  return Buffer.from(data);
}

class WebSocketPreauthPeer extends RfbPreauthBuffer implements RfbPreauthPeer {
  private readonly onMessage = (data: RawData, isBinary: boolean) => {
    if (!isBinary) {
      this.fail(new Error("RFB browser sent a non-binary handshake frame"));
    } else {
      this.push(rawDataBuffer(data));
    }
  };
  private readonly onClose = () => {
    this.fail(new Error("RFB browser closed during authentication negotiation"));
  };
  private readonly onError = () => {
    this.fail(new Error("RFB browser failed during authentication negotiation"));
  };

  constructor(private readonly ws: WebSocket) {
    super();
    ws.on("message", this.onMessage);
    ws.once("close", this.onClose);
    ws.once("error", this.onError);
  }

  async write(buffer: Buffer, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      throw signal.reason;
    }
    await writeRfbPreauthFrame(signal, (done) => this.ws.send(buffer, { binary: true }, done));
  }

  detach(): Buffer {
    this.ws.off("message", this.onMessage);
    this.ws.off("close", this.onClose);
    this.ws.off("error", this.onError);
    return this.takeBuffered();
  }
}

type DesktopObserveDeps = {
  registry: Pick<DesktopSessionRegistry, "attachObserver" | "claimStream">;
};

export function handleDesktopObserveUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  deps: DesktopObserveDeps,
): boolean {
  const resource = new URL(req.url ?? "/", "http://127.0.0.1");
  if (resource.pathname !== DESKTOP_OBSERVE_PATH) {
    return false;
  }
  const token = resource.searchParams.get("token") ?? "";
  const ingress = getRemoteControlUiIngressContext(req);
  const entry = observerTokens.consume(token);
  const isCurrent = () => hasCurrentDesktopObserveRequester(entry?.requester, req);
  const reject = () => {
    entry?.audio?.close();
    entry?.release?.();
    rejectWebSocketUpgrade(socket, { status: 401 });
  };
  if (!entry || !isCurrent()) {
    reject();
    return true;
  }
  if (entry.release) {
    socket.once("close", entry.release);
  }
  const accept = () => acceptDesktopObserver(req, socket, head, deps, entry);
  if (entry.isAdmitted) {
    void entry
      .isAdmitted()
      .then(
        (admitted) => (admitted && isCurrent() && !ingress?.signal.aborted ? accept() : reject()),
        reject,
      );
  } else {
    accept();
  }
  return true;
}

function acceptDesktopObserver(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  deps: DesktopObserveDeps,
  entry: DesktopObserverTokenEntry,
): void {
  const ingress = getRemoteControlUiIngressContext(req);
  const isCurrent = () => hasCurrentDesktopObserveRequester(entry.requester, req);
  const release = entry.release;
  desktopObserverWss.handleUpgrade(req, socket, head, (ws) => {
    markWebSocketUpgradeAccepted(socket);
    if (release) {
      socket.off("close", release);
    }
    const claimedStream =
      entry.attachment.kind === "stream"
        ? deps.registry.claimStream(entry.sourceKey, entry.attachment)
        : undefined;
    if (entry.attachment.kind === "stream" && !claimedStream) {
      entry.audio?.close();
      release?.();
      ws.close(1013, "desktop stream unavailable");
      return;
    }
    const observer = deps.registry.attachObserver(entry.sourceKey, {
      control: entry.control,
      operatorName: entry.requester?.operatorName,
      ownerEpoch: entry.ownerEpoch,
      close: (code, reason) => closeBoth(code, reason, "owner-close"),
    });
    if (!observer) {
      entry.audio?.close();
      release?.();
      claimedStream?.destroy();
      ws.close(1013, "desktop observer limit");
      return;
    }
    const desktopSocket =
      entry.attachment.kind === "stream" ? claimedStream : connectRfbAttachment(entry.attachment);
    if (!desktopSocket) {
      entry.audio?.close();
      release?.();
      observer.release();
      ws.close(1013, "desktop stream unavailable");
      return;
    }
    let closeCause: { trigger: DesktopCloseTrigger; code: number } | undefined;
    let resumeTimer: ReturnType<typeof setInterval> | undefined;
    const stopKeepalive = startWebSocketKeepalive(ws);
    const resumeWebSocket = () => ws.resume();
    desktopSocket.on("drain", resumeWebSocket);

    const closeBoth = (code: number, reason: string, trigger: DesktopCloseTrigger) => {
      if (closeCause) {
        return;
      }
      closeCause = { trigger, code };
      entry.audio?.close();
      entry.requester?.signal?.removeEventListener("abort", onRequesterGone);
      release?.();
      ingress?.signal.removeEventListener("abort", onRequesterGone);
      stopKeepalive();
      clearInterval(resumeTimer);
      resumeTimer = undefined;
      observer.release();
      desktopSocket.off("drain", resumeWebSocket);
      ws.resume();
      desktopSocket.destroy();
      if (ws.readyState === NpmWebSocket.OPEN || ws.readyState === NpmWebSocket.CONNECTING) {
        ws.close(code, reason);
      }
    };
    const onRequesterGone = () => closeBoth(4006, "authority_revoked", "authority-revoked");

    const startSplice = (browserRemainder: Buffer = Buffer.alloc(0), preauthenticated = false) => {
      if (!isCurrent()) {
        onRequesterGone();
        return;
      }
      if (preauthenticated) {
        entry.audio?.activate();
      }
      const clientMessageFilter = entry.control
        ? undefined
        : createRfbClientMessageFilter({
            startPhase: preauthenticated ? "clientInit" : "version",
          });
      const forwardClientChunk = (chunk: Buffer) => {
        if (!isCurrent()) {
          onRequesterGone();
          return;
        }
        const result = clientMessageFilter?.filter(chunk);
        if (result && "error" in result) {
          closeBoth(1008, "invalid view-only RFB stream", "invalid-view-only-stream");
          return;
        }
        const forward = result?.forward ?? chunk;
        if (forward.length > 0 && !desktopSocket.write(forward)) {
          ws.pause();
        }
      };
      ws.on("message", (data, isBinary) => {
        if (!isBinary || closeCause) {
          return;
        }
        forwardClientChunk(rawDataBuffer(data));
      });
      desktopSocket.on("data", (chunk) => {
        if (closeCause || ws.readyState !== NpmWebSocket.OPEN) {
          return;
        }
        if (!isCurrent()) {
          onRequesterGone();
          return;
        }
        ws.send(chunk, { binary: true });
        if (ws.bufferedAmount <= PAUSE_BUFFERED_BYTES || resumeTimer) {
          return;
        }
        desktopSocket.pause();
        resumeTimer = setInterval(() => {
          if (ws.bufferedAmount <= PAUSE_BUFFERED_BYTES) {
            clearInterval(resumeTimer);
            resumeTimer = undefined;
            desktopSocket.resume();
          }
        }, RESUME_CHECK_MS).unref();
      });
      if (browserRemainder.length > 0) {
        forwardClientChunk(browserRemainder);
      }
    };

    ws.once("close", (closeCode) => {
      closeBoth(1000, "desktop observer closed", "browser-close");
      observerLog.info("desktop observer closed", {
        sourceKey: entry.sourceKey,
        ownerEpoch: entry.ownerEpoch,
        ...(entry.attachment.kind === "stream" ? { streamId: entry.attachment.streamId } : {}),
        trigger: closeCause?.trigger,
        cleanupCode: closeCause?.code,
        closeCode,
      });
    });
    ws.once("error", () => closeBoth(1011, "desktop observer failed", "browser-error"));
    desktopSocket.once("close", () => closeBoth(1000, "desktop stream closed", "stream-close"));
    desktopSocket.once("end", () => closeBoth(1000, "desktop stream closed", "stream-close"));
    desktopSocket.once("error", () =>
      closeBoth(
        1011,
        entry.preauth ? "desktop connection failed during authentication" : "desktop stream failed",
        "stream-error",
      ),
    );

    entry.requester?.signal?.addEventListener("abort", onRequesterGone, { once: true });
    ingress?.signal.addEventListener("abort", onRequesterGone, { once: true });
    if (entry.requester?.signal?.aborted || !isCurrent()) {
      onRequesterGone();
      return;
    }

    if (!entry.preauth) {
      startSplice();
      return;
    }

    const preauth = entry.preauth;
    const browser = new WebSocketPreauthPeer(ws);
    void (async () => {
      try {
        await preauthenticateRfb({
          server: desktopSocket,
          browser,
          preauth,
          signal: ingress?.signal,
          assertCurrent: () => {
            if (!isCurrent()) {
              throw new Error("Desktop observer connection ended. Reconnect and try again.");
            }
          },
        });
        const remainder = browser.detach();
        entry.preauth = undefined;
        if (!closeCause) {
          startSplice(remainder, true);
        }
      } catch (error) {
        browser.detach();
        entry.preauth = undefined;
        closeBoth(
          error instanceof RfbAuthenticationRejectedError ? 1008 : 1011,
          error instanceof RfbPreauthTimeoutError
            ? "desktop authentication timed out"
            : error instanceof RfbAuthenticationRejectedError
              ? preauth.auth === "ard-account"
                ? "macOS denied desktop access; check credentials and Screen Sharing or Remote Management Observe/Control permissions"
                : "desktop VNC authentication rejected"
              : "desktop security negotiation failed; check the desktop service and reconnect",
          "authentication-failed",
        );
      }
    })();
  });
}
