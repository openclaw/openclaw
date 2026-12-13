import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import type {
  BoardChangedEvent,
  BoardCommandEvent,
  BoardGetParams,
  BoardOp,
  BoardSnapshot,
  BoardWidgetAppViewResult,
} from "@openclaw/gateway-protocol";
import { truncateCodePoints } from "@openclaw/normalization-core/code-points";
import { sleepWithAbort } from "@openclaw/retry";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { formatUiError } from "../format-error.ts";
import { isGatewaySessionTargetChangedError } from "../gateway-errors.ts";
import { isBoardSnapshot } from "../protocol-validators.generated/board.js";
import {
  normalizeSessionKeyForUiComparison,
  parseAgentSessionKey,
  resolveUiConversationIdentity,
} from "../sessions/session-key.ts";
import { BoardMcpAppViewCache } from "./mcp-app-view-cache.ts";
import { emptyBoardSnapshot } from "./provider-helpers.ts";
import {
  EventStream,
  ValueSignal,
  type BoardEventStream,
  type BoardSnapshotSignal,
} from "./provider-signals.ts";
import type { BoardPinMcpAppInput, BoardPinWidgetInput, BoardProvider } from "./provider-types.ts";
import type { BoardWidgetAppViewState } from "./view-types.ts";
import { canvasWidgetNameForDocument, mcpAppWidgetNameForViewId } from "./widget-names.ts";
import {
  copyBoardWidgetTicketReceipt,
  recordBoardWidgetTicketReceipt,
  remainingBoardWidgetTicketTtlMs,
} from "./widget-ticket-lifetime.ts";

type BoardGatewayClient = Pick<GatewayBrowserClient, "request" | "addEventListener">;
type CacheSnapshot = (snapshot: BoardSnapshot | null, receivedAtMs: number) => void;

export class GatewayBoardProvider implements BoardProvider {
  readonly canPinWidgets = true;
  readonly canPinMcpApps = false;
  readonly canMutate = true;
  readonly canGrant = true;
  readonly snapshot$: BoardSnapshotSignal<BoardSnapshot>;
  readonly loadError$: BoardSnapshotSignal<string | null>;
  readonly events: BoardEventStream<BoardCommandEvent>;
  private readonly snapshotSignal: ValueSignal<BoardSnapshot>;
  private readonly loadErrorSignal = new ValueSignal<string | null>(null);
  private readonly eventStream = new EventStream<BoardCommandEvent>();
  private readonly retiredClients = new WeakSet<BoardGatewayClient>();
  private clientGeneration = 0;
  private unsubscribe: (() => void) | undefined;
  private refreshLoop: Promise<void> | undefined;
  private refreshRequested = false;
  private userRefreshRequested = false;
  private readonly changedWidgets = new Set<string>();
  private stateGeneration = 0;
  private wakeRetryDelay: (() => void) | undefined;
  private readonly appViews = new BoardMcpAppViewCache();
  private disposed = false;
  private snapshotLoaded = false;
  private snapshotRevalidated = false;
  private cacheReceipt: { snapshot: BoardSnapshot | null; receivedAtMs: number } | undefined;
  private readonly cacheListeners = new Set<CacheSnapshot>();

  constructor(
    private readonly session: BoardGetParams,
    private client: BoardGatewayClient,
    private connected = true,
  ) {
    this.snapshotSignal = new ValueSignal(emptyBoardSnapshot(this.sessionKey));
    this.snapshot$ = this.snapshotSignal;
    this.loadError$ = this.loadErrorSignal;
    this.events = this.eventStream;
    this.attachGatewayEvents(client);
    if (connected) {
      void this.activate();
    }
  }

  get sessionKey(): string {
    return this.session.sessionKey;
  }

  attachClient(client: BoardGatewayClient, connected = true): void {
    if (this.disposed || (client !== this.client && this.retiredClients.has(client))) {
      return;
    }
    const connectionChanged = connected !== this.connected;
    const connectionActivated = connected && !this.connected;
    this.connected = connected;
    if (!connected) {
      this.wakeRetryDelay?.();
    }
    if (client === this.client) {
      if (connectionChanged) {
        this.clientGeneration += 1;
        this.stateGeneration += 1;
        this.appViews.clear();
        this.publishAppViewGeneration();
      }
      if (connectionActivated) {
        void this.activate();
      }
      return;
    }
    // Gateway clients never become current again after a replacement; stale leases must not roll back the shared transport.
    this.retiredClients.add(this.client);
    this.unsubscribe?.();
    this.client = client;
    this.clientGeneration += 1;
    this.stateGeneration += 1;
    this.changedWidgets.clear();
    this.appViews.clear();
    this.snapshotLoaded = false;
    this.snapshotRevalidated = false;
    this.cacheReceipt = undefined;
    this.setLoadError(null);
    this.snapshotSignal.set(emptyBoardSnapshot(this.sessionKey));
    this.attachGatewayEvents(client);
    if (connected) {
      void this.activate();
    }
  }

