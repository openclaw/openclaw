import { WIDGET_HTML_MAX_UTF8_BYTES } from "../../../../packages/gateway-protocol/src/canvas-limits.js";
import { formatUiError } from "../format-error.ts";
import { listen } from "../reactive/listener.ts";
import { readResponseTextWithLimit } from "../response-body.ts";
import { WidgetSandboxHost } from "../widget-sandbox-host.ts";
import type { BoardWidget } from "./types.ts";
import type { BoardWidgetFrameUrl } from "./view-types.ts";
import {
  BoardWidgetBridgeOwner,
  type BoardWidgetBridgeGatewayClient,
  isBoardWidgetBridgeRequest,
} from "./widget-bridge.ts";

type BoardWidgetSandboxHostOptions = {
  frame: HTMLIFrameElement;
  widget: BoardWidget;
  bridgeEnabled?: boolean;
  connected?: boolean;
  documentActive: boolean;
  sandboxOrigin: string;
  sandboxUrl: string;
  sourceOrigin: string;
  controlUiBaseUrl?: string;
  client?: BoardWidgetBridgeGatewayClient;
  resolveFrameUrl: BoardWidgetFrameUrl;
  confirmPrompt: (text: string) => boolean | Promise<boolean>;
  onFrameUrl: (url: string) => void;
  onLoadFailed: (widget: BoardWidget) => void;
  onUnauthorized: (widget: BoardWidget) => void;
  onReadyTimeout: () => void;
  onPending?: () => void;
  onLoaded: () => void;
  onRendered?: () => void;
  onError: (error: unknown) => void;
  onLinkResult?: (ok: boolean) => void;
};

const ACTIVATION_QUERY_TIMEOUT_MS = 250;

class WidgetDocumentError extends Error {
  constructor(
    readonly kind: "unauthorized" | "invalid-url" | "unavailable" | "rejected",
    message: string,
  ) {
    super(message);
  }
}

function retryableDocumentError(error: unknown): boolean {
  return (
    (error instanceof WidgetDocumentError && error.kind === "unavailable") ||
    (error instanceof DOMException && error.name === "TimeoutError") ||
    error instanceof TypeError
  );
}

/** Owns one trusted outer sandbox frame and its ticket-bound inner widget bridge. */
export class BoardWidgetSandboxHost {
  private active = true;
  private bridgeOwner: BoardWidgetBridgeOwner | null = null;
  private bridgeClient: BoardWidgetBridgeGatewayClient | undefined;
  private bridgePort: MessagePort | null = null;
  private adoptedTicket = "";
  private retiredTicket = "";
  private offeredTicket = "";
  private readonly documentHost: WidgetSandboxHost;
  private requestGeneration = 0;
  private readonly pendingRequests = new Set<string>();
  private readonly activationQueries = new Map<string, (active: boolean) => void>();

  constructor(private options: BoardWidgetSandboxHostOptions) {
    this.documentHost = new WidgetSandboxHost(this.documentOptions());
    this.documentHost.setActive(options.documentActive);
  }

  get frame(): HTMLIFrameElement {
    return this.options.frame;
  }

  setActive(active: boolean): void {
    if (active === this.active) {
      return;
    }
    this.active = active;
    this.documentHost.setActive(active && this.options.documentActive);
    if (!active) {
      this.cancelPendingRequests("Widget inactive");
      this.requestGeneration += 1;
      this.cancelActivationQueries();
      return;
    }
    this.postHostInit();
  }

