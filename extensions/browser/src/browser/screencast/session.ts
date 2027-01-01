import type { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import type { CDPSession, Frame, Page } from "playwright-core";
import { getPwAiModule } from "../pw-ai-module.js";
import { watchPanelPasskeys } from "../pw-panel-passkeys.js";
import { frameOwnsPanelSelect } from "../pw-panel-select.js";
import { watchTabAudio } from "../pw-tab-audio.js";
import { readJpegDimensions } from "./jpeg-dimensions.js";
import { clearBrowserScreencastTokens, type BrowserScreencastTokenParams } from "./tokens.js";

const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
const CONGESTED_ACK_DELAY_MS = 50;
const SETTLE_STILL_DELAY_MS = 200;
const SETTLE_STILL_MIN_QUALITY = 85;
const MAX_SETTLED_SCALE = 2;
const sessions = new Map<string, BrowserScreencastSession>();

type ScreencastFrame = {
  sessionId: number;
  data: string;
  metadata: {
    deviceWidth: number;
    deviceHeight: number;
    pageScaleFactor?: number;
    scrollOffsetX: number;
    scrollOffsetY: number;
    timestamp?: number;
  };
};
type ScreencastViewport = {
  url: string;
  cssWidth: number;
  cssHeight: number;
  scrollX: number;
  scrollY: number;
};
type ViewerRequester = {
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  release?: () => void;
  trackWork?: <T>(work: Promise<T>) => Promise<T>;
  maxWidth: number;
  maxHeight: number;
};
type ViewerIngress = Pick<ViewerRequester, "signal" | "isCurrent" | "trackWork">;

class BrowserScreencastSession {
  readonly viewers = new Map<WebSocket, ViewerRequester>();
  private readonly readyViewers = new Set<WebSocket>();
  private readonly acknowledgements = new Set<ReturnType<typeof setTimeout>>();
  private pendingAck: (() => void) | undefined;
  private page?: Page;
  private capture?: { cdp: CDPSession; onFrame: (frame: ScreencastFrame) => void };
  private captureDrain: Promise<void> = Promise.resolve();
  closed = false;
  private navigationEpoch = 0;
  private frameGeneration = 0;
  private lastStillGeneration = 0;
  private settleTimer?: ReturnType<typeof setTimeout>;
  private stillInFlight = false;
  private settledEchoGuard?: ScreencastViewport & {
    cdp: CDPSession;
    suppressFirst: boolean;
    sourceJpeg: Buffer;
    restartJpeg?: Buffer;
  };
  private checkedUrl?: string;
  private metadata?: { url: string; title: string };
  private passkeyPending = false;
  private unwatchAudio?: () => void;
  private unwatchPasskeys?: () => void;
  private stopPromise?: Promise<void>;
  private readonly pending = new Set<Promise<void>>();

  constructor(
    readonly key: string,
    readonly params: BrowserScreencastTokenParams,
  ) {
    params.lifecycleSignal.addEventListener("abort", this.onTargetClosed, { once: true });
  }

  addViewer(ws: WebSocket, requester: ViewerRequester): void {
    const onRequesterGone = () => ws.close(4006, "authority_revoked");
    this.viewers.set(ws, requester);
    for (const work of this.pending) {
      void requester.trackWork?.(work);
    }
    ws.once("close", () => {
      requester.signal?.removeEventListener("abort", onRequesterGone);
      requester.release?.();
      this.viewers.delete(ws);
      this.readyViewers.delete(ws);
      if (this.viewers.size === 0) {
        const cleanup = this.close();
        void requester.trackWork?.(cleanup);
      }
    });
    requester.signal?.addEventListener("abort", onRequesterGone, { once: true });
    if (!this.isViewerCurrent(ws)) {
      return;
    }
    this.sendReady();
  }

  trackWork(work: Promise<void>): Promise<void> {
    this.pending.add(work);
    void work.then(
      () => this.pending.delete(work),
      () => this.pending.delete(work),
    );
    for (const requester of this.viewers.values()) {
      void requester.trackWork?.(work);
    }
    return work;
  }

  private isViewerCurrent(ws: WebSocket): boolean {
    const requester = this.viewers.get(ws);
    if (!requester) {
      return false;
    }
    if (requester.signal?.aborted || requester.isCurrent?.() === false) {
      ws.close(4006, "authority_revoked");
      return false;
    }
    return true;
  }

  private isCurrent(): boolean {
    if (this.closed) {
      return false;
    }
    try {
      this.params.lifecycleSignal.throwIfAborted();
      this.params.assertCurrent();
      if (![...this.viewers.keys()].some((ws) => this.isViewerCurrent(ws))) {
        this.onTargetClosed();
        return false;
      }
      return true;
    } catch {
      this.onTargetClosed();
      return false;
    }
  }

  async start(): Promise<void> {
    try {
      if (!this.isCurrent()) {
        return;
      }
      const pw = await getPwAiModule();
      if (!this.isCurrent()) {
        return;
      }
      if (!pw) {
        await this.close(4005, "unsupported");
        return;
      }
      const page = await pw.getPageForTargetId({
        cdpUrl: this.params.cdpUrl,
        targetId: this.params.targetId,
        cdpPolicy: this.params.cdpPolicy,
      });
      if (!this.isCurrent() || page.isClosed()) {
        this.onTargetClosed();
        return;
      }
      this.page = page;
      page.on("close", this.onTargetClosed);
      page.on("framenavigated", this.onNavigation);
      page.on("framedetached", this.onSelectFrameChanged);
      page.on("load", this.onLoad);
      await this.checkNavigation(page.url());
      if (!this.closed) {
        this.unwatchAudio = watchTabAudio(({ cdpUrl }) => {
          if (
            cdpUrl === this.params.cdpUrl &&
            this.metadata?.url === this.checkedUrl &&
            page.url() === this.checkedUrl
          ) {
            for (const ws of this.readyViewers) {
              this.send(ws, '{"type":"audio"}');
            }
          }
        });
      }
      if (this.params.observePasskeys && !this.closed) {
        const unwatch = await watchPanelPasskeys(page, (pending) => {
          if (this.passkeyPending === pending) {
            return;
          }
          this.passkeyPending = pending;
          if (
            !this.closed &&
            this.metadata?.url === this.checkedUrl &&
            page.url() === this.checkedUrl
          ) {
            this.publishMetadata();
          }
        });
        if (this.closed) {
          unwatch();
        } else {
          this.unwatchPasskeys = unwatch;
        }
      }
    } catch {
      await this.close(4004, "target_closed");
    }
  }

  private readonly onTargetClosed = (): void => {
    void this.close(4004, "target_closed");
  };

  private readonly onCdpClosed = (cdp: CDPSession): void => {
    if (this.capture?.cdp === cdp) {
      this.onTargetClosed();
    }
  };

  private readonly onNavigation = (frame: Frame): void => {
    if (frame === this.page?.mainFrame()) {
      void this.trackWork(this.checkNavigation(this.page.url()));
    } else {
      this.onSelectFrameChanged(frame);
    }
  };

  private readonly onSelectFrameChanged = (frame: Frame): void => {
    if (this.page && this.metadata && frameOwnsPanelSelect(this.page, frame)) {
      this.publishMetadata(true);
    }
  };

  private readonly onLoad = (): void => {
    void this.trackWork(this.updateMetadata(this.navigationEpoch));
  };

  private async checkNavigation(url: string): Promise<void> {
    const retired = this.retireCapture();
    const epoch = this.navigationEpoch;
    try {
      await this.params.checkNavigationAllowed(url);
    } catch {
      if (epoch === this.navigationEpoch) {
        void this.close(4003, "navigation_blocked");
      }
      return;
    }
    const page = this.page;
    const current = () => this.isCurrent() && epoch === this.navigationEpoch && page?.url() === url;
    if (!page || !current()) {
      return;
    }
    try {
      await retired;
      if (!current()) {
        return;
      }
      const cdp = await page.context().newCDPSession(page);
      if (!current()) {
        await cdp.detach().catch(() => {});
        return;
      }
      const onFrame = (frame: ScreencastFrame) => this.onFrame(cdp, frame);
      this.capture = { cdp, onFrame };
      cdp.on("close", this.onCdpClosed);
      cdp.on("Page.screencastFrame", onFrame);
      this.checkedUrl = url;
      await this.updateMetadata(epoch, true);
      if (!current() || this.capture?.cdp !== cdp) {
        return;
      }
      await this.startCdpScreencast(cdp);
    } catch {
      if (current()) {
        this.onTargetClosed();
      }
    }
  }

  private async updateMetadata(epoch: number, navigated = false): Promise<void> {
    const page = this.page;
    const url = this.checkedUrl;
    if (!page || url === undefined || page.url() !== url) {
      return;
    }
    const title = await page.title().catch(() => "");
    if (!this.isCurrent() || epoch !== this.navigationEpoch || this.checkedUrl !== page.url()) {
      return;
    }
    this.metadata = { url, title };
    this.publishMetadata(navigated);
  }

  private publishMetadata(navigated = false): void {
    for (const ws of this.readyViewers) {
      this.send(
        ws,
        JSON.stringify({
          type: "meta",
          ...this.metadata,
          ...(navigated && { navigated: true }),
          ...(this.passkeyPending && { passkeyPending: true }),
        }),
      );
    }
    this.sendReady();
  }

  private sendReady(): void {
    if (
      !this.isCurrent() ||
      !this.metadata ||
      this.metadata.url !== this.checkedUrl ||
      this.page?.url() !== this.checkedUrl
    ) {
      return;
    }
    let joined = false;
    for (const ws of this.viewers.keys()) {
      if (
        !this.readyViewers.has(ws) &&
        this.send(
          ws,
          JSON.stringify({
            type: "ready",
            targetId: this.params.targetId,
            ...this.metadata,
            ...(this.passkeyPending && { passkeyPending: true }),
          }),
        )
      ) {
        this.readyViewers.add(ws);
        joined = true;
      }
    }
    if (joined) {
      this.pendingAck?.();
    }
  }

  private send(ws: WebSocket, data: string | Buffer, onWritten?: () => void): boolean {
    if (!this.isViewerCurrent(ws) || ws.readyState !== 1) {
      return false;
    }
    if (typeof data !== "string" && ws.bufferedAmount >= MAX_BUFFERED_BYTES) {
      return false;
    }
    try {
      ws.send(data, (error) => {
        if (error) {
          ws.terminate();
        }
        onWritten?.();
      });
      return true;
    } catch {
      ws.terminate();
      return false;
    }
  }

  private onFrame(cdp: CDPSession, frame: ScreencastFrame): void {
    const page = this.page;
    if (this.capture?.cdp !== cdp || !page || !this.isCurrent()) {
      return;
    }
    const url = this.checkedUrl;
    const pageUrl = page.url();
    if (pageUrl !== url) {
      void this.trackWork(this.checkNavigation(pageUrl));
      return;
    }
    if (url === undefined) {
      return;
    }
    const jpeg = Buffer.from(frame.data, "base64");
    if (this.consumeRestartFrameEcho(cdp, url, frame, jpeg)) {
      return;
    }
    this.frameGeneration += 1;
    this.clearSettleTimer();
    const wire = this.encodeFrameWire(
      {
        url,
        cssWidth: frame.metadata.deviceWidth,
        cssHeight: frame.metadata.deviceHeight,
        scrollX: frame.metadata.scrollOffsetX,
        scrollY: frame.metadata.scrollOffsetY,
        ts: frame.metadata.timestamp,
      },
      jpeg,
    );
    let acked = false;
    const ack = () => {
      if (this.pendingAck === ack) {
        this.pendingAck = undefined;
      }
      if (acked || this.capture?.cdp !== cdp || !this.isCurrent()) {
        return;
      }
      acked = true;
      this.ackScreencastFrame(cdp, frame.sessionId);
    };
    let accepted = false;
    for (const ws of this.readyViewers) {
      accepted = this.send(ws, wire, ack) || accepted;
    }
    if (accepted) {
      this.scheduleSettledStill(cdp, url, frame, jpeg);
      if (!acked) {
        this.pendingAck = ack;
      }
      return;
    }
    const timer = setTimeout(() => {
      this.acknowledgements.delete(timer);
      ack();
    }, CONGESTED_ACK_DELAY_MS);
    timer.unref();
    this.acknowledgements.add(timer);
  }

  private ackScreencastFrame(cdp: CDPSession, sessionId: number): void {
    void this.trackWork(
      cdp
        .send("Page.screencastFrameAck", { sessionId })
        .then(() => undefined)
        .catch(() => {
          if (this.capture?.cdp === cdp) {
            this.onTargetClosed();
          }
        }),
    );
  }

  private encodeFrameWire(meta: ScreencastViewport & { ts?: number }, jpeg: Buffer): Buffer {
    const header = Buffer.from(JSON.stringify(meta), "utf8");
    const wire = Buffer.allocUnsafe(4 + header.length + jpeg.length);
    wire.writeUInt32BE(header.length, 0);
    header.copy(wire, 4);
    jpeg.copy(wire, 4 + header.length);
    return wire;
  }

  private clearSettleTimer(): void {
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = undefined;
    }
  }

  private startCdpScreencast(cdp: CDPSession): Promise<unknown> {
    return cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: this.params.quality,
      maxWidth: this.params.maxWidth,
      maxHeight: this.params.maxHeight,
      everyNthFrame: 1,
    });
  }

  private consumeRestartFrameEcho(
    cdp: CDPSession,
    url: string,
    frame: ScreencastFrame,
    jpeg: Buffer,
  ): boolean {
    const guard = this.settledEchoGuard;
    if (!guard) {
      return false;
    }
    const sameViewport =
      guard.cdp === cdp &&
      guard.url === url &&
      guard.cssWidth === frame.metadata.deviceWidth &&
      guard.cssHeight === frame.metadata.deviceHeight &&
      guard.scrollX === frame.metadata.scrollOffsetX &&
      guard.scrollY === frame.metadata.scrollOffsetY;
    if (!sameViewport) {
      this.settledEchoGuard = undefined;
      return false;
    }
    const isEcho =
      guard.suppressFirst ||
      jpeg.equals(guard.sourceJpeg) ||
      (guard.restartJpeg !== undefined && jpeg.equals(guard.restartJpeg));
    if (!isEcho) {
      this.settledEchoGuard = undefined;
      return false;
    }
    if (guard.suppressFirst) {
      guard.suppressFirst = false;
      guard.restartJpeg = jpeg;
    }
    this.ackScreencastFrame(cdp, frame.sessionId);
    return true;
  }

  private scheduleSettledStill(
    cdp: CDPSession,
    url: string,
    frame: ScreencastFrame,
    jpeg: Buffer,
  ): void {
    const { deviceWidth: cssWidth, deviceHeight: cssHeight, pageScaleFactor } = frame.metadata;
    if (!(cssWidth > 0 && cssHeight > 0)) {
      return;
    }
    if (pageScaleFactor !== undefined && Math.abs(pageScaleFactor - 1) > 0.01) {
      return;
    }
    const jpegDims = readJpegDimensions(jpeg);
    if (!jpegDims) {
      return;
    }
    let desiredMaxWidth = 0;
    let desiredMaxHeight = 0;
    for (const ws of this.readyViewers) {
      const requester = this.viewers.get(ws);
      if (!requester) {
        continue;
      }
      desiredMaxWidth = Math.max(desiredMaxWidth, requester.maxWidth);
      desiredMaxHeight = Math.max(desiredMaxHeight, requester.maxHeight);
    }
    const scale = Math.min(
      MAX_SETTLED_SCALE,
      desiredMaxWidth / cssWidth,
      desiredMaxHeight / cssHeight,
    );
    if (!Number.isFinite(scale) || scale <= 1.05) {
      return;
    }
    const targetWidth = Math.floor(cssWidth * scale);
    const targetHeight = Math.floor(cssHeight * scale);
    if (jpegDims.width >= targetWidth - 1 && jpegDims.height >= targetHeight - 1) {
      return;
    }
    const epoch = this.navigationEpoch;
    const generation = this.frameGeneration;
    const scrollX = frame.metadata.scrollOffsetX;
    const scrollY = frame.metadata.scrollOffsetY;
    const ts = frame.metadata.timestamp;
    const timer = setTimeout(() => {
      if (this.settleTimer === timer) {
        this.settleTimer = undefined;
      }
      void this.trackWork(
        this.captureSettledStill({
          cdp,
          url,
          epoch,
          generation,
          cssWidth,
          cssHeight,
          scrollX,
          scrollY,
          scale,
          jpegDims,
          sourceJpeg: jpeg,
          ts,
        }),
      );
    }, SETTLE_STILL_DELAY_MS);
    timer.unref();
    this.settleTimer = timer;
  }

  private async captureSettledStill(
    params: ScreencastViewport & {
      cdp: CDPSession;
      epoch: number;
      generation: number;
      scale: number;
      jpegDims: { width: number; height: number };
      sourceJpeg: Buffer;
      ts?: number;
    },
  ): Promise<void> {
    const isStillCurrent = () =>
      !this.closed &&
      this.isCurrent() &&
      this.capture?.cdp === params.cdp &&
      this.navigationEpoch === params.epoch &&
      this.frameGeneration === params.generation &&
      this.checkedUrl === params.url &&
      this.page?.url() === params.url;
    if (this.stillInFlight || this.lastStillGeneration === params.generation || !isStillCurrent()) {
      return;
    }
    const wantStill = (ws: WebSocket) => {
      const requester = this.viewers.get(ws);
      return (
        requester !== undefined &&
        (requester.maxWidth > params.jpegDims.width || requester.maxHeight > params.jpegDims.height)
      );
    };
    if (![...this.readyViewers].some(wantStill)) {
      return;
    }
    this.stillInFlight = true;
    let screencastStopped = false;
    let sentStill = false;
    try {
      await params.cdp.send("Page.stopScreencast");
      screencastStopped = true;
      if (!isStillCurrent()) {
        return;
      }
      const captured: unknown = await params.cdp.send("Page.captureScreenshot", {
        format: "jpeg",
        quality: Math.max(this.params.quality, SETTLE_STILL_MIN_QUALITY),
        fromSurface: true,
        clip: {
          x: params.scrollX,
          y: params.scrollY,
          width: params.cssWidth,
          height: params.cssHeight,
          scale: params.scale,
        },
      });
      const data =
        typeof captured === "object" && captured !== null && "data" in captured
          ? captured.data
          : undefined;
      if (!isStillCurrent() || typeof data !== "string" || data.length === 0) {
        return;
      }
      const stillJpeg = Buffer.from(data, "base64");
      const stillDims = readJpegDimensions(stillJpeg);
      if (
        !stillDims ||
        (stillDims.width <= params.jpegDims.width && stillDims.height <= params.jpegDims.height)
      ) {
        return;
      }
      this.lastStillGeneration = params.generation;
      const wire = this.encodeFrameWire(
        {
          url: params.url,
          cssWidth: params.cssWidth,
          cssHeight: params.cssHeight,
          scrollX: params.scrollX,
          scrollY: params.scrollY,
          ts: params.ts,
        },
        stillJpeg,
      );
      for (const ws of this.readyViewers) {
        if (wantStill(ws)) {
          sentStill = this.send(ws, wire) || sentStill;
        }
      }
    } catch {
      sentStill = false;
    } finally {
      this.stillInFlight = false;
      if (
        screencastStopped &&
        !this.closed &&
        this.isCurrent() &&
        this.capture?.cdp === params.cdp &&
        this.navigationEpoch === params.epoch
      ) {
        if (sentStill) {
          this.settledEchoGuard = {
            cdp: params.cdp,
            url: params.url,
            cssWidth: params.cssWidth,
            cssHeight: params.cssHeight,
            scrollX: params.scrollX,
            scrollY: params.scrollY,
            suppressFirst: true,
            sourceJpeg: params.sourceJpeg,
          };
        }
        try {
          await this.startCdpScreencast(params.cdp);
        } catch {
          this.settledEchoGuard = undefined;
          if (this.capture?.cdp === params.cdp) {
            this.onTargetClosed();
          }
        }
      }
    }
  }

  close(code?: number, reason?: string): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    this.closed = true;
    this.unwatchAudio?.();
    this.unwatchPasskeys?.();
    this.params.lifecycleSignal.removeEventListener("abort", this.onTargetClosed);
    this.page?.off("close", this.onTargetClosed);
    this.page?.off("framenavigated", this.onNavigation);
    this.page?.off("framedetached", this.onSelectFrameChanged);
    this.page?.off("load", this.onLoad);
    const viewers = [...this.viewers.keys()];
    const requesters = [...this.viewers.values()];
    this.viewers.clear();
    this.readyViewers.clear();
    this.stopPromise = this.retireCapture().finally(() => {
      if (sessions.get(this.key) === this) {
        sessions.delete(this.key);
      }
    });
    for (const requester of requesters) {
      void requester.trackWork?.(this.stopPromise);
    }
    for (const ws of viewers) {
      ws.close(code, reason);
    }
    return this.stopPromise;
  }

  private retireCapture(): Promise<void> {
    this.checkedUrl = undefined;
    this.navigationEpoch += 1;
    this.frameGeneration += 1;
    this.lastStillGeneration = 0;
    this.settledEchoGuard = undefined;
    this.clearSettleTimer();
    const capture = this.capture;
    this.capture = undefined;
    this.pendingAck = undefined;
    for (const timer of this.acknowledgements) {
      clearTimeout(timer);
    }
    this.acknowledgements.clear();
    if (capture) {
      const { cdp, onFrame } = capture;
      cdp.off("close", this.onCdpClosed);
      cdp.off("Page.screencastFrame", onFrame);
      this.captureDrain = Promise.all([this.captureDrain, cdp.detach().catch(() => {})]).then(
        () => {},
      );
    }
    return this.captureDrain;
  }
}