  activate(): Promise<void> {
    return this.requestRefresh();
  }

  get hasLoadedSnapshot(): boolean {
    return this.snapshotLoaded;
  }

  subscribeCacheSnapshot(listener: CacheSnapshot): () => void {
    if (this.disposed) {
      return () => {};
    }
    const notify: CacheSnapshot = (snapshot, receivedAtMs) => listener(snapshot, receivedAtMs);
    this.cacheListeners.add(notify);
    if (this.cacheReceipt) {
      listener(this.cacheReceipt.snapshot, this.cacheReceipt.receivedAtMs);
    }
    return () => this.cacheListeners.delete(notify);
  }

  restoreSnapshot(snapshot: unknown, receivedAtMs: number): void {
    if (
      this.disposed ||
      this.snapshotLoaded ||
      this.snapshotRevalidated ||
      !isBoardSnapshot(snapshot) ||
      !this.matchesSession(snapshot.sessionKey)
    ) {
      return;
    }
    const now = Date.now();
    const widgets = snapshot.widgets
      .filter(
        (widget) =>
          widget.contentKind !== "mcp-app" ||
          (widget.grantState !== "pending" && widget.grantState !== "rejected"),
      )
      .map((widget) => {
        const restored = Object.assign(
          {},
          widget,
          widget.viewTicketTtlMs !== undefined
            ? { viewTicketTtlMs: Math.max(0, widget.viewTicketTtlMs - (now - receivedAtMs)) }
            : {},
        );
        recordBoardWidgetTicketReceipt(restored, now);
        return restored;
      });
    this.snapshotLoaded = true;
    this.snapshotSignal.set({ ...snapshot, widgets });
  }

  get appViewGeneration(): number {
    return this.clientGeneration;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.connected = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.clientGeneration += 1;
    this.stateGeneration += 1;
    this.refreshRequested = false;
    this.userRefreshRequested = false;
    this.changedWidgets.clear();
    this.appViews.clear();
    this.cacheListeners.clear();
    this.cacheReceipt = undefined;
    this.wakeRetryDelay?.();
  }

  async applyOps(ops: BoardOp[]): Promise<void> {
    await this.mutate("board.update", {
      ...this.session,
      ops,
    });
  }

  async grant(name: string, decision: "granted" | "rejected"): Promise<void> {
    const widget = this.snapshotSignal.value.widgets.find((candidate) => candidate.name === name);
    if (!widget) {
      void this.requestRefresh();
      throw new Error(`Dashboard widget not found: ${name}`);
    }
    await this.mutate("board.widget.grant", {
      ...this.session,
      name,
      decision,
      revision: widget.revision,
      ...(widget.instanceId ? { instanceId: widget.instanceId } : {}),
    });
  }

  pinWidget(input: BoardPinWidgetInput): Promise<void> {
    return this.pinBoardWidget(input, input.name ?? canvasWidgetNameForDocument(input.docId), {
      kind: "canvas-doc",
      docId: input.docId,
    });
  }

  pinMcpApp(input: BoardPinMcpAppInput): Promise<void> {
    return this.pinBoardWidget(input, input.name ?? mcpAppWidgetNameForViewId(input.viewId), {
      kind: "mcp-app",
      viewId: input.viewId,
    });
  }

  private async pinBoardWidget(
    input: BoardPinWidgetInput | BoardPinMcpAppInput,
    name: string,
    content: { kind: "canvas-doc"; docId: string } | { kind: "mcp-app"; viewId: string },
  ): Promise<void> {
    const normalizedTitle = input.title?.trim() ?? "";
    const title = normalizedTitle ? truncateCodePoints(normalizedTitle, 80) : undefined;
    await this.mutate(
      "board.widget.put",
      {
        ...this.session,
        name,
        ...(title ? { title } : {}),
        content,
        ...(input.tabId || input.size || input.after
          ? {
              placement: {
                ...(input.tabId ? { tabId: input.tabId } : {}),
                ...(input.size ? { size: input.size } : {}),
                ...(input.after ? { after: input.after } : {}),
              },
            }
          : {}),
      },
      name,
    );
  }