  update(options: BoardWidgetSandboxHostOptions): void {
    const previousClient = this.options.client;
    const connectionLost = this.options.connected !== false && options.connected === false;
    const previousDocumentKey = this.documentKey();
    const previousSandboxUrl = this.options.sandboxUrl;
    this.options = options;
    const documentChanged = previousDocumentKey !== this.documentKey();
    const sandboxChanged = previousSandboxUrl !== options.sandboxUrl;
    if (documentChanged || sandboxChanged) {
      // A document revision is also an authorization revision. Invalidate both
      // its pending responses and per-document bridge state before loading it.
      this.reset();
      this.bridgeOwner = null;
      this.bridgeClient = undefined;
    }
    if (previousClient !== options.client || connectionLost) {
      // A reconnect can swap authenticated Gateway identity without changing
      // the widget document. Settle the wrapper promises without allowing a
      // result from the prior authenticated client to cross the new boundary.
      this.retiredTicket = this.adoptedTicket || options.widget.viewTicket || "";
      this.cancelPendingRequests("Gateway connection changed");
      this.requestGeneration += 1;
      this.cancelActivationQueries();
      this.bridgeOwner = null;
      this.bridgeClient = undefined;
      // A pending HTTP response also belongs to its initiating connection.
      // Retain an already rendered document, but refetch unfinished work.
      if (!this.documentHost.loaded) {
        this.documentHost.reset();
      }
    }
    const active = this.active && options.documentActive;
    if (!active) {
      this.documentHost.setActive(false);
    }
    // Install renewed source credentials before resuming an interrupted read.
    this.documentHost.update(this.documentOptions());
    if (active) {
      this.documentHost.setActive(true);
    }
    if (options.widget.viewTicket && !documentChanged) {
      if (this.adoptedTicket) {
        this.bridgeOwner?.updateIdentity(options.frame, this.adoptedTicket);
      }
      this.postHostInit();
    }
  }

  reset(): void {
    this.documentHost.reset();
    this.requestGeneration += 1;
    this.pendingRequests.clear();
    this.cancelActivationQueries();
    this.bridgePort?.close();
    this.bridgePort = null;
    this.adoptedTicket = "";
    this.retiredTicket = "";
    this.offeredTicket = "";
  }

  dispose(): void {
    this.active = false;
    this.reset();
    this.documentHost.dispose();
    this.bridgeOwner = null;
    this.bridgeClient = undefined;
  }

  handleFrameError(): void {
    this.documentHost.handleFrameError();
  }

  handleMessage(event: MessageEvent): void {
    if (
      event.source !== this.options.frame.contentWindow ||
      event.origin !== this.options.sandboxOrigin
    ) {
      return;
    }
    if (event.data?.method === "ui/notifications/sandbox-activation") {
      const params = event.data.params;
      this.activationQueries.get(params?.id)?.(params?.active === true);
      return;
    }
    this.documentHost.handleMessage(event);
    if (event.data?.method === "ui/notifications/sandbox-proxy-ready") {
      return;
    }
    if (!this.documentHost.ready) {
      return;
    }
    if (event.data?.type === "openclaw:widget-prompt-offer") {
      event.ports[0]?.close();
      return;
    }
    if (event.data?.type === "openclaw:widget-bridge-port-offer") {
      const port = event.ports[0];
      if (this.options.bridgeEnabled === false || !port || this.bridgePort) {
        port?.close();
        return;
      }
      this.bridgePort = port;
      // Reset closes this private port and retires its message delivery.
      listen(port, "message", (bridgeEvent) => {
        this.handleBridgeMessage(bridgeEvent.data);
      });
      port.start();
      this.postHostInit();
      return;
    }
    if (event.data?.type === "openclaw:widget-bridge-ready") {
      this.postHostInit();
    }
    // Requests on the forgeable window channel never carry authority. The
    // trusted outer proxy adopts only the wrapper's first private MessagePort.
  }

  private handleBridgeMessage(data: unknown): void {
    if (this.options.bridgeEnabled === false) {
      return;
    }
    if (
      data &&
      typeof data === "object" &&
      Reflect.get(data, "type") === "openclaw:widget-host-init-ack" &&
      typeof Reflect.get(data, "ticket") === "string"
    ) {
      const ticket = Reflect.get(data, "ticket") as string;
      if (ticket !== this.offeredTicket) {
        return;
      }
      // The wrapper posts this acknowledgment before any request that uses the
      // new ticket. MessagePort ordering therefore closes the renewal gap while
      // allowing earlier requests to finish on the still-valid prior ticket.
      this.offeredTicket = "";
      this.adoptedTicket = ticket;
      this.bridgeOwner?.updateIdentity(this.options.frame, ticket);
      this.postHostInit();
      return;
    }
    if (!this.active) {
      if (isBoardWidgetBridgeRequest(data)) {
        this.postResponse(data.id, false, undefined, "Widget inactive");
      }
      return;
    }
    this.handleBridgeRequest(data);
  }