export function attachBrowserScreencastViewer(
  params: BrowserScreencastTokenParams,
  ws: WebSocket,
  ingress?: ViewerIngress,
): void {
  if (
    params.requesterSignal?.aborted ||
    params.isRequesterCurrent?.() === false ||
    ingress?.signal?.aborted ||
    ingress?.isCurrent?.() === false
  ) {
    params.releaseRequester?.();
    ws.close(4006, "authority_revoked");
    return;
  }
  try {
    params.lifecycleSignal.throwIfAborted();
    params.assertCurrent();
  } catch {
    params.releaseRequester?.();
    ws.close(4004, "target_closed");
    return;
  }
  const key = `${params.profileName}:${params.targetId}`;
  const requester: ViewerRequester = {
    signal: ingress?.signal
      ? params.requesterSignal
        ? AbortSignal.any([params.requesterSignal, ingress.signal])
        : ingress.signal
      : params.requesterSignal,
    isCurrent: () => params.isRequesterCurrent?.() !== false && ingress?.isCurrent?.() !== false,
    release: params.releaseRequester,
    trackWork: ingress?.trackWork,
    maxWidth: params.maxWidth,
    maxHeight: params.maxHeight,
  };
  let session = sessions.get(key);
  let previousDrain: Promise<void> | undefined;
  if (session && (session.closed || session.params.profileSignal !== params.profileSignal)) {
    previousDrain = session.close(4004, "target_closed");
    session = undefined;
  }
  if (session) {
    session.addViewer(ws, requester);
    return;
  }
  session = new BrowserScreencastSession(key, params);
  sessions.set(key, session);
  session.addViewer(ws, requester);
  const next = session;
  void next.trackWork(Promise.resolve(previousDrain).then(() => next.start()));
}

export function stopBrowserScreencasts(): Promise<void> {
  clearBrowserScreencastTokens();
  const drains = [...sessions.values()].map((session) =>
    session.close(1012, "gateway shutting down"),
  );
  return Promise.allSettled(drains).then(() => {});
}
