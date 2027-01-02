import type { NativeBrowserTab } from "../../app/native-browser-bridge.ts";
import { resizeBrowserViewport, type BrowserRequestClient } from "./browser-client.ts";
import type { BrowserPanelOperations } from "./browser-panel-operation-ownership.ts";
import type { BrowserPanelStream } from "./browser-panel-stream.ts";
import type { BrowserPanelView } from "./browser-panel-surface.ts";

interface BrowserPanelViewportHost {
  readonly host: { browserPanelIsOpen(): boolean };
  readonly native: { readonly activeTab: NativeBrowserTab | undefined };
  readonly activeTargetId: string | null;
  readonly canAutoResizeViewport: boolean;
  readonly view: BrowserPanelView | null;
  readonly operations: Pick<BrowserPanelOperations, "captureClient">;
  readonly stream: Pick<BrowserPanelStream, "resize">;
  runAction(
    action: (client: BrowserRequestClient) => Promise<void>,
    refreshView?: boolean,
    options?: { passive?: boolean },
  ): Promise<boolean>;
}

const VIEWPORT_RESIZE_DELAY_MS = 300;
const RESIZE_RETRY_DELAYS_MS = [1500, 3000];
const MIN_VIEWPORT_DIMENSION = 100;
const MAX_VIEWPORT_DIMENSION = 8192;

export class BrowserPanelViewportOwner {
  observedViewportSize: { width: number; height: number } | null = null;
  private lastResize: {
    targetId: string;
    width: number;
    height: number;
    remoteWidth: number | undefined;
    remoteHeight: number | undefined;
    acknowledged: boolean;
    retries: number;
    failedAt: number;
  } | null = null;
  private resizing = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private timerDueAt = 0;

  constructor(private readonly controller: BrowserPanelViewportHost) {}

  invalidate(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.lastResize = null;
  }

  captured(): void {
    const request = this.lastResize;
    const view = this.controller.view;
    if (
      request &&
      view?.targetId === request.targetId &&
      view.metrics &&
      Math.abs(view.metrics.cssWidth - request.width) <= 1 &&
      Math.abs(view.metrics.cssHeight - request.height) <= 1
    ) {
      request.acknowledged = true;
    }
    if (
      request?.failedAt &&
      (view?.metrics?.cssWidth !== request.remoteWidth ||
        view?.metrics?.cssHeight !== request.remoteHeight) &&
      this.timerDueAt > Date.now() + VIEWPORT_RESIZE_DELAY_MS
    ) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.schedule();
  }

  resize(width: number, height: number): void {
    this.observedViewportSize = { width, height };
    clearTimeout(this.timer);
    this.timer = undefined;
    this.schedule();
  }

  private schedule(delay = VIEWPORT_RESIZE_DELAY_MS): void {
    if (
      this.timer !== undefined ||
      !this.controller.canAutoResizeViewport ||
      this.controller.native.activeTab ||
      !this.controller.host.browserPanelIsOpen() ||
      !this.observedViewportSize
    ) {
      return;
    }
    this.timerDueAt = Date.now() + delay;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const targetId = this.controller.activeTargetId;
      const observed = this.observedViewportSize;
      const view = this.controller.view;
      if (
        !this.controller.canAutoResizeViewport ||
        this.controller.native.activeTab ||
        !this.controller.host.browserPanelIsOpen() ||
        !this.controller.operations.captureClient() ||
        !targetId ||
        !observed ||
        view?.targetId !== targetId ||
        this.resizing
      ) {
        return;
      }
      const width = Math.min(
        MAX_VIEWPORT_DIMENSION,
        Math.max(MIN_VIEWPORT_DIMENSION, Math.round(observed.width)),
      );
      const height = Math.min(
        MAX_VIEWPORT_DIMENSION,
        Math.max(MIN_VIEWPORT_DIMENSION, Math.round(observed.height)),
      );
      const remoteWidth = view.metrics?.cssWidth;
      const remoteHeight = view.metrics?.cssHeight;
      if (
        remoteWidth !== undefined &&
        remoteHeight !== undefined &&
        Math.abs(remoteWidth - width) <= 1 &&
        Math.abs(remoteHeight - height) <= 1
      ) {
        this.lastResize = null;
        return;
      }
      let retries = 0;
      const previous = this.lastResize;
      if (
        previous?.targetId === targetId &&
        !previous.acknowledged &&
        previous.width === width &&
        previous.height === height &&
        previous.remoteWidth === remoteWidth &&
        previous.remoteHeight === remoteHeight
      ) {
        const backoff = RESIZE_RETRY_DELAYS_MS[previous.retries];
        if (!previous.failedAt || backoff === undefined) {
          return;
        }
        const remaining = previous.failedAt + backoff - Date.now();
        if (remaining > 0) {
          this.schedule(remaining);
          return;
        }
        retries = previous.retries + 1;
      }
      const request = {
        retries,
        failedAt: 0,
        targetId,
        width,
        height,
        remoteWidth,
        remoteHeight,
        acknowledged: false,
      };
      this.lastResize = request;
      this.resizing = true;
      void this.controller
        .runAction((client) => resizeBrowserViewport(client, request), true, { passive: true })
        .then((current) => {
          if (current) {
            this.controller.stream.resize(true);
          } else {
            request.failedAt = Date.now();
          }
        })
        .finally(() => {
          this.resizing = false;
          this.schedule();
        });
    }, delay);
  }
}