  widgetFrameUrl(name: string, revision: number): string {
    return (
      this.snapshotSignal.value.widgets.find(
        (widget) => widget.name === name && widget.revision === revision,
      )?.frameUrl ?? ""
    );
  }

  retrySnapshot(): Promise<void> {
    return this.requestRefresh(undefined, true);
  }

  refreshWidgetFrame(name: string): Promise<void> {
    return this.requestRefresh(name, true);
  }

  async widgetAppView(name: string, revision: number): Promise<BoardWidgetAppViewState> {
    return await this.resolveWidgetAppView(name, revision, false);
  }

  async refreshWidgetAppView(name: string, revision: number): Promise<BoardWidgetAppViewState> {
    return await this.resolveWidgetAppView(name, revision, true);
  }

  private async resolveWidgetAppView(
    name: string,
    revision: number,
    force: boolean,
  ): Promise<BoardWidgetAppViewState> {
    if (this.disposed || !this.connected) {
      return { status: "stale" };
    }
    const widget = this.snapshotSignal.value.widgets.find(
      (candidate) =>
        candidate.name === name &&
        candidate.revision === revision &&
        candidate.contentKind === "mcp-app",
    );
    if (!widget) {
      return { status: "stale" };
    }
    const client = this.client;
    const clientGeneration = this.clientGeneration;
    const result = await this.appViews.resolve(
      widget,
      async () =>
        await client.request<BoardWidgetAppViewResult>("board.widget.appView", {
          ...this.session,
          name,
          revision,
          ...(widget.instanceId ? { instanceId: widget.instanceId } : {}),
        }),
      force,
    );
    if (
      this.disposed ||
      !this.connected ||
      client !== this.client ||
      clientGeneration !== this.clientGeneration
    ) {
      return { status: "stale" };
    }
    return result;
  }

  private attachGatewayEvents(client: BoardGatewayClient): void {
    // Gateway event subscriptions return teardown; this is not a native DOM listener.
    this.unsubscribe = client.addEventListener((event) => {
      if (this.disposed || client !== this.client) {
        return;
      }
      if (event.event === "board.changed") {
        const payload = event.payload as Partial<BoardChangedEvent> | undefined;
        if (payload && this.matchesSession(payload.sessionKey)) {
          this.stateGeneration += 1;
          void this.requestRefresh(payload.widget);
        }
        return;
      }
      if (event.event === "board.command") {
        // The dashboard tool emits its admitted conversation pair, while board
        // store events use the snapshot's observer-scoped key.
        const payload = event.payload as
          | (Partial<BoardCommandEvent> & { agentId?: string })
          | undefined;
        if (payload?.command && this.matchesSession(payload.sessionKey, payload.agentId)) {
          this.eventStream.emit({
            sessionKey: this.snapshotSignal.value.sessionKey,
            command: payload.command,
          });
        }
      }
    });
  }

  private matchesSession(sessionKey: string | undefined, agentId?: string): boolean {
    if (typeof sessionKey !== "string") {
      return false;
    }
    const requested = resolveUiConversationIdentity({}, this.sessionKey, this.session.agentId);
    if (agentId) {
      const received = resolveUiConversationIdentity({}, sessionKey, agentId);
      return requested.sessionKey === received.sessionKey && requested.agentId === received.agentId;
    }
    // Board replies acknowledge an owner-scoped event key. Retain that key for
    // events; RPCs keep the prepared owner/key pair, never the observer alias.
    if (!this.snapshotLoaded) {
      const scoped = parseAgentSessionKey(sessionKey);
      return Boolean(
        scoped &&
        scoped.agentId === requested.agentId &&
        (normalizeSessionKeyForUiComparison(sessionKey) === requested.sessionKey ||
          normalizeSessionKeyForUiComparison(scoped.rest) === requested.sessionKey),
      );
    }
    return (
      normalizeSessionKeyForUiComparison(sessionKey) ===
      normalizeSessionKeyForUiComparison(this.snapshotSignal.value.sessionKey)
    );
  }