  private handleBridgeRequest(data: unknown): void {
    if (!this.documentHost.ready || !isBoardWidgetBridgeRequest(data)) {
      return;
    }
    const client = this.options.client;
    const ticket = this.adoptedTicket;
    if (!client || !ticket || ticket === this.retiredTicket || this.options.connected === false) {
      this.postResponse(data.id, false, undefined, "Gateway unavailable");
      return;
    }
    if (!this.bridgeOwner || this.bridgeClient !== client) {
      this.bridgeClient = client;
      this.bridgeOwner = new BoardWidgetBridgeOwner({
        frame: this.options.frame,
        ticket,
        client,
        // The source path scopes equal-name widgets to their board session;
        // view generation keeps delete/recreate isolated without splitting
        // routine ticket renewals into fresh prompt budgets.
        rateKey: this.documentKey(),
        confirmPrompt: this.options.confirmPrompt,
        widgetActivated: () => this.queryFrameActivation(),
      });
    } else {
      this.bridgeOwner.updateIdentity(this.options.frame, ticket);
    }
    const generation = this.requestGeneration;
    const frame = this.options.frame;
    this.pendingRequests.add(data.id);
    void this.bridgeOwner
      .handle(data, {
        // Only the injected wrapper owns this port, and it posts prompt
        // requests only while its inner-frame user activation is live.
        promptUserActivated: data.method === "prompt.send",
        isCurrent: () => generation === this.requestGeneration && frame === this.options.frame,
      })
      .then((result) => {
        this.completeRequest(data, generation, true, result);
      })
      .catch((error: unknown) => {
        this.completeRequest(data, generation, false, undefined, formatUiError(error));
      });
  }

  private completeRequest(
    request: { id: string; method: string },
    generation: number,
    ok: boolean,
    result?: unknown,
    error?: string,
  ): void {
    const { id } = request;
    if (generation !== this.requestGeneration || !this.pendingRequests.has(id)) {
      return;
    }
    this.pendingRequests.delete(id);
    // Stored wrappers may swallow failures; the trusted host owns feedback.
    if (request.method === "host.open") {
      this.options.onLinkResult?.(ok);
    }
    this.postResponse(id, ok, result, error);
  }

  private cancelPendingRequests(error: string): void {
    for (const id of this.pendingRequests) {
      this.postResponse(id, false, undefined, error);
    }
    this.pendingRequests.clear();
  }