  private requestRefresh(changedWidget?: string, userRequested = false): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    this.refreshRequested = true;
    this.userRefreshRequested ||= userRequested;
    if (changedWidget) {
      this.changedWidgets.add(changedWidget);
    }
    this.wakeRetryDelay?.();
    this.refreshLoop ??= this.runRefreshLoop().finally(() => {
      this.refreshLoop = undefined;
      if (this.refreshRequested && (this.connected || this.userRefreshRequested)) {
        void this.requestRefresh();
      }
    });
    return this.refreshLoop;
  }

  private async runRefreshLoop(): Promise<void> {
    const retry = { delayMs: 1_000 };
    while (this.refreshRequested) {
      if (this.disposed) {
        this.refreshRequested = false;
        return;
      }
      // Preserve pending board changes without polling a disconnected client;
      // the next attached live connection owns the replacement refresh.
      if (!this.connected && !this.userRefreshRequested) {
        return;
      }
      // A manual refresh permits one offline request, never a follow-up after
      // that request completes and discovers a disconnected Gateway.
      this.userRefreshRequested = false;
      const changedWidgets = new Set(this.changedWidgets);
      this.changedWidgets.clear();
      const client = this.client;
      const stateGeneration = this.stateGeneration;
      try {
        const snapshot = await client.request<BoardSnapshot>("board.get", this.session);
        if (this.disposed) {
          return;
        }
        if (client !== this.client) {
          this.refreshRequested = true;
          continue;
        }
        // A completed request satisfies any manual refresh that joined it;
        // only a newer board change should require a follow-up request.
        this.userRefreshRequested = false;
        if (stateGeneration !== this.stateGeneration) {
          this.refreshRequested = true;
          for (const name of changedWidgets) {
            this.changedWidgets.add(name);
          }
          continue;
        }
        for (const name of this.changedWidgets) {
          changedWidgets.add(name);
        }
        this.changedWidgets.clear();
        // Requests made while board.get was in flight are satisfied by this
        // fresh snapshot. A state-generation change above still forces a reread.
        this.refreshRequested = false;
        this.setSnapshot(snapshot, changedWidgets);
        retry.delayMs = 1_000;
      } catch (error) {
        if (this.disposed) {
          return;
        }
        this.refreshRequested = true;
        if (client !== this.client) {
          continue;
        }
        this.setLoadError(formatUiError(error));
        for (const name of changedWidgets) {
          this.changedWidgets.add(name);
        }
        if (
          error instanceof GatewayProtocolRequestError &&
          !isGatewaySessionTargetChangedError(error, "board.get") &&
          (error.gatewayCode === "FORBIDDEN" ||
            (!error.retryable &&
              (error.gatewayCode === "UNAVAILABLE" || error.gatewayCode === "INVALID_REQUEST")))
        ) {
          if (!this.snapshotRevalidated || error.gatewayCode !== "UNAVAILABLE") {
            this.snapshotLoaded = false;
            this.snapshotSignal.set(emptyBoardSnapshot(this.sessionKey));
          }
          this.snapshotRevalidated = true;
          this.cacheSnapshot(null, Date.now());
          // A definitive rejection consumes this refresh. Only a newer event,
          // connection generation, or explicit refresh can request another one.
          this.refreshRequested =
            this.stateGeneration !== stateGeneration || this.userRefreshRequested;
          continue;
        }
        if (!this.connected) {
          if (this.userRefreshRequested) {
            continue;
          }
          return;
        }
        const delayMs = retry.delayMs;
        // Carry backoff across failed loop iterations; successful refreshes reset it above.
        retry.delayMs = Math.min(delayMs * 2, 30_000);
        await this.waitForRetry(delayMs);
        continue;
      }
    }
  }

  private async waitForRetry(delayMs: number): Promise<void> {
    const controller = new AbortController();
    const wake = () => controller.abort();
    this.wakeRetryDelay = wake;
    await sleepWithAbort(delayMs, controller.signal).catch(() => undefined);
    if (this.wakeRetryDelay === wake) {
      this.wakeRetryDelay = undefined;
    }
  }

  private async mutate(
    method: "board.update" | "board.widget.grant" | "board.widget.put",
    params: Record<string, unknown>,
    changedWidget?: string,
  ): Promise<void> {
    if (this.disposed) {
      throw new Error("Session dashboard provider is no longer active");
    }
    const client = this.client;
    const clientGeneration = this.clientGeneration;
    const stateGeneration = ++this.stateGeneration;
    const isCurrent = () =>
      !this.disposed &&
      client === this.client &&
      clientGeneration === this.clientGeneration &&
      stateGeneration === this.stateGeneration;
    try {
      const snapshot = await client.request<BoardSnapshot>(method, params);
      if (isCurrent()) {
        this.stateGeneration += 1;
        this.setSnapshot(snapshot, changedWidget ? new Set([changedWidget]) : new Set(), true);
      }
    } catch (error) {
      if (isCurrent()) {
        void this.requestRefresh();
      }
      throw error;
    }
  }

  private setSnapshot(
    snapshot: BoardSnapshot,
    changedWidgets = new Set<string>(),
    preserveMissingViewContracts = false,
  ): void {
    const receivedAtMs = Date.now();
    const previousWidgets = new Map(
      this.snapshotSignal.value.widgets.map((widget) => [widget.name, widget]),
    );
    const widgets = snapshot.widgets.map((widget) => {
      const previous = previousWidgets.get(widget.name);
      if (
        previous &&
        !changedWidgets.has(widget.name) &&
        previous.revision === widget.revision &&
        previous.instanceId === widget.instanceId
      ) {
        if (
          widget.contentKind === "plugin" &&
          widget.pluginKind === "session:report" &&
          widget.instanceId !== undefined &&
          previous.contentKind === "plugin" &&
          previous.pluginKind === widget.pluginKind &&
          !widget.frameUrl &&
          !widget.viewTicket &&
          !previous.frameUrl &&
          !previous.viewTicket
        ) {
          // Report puts advance revision; layout operations do not. Retain the
          // saved data while applying every change to the surrounding envelope.
          const fields = Object.keys(widget);
          if (
            fields.length === Object.keys(previous).length &&
            fields.every(
              (key) =>
                key === "props" || Object.is(Reflect.get(widget, key), Reflect.get(previous, key)),
            )
          ) {
            return previous;
          }
          return { ...widget, props: previous.props };
        }
        if (preserveMissingViewContracts && widget.viewGeneration === undefined) {
          // Mutation snapshots omit the view contract minted by board.get.
          const preserved = {
            ...widget,
            ...(previous.frameUrl !== undefined ? { frameUrl: previous.frameUrl } : {}),
            ...(previous.viewTicket !== undefined ? { viewTicket: previous.viewTicket } : {}),
            ...(previous.viewTicketTtlMs !== undefined
              ? { viewTicketTtlMs: previous.viewTicketTtlMs }
              : {}),
            ...(previous.viewGeneration !== undefined
              ? { viewGeneration: previous.viewGeneration }
              : {}),
            ...(previous.sandboxUrl !== undefined ? { sandboxUrl: previous.sandboxUrl } : {}),
            ...(previous.sandboxPort !== undefined ? { sandboxPort: previous.sandboxPort } : {}),
            ...(previous.sandboxOrigin !== undefined
              ? { sandboxOrigin: previous.sandboxOrigin }
              : {}),
            ...(previous.sandboxShellHtml !== undefined
              ? { sandboxShellHtml: previous.sandboxShellHtml }
              : {}),
          };
          copyBoardWidgetTicketReceipt(preserved, previous, receivedAtMs);
          return preserved;
        }
        if (
          previous.viewGeneration === widget.viewGeneration &&
          !widget.sandboxUrl &&
          previous.frameUrl
        ) {
          const preserved = { ...widget, frameUrl: previous.frameUrl };
          recordBoardWidgetTicketReceipt(preserved, receivedAtMs);
          return preserved;
        }
      }
      recordBoardWidgetTicketReceipt(widget, receivedAtMs);
      return widget;
    });
    this.appViews.prune(widgets);
    this.snapshotLoaded = true;
    this.snapshotRevalidated = true;
    const next = { ...snapshot, widgets };
    this.snapshotSignal.set(next);
    this.cacheSnapshot(next, receivedAtMs);
    this.setLoadError(null);
  }

  private cacheSnapshot(snapshot: BoardSnapshot | null, receivedAtMs: number): void {
    let expired = false;
    // Mutation snapshots retain older ticket receipts; cache TTLs start at this publication.
    const cached = snapshot && {
      ...snapshot,
      widgets: snapshot.widgets.map((widget) => {
        const ttl = remainingBoardWidgetTicketTtlMs(widget);
        expired ||= ttl === 0;
        return ttl === undefined || ttl === 0 ? widget : { ...widget, viewTicketTtlMs: ttl };
      }),
    };
    const persisted = expired ? null : cached;
    this.cacheReceipt = { snapshot: persisted, receivedAtMs };
    for (const listener of this.cacheListeners) {
      listener(persisted, receivedAtMs);
    }
  }

  private setLoadError(error: string | null): void {
    if (this.loadErrorSignal.value !== error) {
      this.loadErrorSignal.set(error);
    }
  }

  private publishAppViewGeneration(): void {
    const snapshot = this.snapshotSignal.value;
    if (snapshot.widgets.some((widget) => widget.contentKind === "mcp-app")) {
      // Retained cells need a new widget identity to observe the connection
      // generation and cancel pending loads or renewals from the retired socket.
      this.snapshotSignal.set({
        ...snapshot,
        widgets: snapshot.widgets.map((widget) =>
          widget.contentKind === "mcp-app" ? Object.assign({}, widget) : widget,
        ),
      });
    }
  }
}