  private documentKey(): string {
    const sourceUrl = this.options.resolveFrameUrl(
      this.options.widget.name,
      this.options.widget.revision,
    );
    const sourceIdentity = sourceUrl.split(/[?#]/u, 1)[0];
    // Ticket renewal keeps the same generation, while delete/recreate gets a
    // new one even if the name, source path, bytes, and revision are reused.
    const generation = this.options.widget.viewGeneration ?? this.options.widget.viewTicket ?? "";
    // Switching between an interactive board and a passive preview must replace
    // the wrapper document so no previously adopted bridge port crosses modes.
    const bridgeMode = this.options.bridgeEnabled === false ? "passive" : "interactive";
    return `${sourceIdentity}\0${this.options.widget.revision}\0${generation}\0${bridgeMode}`;
  }

  // Retired requests answer their pending queries as inactive, after the
  // generation bump, and drop the ids so a late proxy answer finds nothing.
  private cancelActivationQueries(): void {
    for (const settle of this.activationQueries.values()) {
      settle(false);
    }
  }

  // Asks the trusted outer proxy whether it holds live user activation. Only
  // that frame's own window, at the sandbox origin, can answer this query id.
  private queryFrameActivation(): Promise<boolean> {
    const target = this.options.frame.contentWindow;
    if (!target) {
      return Promise.resolve(false);
    }
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4)), (part) =>
      part.toString(36),
    ).join("-");
    return new Promise((resolve) => {
      const timer = setTimeout(() => settle(false), ACTIVATION_QUERY_TIMEOUT_MS);
      const settle = (active: boolean) => {
        clearTimeout(timer);
        this.activationQueries.delete(id);
        resolve(active);
      };
      this.activationQueries.set(id, settle);
      target.postMessage(
        { jsonrpc: "2.0", method: "ui/notifications/sandbox-activation-query", params: { id } },
        this.options.sandboxOrigin,
      );
    });
  }

  private postHostInit(): void {
    const ticket = this.options.widget.viewTicket;
    if (
      this.options.bridgeEnabled === false ||
      this.options.connected === false ||
      !this.documentHost.ready ||
      !this.active ||
      !this.bridgePort ||
      !ticket ||
      !this.documentHost.loaded ||
      ticket === this.adoptedTicket ||
      this.offeredTicket !== ""
    ) {
      return;
    }
    this.offeredTicket = ticket;
    const controlUiBaseUrl = this.options.controlUiBaseUrl?.trim();
    this.bridgePort.postMessage(
      {
        type: "openclaw:widget-host-init",
        ticket,
        ...(controlUiBaseUrl ? { controlUiBaseUrl } : {}),
      },
      [],
    );
  }

  private documentOptions(): ConstructorParameters<typeof WidgetSandboxHost>[0] {
    const options = this.options;
    return {
      frame: options.frame,
      sandboxOrigin: options.sandboxOrigin,
      sandboxUrl: options.sandboxUrl,
      sandboxShellHtml: options.widget.sandboxShellHtml,
      documentKey: this.documentKey(),
      documentUrl: options.resolveFrameUrl(options.widget.name, options.widget.revision),
      loadDocument: (signal) => this.fetchDocument(options, signal),
      retryDocument: retryableDocumentError,
      onLoaded: () => {
        this.options.onLoaded();
        this.postHostInit();
      },
      onPending: () => this.options.onPending?.(),
      onRendered: options.onRendered ? () => this.options.onRendered?.() : undefined,
      onError: (error) => {
        if (error instanceof WidgetDocumentError && error.kind === "unauthorized") {
          this.options.onUnauthorized(this.options.widget);
        } else if (retryableDocumentError(error)) {
          this.options.onLoadFailed(this.options.widget);
        } else {
          this.options.onError(error);
        }
      },
      onReadyTimeout: () => {
        this.reset();
        this.options.onReadyTimeout();
      },
    };
  }

  private async fetchDocument(
    options: BoardWidgetSandboxHostOptions,
    signal: AbortSignal,
  ): Promise<string> {
    const { widget, resolveFrameUrl, sourceOrigin } = options;
    let sourceUrl: URL;
    try {
      sourceUrl = new URL(resolveFrameUrl(widget.name, widget.revision), sourceOrigin);
    } catch (error) {
      throw new WidgetDocumentError("invalid-url", formatUiError(error));
    }
    if (sourceUrl.origin !== sourceOrigin) {
      throw new WidgetDocumentError(
        "invalid-url",
        "widget content URL is outside the active Gateway",
      );
    }
    options.onFrameUrl(sourceUrl.href);
    const response = await fetch(sourceUrl.href, { cache: "no-store", signal });
    if (!response.ok) {
      // Body disposal is best effort; the HTTP status below owns the visible failure.
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 401) {
        throw new WidgetDocumentError("unauthorized", "widget content request failed (401)");
      }
      throw new WidgetDocumentError(
        response.status === 408 || response.status >= 500 ? "unavailable" : "rejected",
        `widget content request failed (${response.status})`,
      );
    }
    return await readResponseTextWithLimit(response, {
      maxBytes: WIDGET_HTML_MAX_UTF8_BYTES,
      tooLargeMessage: "widget HTML exceeds 10 MiB; regenerate a smaller widget",
    });
  }

  private postResponse(id: string, ok: boolean, result?: unknown, error?: string): void {
    this.bridgePort?.postMessage({
      type: "openclaw:widget-bridge-response",
      id,
      ok,
      ...(ok ? { result } : { error: error ?? "widget host request failed" }),
    });
  }
}
