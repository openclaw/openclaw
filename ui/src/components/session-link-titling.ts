import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import type {
  SessionsResolveParams,
  SessionsResolveResult,
} from "../../../packages/gateway-protocol/src/index.js";
import type { ControlUiSessionPreview } from "../../../src/gateway/control-ui-contract.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { pathForSession } from "../app-session-path-builder.ts";
import type { SessionPathTarget } from "../app-session-route-paths.ts";
import type { ApplicationContext } from "../app/context.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import {
  areUiSessionKeysEquivalent,
  buildAgentMainSessionKey,
  parseAgentSessionKey,
  normalizeSessionKeyForUiComparison,
  resolveUiConfiguredMainKey,
} from "../lib/sessions/session-key.ts";
import { findLocalSessionReference } from "../pages/chat/route-loader-short-cache.ts";
import {
  ownsSessionTitleLabel,
  stampSessionTitleLabel,
  type SessionLinkTitleConfirmation,
} from "./markdown-link-display.ts";
import {
  markdownSessionPublicOrigin,
  parseLocalMarkdownSessionUrl,
} from "./markdown-session-links.ts";
import type { SessionTitleDisplay } from "./session-progress-hovercard-target.ts";

const SUCCESS_CACHE_MS = 5 * 60_000;
const FAILURE_CACHE_MS = 30_000;
const CACHE_LIMIT = 100;
const MAX_CONCURRENT_LOOKUPS = 4;

type SessionTitleTarget = {
  sessionKey: string;
  agentId: string;
  namespace: "chat" | "dashboard";
};

type SessionTitle = SessionTitleTarget & { title?: string };

type RegisteredTitle = {
  element: HTMLElement;
  label: HTMLElement;
  display?: SessionTitleDisplay;
  lookup?: { scope: object; promise: Promise<void> };
};

/** A session URL the loaded roster cannot identify; the Gateway resolves it on demand. */
type SessionReference = {
  agentId: string;
  namespace: "chat" | "dashboard";
  cacheKey: string;
  params: SessionsResolveParams;
};

type CacheEntry<T = SessionTitle> = {
  expiresAt: number;
  pending?: boolean;
  promise: Promise<T>;
  value?: T;
  fromCachedRoster?: true;
};

export class SessionLinkTitler {
  private currentClient: GatewayBrowserClient | null = null;
  private currentContext: ApplicationContext | null = null;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly references = new Map<string, CacheEntry<SessionTitleTarget | null>>();
  private scope = {};
  private readonly lookupSlots = new WeakMap<GatewayBrowserClient, { active: number }>();
  private readonly waiting = new Map<RegisteredTitle, (admitted: boolean) => void>();
  private presentationScope: number | undefined;
  private readonly registered = new Map<HTMLElement, RegisteredTitle>();
  private refreshQueued = false;
  private readonly titledAnchors = new WeakMap<
    HTMLElement,
    { scope: object; key: string; title: string }
  >();

  get client() {
    return this.currentClient;
  }

  set client(client: GatewayBrowserClient | null) {
    if (client !== this.currentClient) {
      this.currentClient = client;
      this.retireTitles();
    }
  }

  get context() {
    return this.currentContext;
  }

  set context(context: ApplicationContext | null) {
    if (context !== this.currentContext) {
      this.currentContext = context;
      this.retireTitles();
    }
  }

  private retireTitles(): void {
    this.cache.clear();
    this.references.clear();
    for (const resume of this.waiting.values()) {
      resume(false);
    }
    this.waiting.clear();
    this.scope = {};
  }

  private currentScope(): object {
    const scope = this.context ? gatewayPresentationScope(this.context.gateway).key : undefined;
    if (scope !== this.presentationScope) {
      this.presentationScope = scope;
      this.retireTitles();
    }
    return this.scope;
  }

  private canRead(method: string, client = this.client, scope?: object): boolean {
    return (
      client === this.client &&
      (scope === undefined || this.currentScope() === scope) &&
      canCallGatewayMethod(
        this.context && { ...this.context.gateway.snapshot, client },
        method,
        "operator.read",
        // Route resolution is an internal, deliberately unadvertised method.
        { requireAdvertisement: method !== "sessions.resolve" },
      )
    );
  }

  register(element: HTMLElement, label: HTMLElement, display?: SessionTitleDisplay): () => void {
    const previous = this.registered.get(element);
    if (previous) {
      this.cancelQueuedLookup(previous);
    }
    const entry: RegisteredTitle = { element, label, display };
    if (display?.title) {
      const href = element.dataset.sessionHref ?? element.getAttribute("href") ?? "";
      this.titledAnchors.set(element, {
        scope: this.currentScope(),
        key:
          element.dataset.sessionKey ?? URL.parse(href, globalThis.location.href)?.pathname ?? "",
        title: display.title,
      });
    }
    this.registered.set(element, entry);
    if (!this.refreshQueued) {
      this.refreshQueued = true;
      queueMicrotask(() => {
        this.refreshQueued = false;
        this.refresh();
      });
    }
    return () => {
      if (this.registered.get(entry.element) === entry) {
        this.registered.delete(entry.element);
        this.cancelQueuedLookup(entry);
      }
    };
  }

  refresh(): void {
    // Share repeated references only within this synchronous roster projection.
    const targets = new Map<string, SessionTitleTarget | SessionReference | null>();
    // A code link can acquire an anchor, changing its registration key below.
    const registrations = [...this.registered.values()];
    for (const entry of registrations) {
      void this.decorateEntry(entry.element, targets);
    }
  }

  disconnect(): void {
    // Native bridge remounts retain producer-owned DOM and registrations.
    this.client = null;
    this.context = null;
  }

  decorate(element: HTMLElement): Promise<void> {
    return Promise.resolve(this.decorateEntry(element));
  }

  readTitle(
    sessionKey: string,
    href: string,
    confirm?: SessionLinkTitleConfirmation,
  ): string | null | undefined {
    this.currentScope();
    const parsed = !href && parseAgentSessionKey(sessionKey);
    const path = !parsed && this.sessionPath(href);
    const target = parsed
      ? { sessionKey, agentId: parsed.agentId, namespace: "chat" as const }
      : path && this.targetForPath(path);
    const cached = target && "sessionKey" in target ? this.cachedOrSeededEntry(target) : undefined;
    const record = cached?.value;
    const reference = path ? this.sessionReference(path.target) : undefined;
    if (record) {
      if (!cached?.fromCachedRoster && this.context?.gateway.snapshot.phase === "connected") {
        confirm?.(record.title || null, record.sessionKey, reference?.cacheKey);
      }
      return record.title || null;
    }
    if (reference && !target && this.isMissingReference(reference)) {
      confirm?.(null, undefined, reference.cacheKey);
      return null;
    }
    return undefined;
  }

  private decorateEntry(
    element: HTMLElement,
    targets?: Map<string, SessionTitleTarget | SessionReference | null>,
    admitted = false,
  ): Promise<void> | void {
    const entry = this.registered.get(element);
    if (!entry) {
      return;
    }
    if (
      entry.display?.title &&
      (this.context?.gateway.snapshot.phase !== "connected" ||
        this.context.sessions.state.resultCached)
    ) {
      return;
    }
    const scope = this.currentScope();
    const target = this.targetForAnchor(element, targets);
    const anchor = stampSessionTitleLabel(element, entry.label);
    if (element !== anchor) {
      this.registered.delete(element);
      entry.element = anchor;
      this.registered.set(anchor, entry);
    }
    const previous = this.titledAnchors.get(anchor);
    if (previous && previous.scope !== scope) {
      if (entry.label.textContent === previous.title) {
        anchor.classList.remove("markdown-session-link--titled");
        entry.label.textContent = previous.key;
      }
      this.titledAnchors.delete(anchor);
    }
    if (target && !("sessionKey" in target)) {
      if (!this.canRead("sessions.resolve")) {
        return;
      }
      if (!admitted) {
        return this.scheduleLookup(entry, scope);
      }
      return this.resolveReference(target, scope).then(
        (resolved) => {
          if (this.currentScope() !== scope) {
            return;
          }
          if (!resolved) {
            this.clearMissingReference(entry, target);
          } else if (this.registered.get(anchor) === entry) {
            return this.decorateTarget(entry, resolved, scope, true, target.cacheKey);
          } else {
            const cached = this.cachedOrSeededEntry(resolved);
            this.confirmTitle(entry, cached?.value, !cached?.fromCachedRoster, target.cacheKey);
          }
        },
        () => undefined, // Unresolved URLs remain navigable.
      );
    }
    const path = this.sessionPath(anchor.dataset.sessionHref ?? "");
    const reference = path && this.sessionReference(path.target);
    if (target) {
      return this.decorateTarget(entry, target, scope, admitted, reference?.cacheKey);
    }
    if (reference && this.isMissingReference(reference)) {
      this.clearMissingReference(entry, reference);
    }
  }

  private isMissingReference(reference: SessionReference): boolean {
    const cached = this.references.get(reference.cacheKey);
    return Boolean(
      cached && !cached.pending && cached.expiresAt > Date.now() && cached.value === null,
    );
  }

  private clearMissingReference(entry: RegisteredTitle, reference: SessionReference): void {
    entry.display?.onConfirmed?.(null, undefined, reference.cacheKey);
    if (this.registered.get(entry.element) !== entry) {
      return;
    }
    const path = this.sessionPath(entry.element.dataset.sessionHref ?? "");
    if (!path) {
      return;
    }
    const previous = this.titledAnchors.get(entry.element);
    const ownedTitle = previous?.title ?? entry.display?.title;
    entry.element.removeAttribute("data-session-key");
    if (ownsSessionTitleLabel(entry.element, entry.label, ownedTitle)) {
      entry.display?.onTitle(undefined);
      entry.element.classList.remove("markdown-session-link--titled");
      entry.label.textContent = previous?.key ?? path.url.pathname;
      this.titledAnchors.delete(entry.element);
    }
  }

  private confirmTitle(
    entry: RegisteredTitle,
    record: SessionTitle | undefined,
    fresh: boolean,
    lookupReference: string | undefined,
  ): void {
    if (record && fresh && this.context?.gateway.snapshot.phase === "connected") {
      entry.display?.onConfirmed?.(record.title || null, record.sessionKey, lookupReference);
    }
  }

  private decorateTarget(
    entry: RegisteredTitle,
    target: SessionTitleTarget,
    scope: object,
    admitted: boolean,
    lookupReference: string | undefined,
  ): Promise<void> | void {
    const cached = this.cachedOrSeededEntry(target);
    this.stampAnchor(entry, target, cached?.value, !cached?.fromCachedRoster, lookupReference);
    if (cached && !cached.pending) {
      return;
    }
    if (!admitted) {
      if (!this.canRead("controlUi.sessionPreview")) {
        return;
      }
      return this.scheduleLookup(entry, scope);
    }
    return (cached?.promise ?? this.loadTitle(target)).then(
      (title) => {
        if (this.currentScope() !== scope) {
          return;
        }
        const current =
          this.cache.get(normalizeSessionKeyForUiComparison(target.sessionKey)) ??
          this.cachedOrSeededEntry(target);
        if (this.registered.get(entry.element) === entry) {
          this.stampAnchor(
            entry,
            target,
            current?.value ?? title,
            !current?.fromCachedRoster,
            lookupReference,
          );
        } else {
          this.confirmTitle(
            entry,
            current?.value ?? title,
            !current?.fromCachedRoster,
            lookupReference,
          );
        }
      },
      () => undefined, // The raw key remains usable when the preview fails.
    );
  }

  private cancelQueuedLookup(entry: RegisteredTitle): void {
    this.waiting.get(entry)?.(false);
    this.waiting.delete(entry);
  }

  private scheduleLookup(entry: RegisteredTitle, scope: object): Promise<void> {
    if (entry.lookup?.scope === scope) {
      return entry.lookup.promise;
    }
    const promise = this.runLookup(entry, scope).finally(() => {
      if (entry.lookup?.promise === promise) {
        delete entry.lookup;
      }
    });
    entry.lookup = { scope, promise };
    return promise;
  }

  private async runLookup(entry: RegisteredTitle, scope: object): Promise<void> {
    const client = this.client;
    if (!client) {
      return;
    }
    const slots = this.lookupSlots.get(client) ?? { active: 0 };
    this.lookupSlots.set(client, slots);
    if (slots.active < MAX_CONCURRENT_LOOKUPS) {
      slots.active++;
    } else {
      const slot = Promise.withResolvers<boolean>();
      this.waiting.set(entry, slot.resolve);
      if (!(await slot.promise)) {
        return;
      }
    }
    try {
      // The roster, registration or Gateway can change while this link is waiting.
      if (this.currentScope() === scope && this.registered.get(entry.element) === entry) {
        await this.decorateEntry(entry.element, undefined, true);
      }
    } finally {
      const next = this.client === client ? this.waiting.entries().next().value : undefined;
      if (next) {
        this.waiting.delete(next[0]);
        next[1](true);
      } else {
        slots.active--;
      }
    }
  }

  private mainKey(): string {
    return resolveUiConfiguredMainKey({
      agentsList: this.context?.agents.state.agentsList,
      hello: this.context?.gateway.snapshot.hello,
    });
  }

  private targetForAnchor(
    anchor: HTMLElement,
    targets?: Map<string, SessionTitleTarget | SessionReference | null>,
  ): SessionTitleTarget | SessionReference | null {
    const rawKey = anchor.dataset.sessionKey?.trim();
    if (rawKey && !anchor.dataset.sessionHref) {
      const parsed = parseAgentSessionKey(rawKey);
      return parsed ? { sessionKey: rawKey, agentId: parsed.agentId, namespace: "chat" } : null;
    }
    const path = this.sessionPath(anchor.dataset.sessionHref ?? anchor.getAttribute("href") ?? "");
    if (!path) {
      return null;
    }
    // Keep URL route intent (face, query, fragment) even when its identity is cached.
    const href = `${path.url.pathname}${path.url.search}${path.url.hash}`;
    if (anchor.getAttribute("href") !== href) {
      anchor.setAttribute("href", href);
    }
    if (!anchor.classList.contains("markdown-session-link")) {
      anchor.classList.add("markdown-session-link");
    }
    anchor.removeAttribute("target");
    anchor.removeAttribute("rel");
    const target = this.targetForPath(path, targets);
    if (!target || !("sessionKey" in target)) {
      anchor.removeAttribute("data-session-key");
    }
    return target;
  }

  private sessionPath(href: string) {
    return parseLocalMarkdownSessionUrl(href, {
      basePath: this.context?.basePath,
      mainKey: this.mainKey(),
      publicOrigin: markdownSessionPublicOrigin(this.context),
    });
  }

  private targetForPath(
    path: NonNullable<ReturnType<typeof parseLocalMarkdownSessionUrl>>,
    targets?: Map<string, SessionTitleTarget | SessionReference | null>,
  ): SessionTitleTarget | SessionReference | null {
    let target = targets?.get(path.url.pathname);
    if (target === undefined) {
      const row = findLocalSessionReference(
        this.context?.sessions.state.result?.sessions ?? [],
        path.target,
        this.mainKey(),
      );
      target = row
        ? { sessionKey: row.key, agentId: path.target.agentId, namespace: path.target.namespace }
        : this.cachedReference(this.sessionReference(path.target));
      targets?.set(path.url.pathname, target);
    }
    return target;
  }

  // Mirrors the chat route loader's lookups so a link resolves to the session it opens.
  private sessionReference(target: SessionPathTarget): SessionReference {
    const params: SessionsResolveParams =
      target.kind === "short"
        ? {
            shortId: target.shortId,
            ...(target.slugHint ? { slugHint: target.slugHint } : {}),
            agentId: target.agentId,
            allowMissing: true,
          }
        : {
            reference: {
              key:
                target.kind === "main"
                  ? buildAgentMainSessionKey({ agentId: target.agentId, mainKey: this.mainKey() })
                  : target.sessionKey,
              ...(target.kind === "literal" && target.slugCandidate
                ? { slug: target.slugCandidate }
                : {}),
            },
            agentId: target.agentId,
            includeGlobal: true,
            includeUnknown: true,
            allowMissing: true,
          };
    return {
      agentId: target.agentId,
      namespace: target.namespace,
      cacheKey: JSON.stringify(params),
      params,
    };
  }

  private cachedReference(
    reference: SessionReference,
  ): SessionTitleTarget | SessionReference | null {
    const cached = this.references.get(reference.cacheKey);
    return cached && !cached.pending && cached.expiresAt > Date.now()
      ? (cached.value ?? null)
      : reference;
  }

  private resolveReference(
    reference: SessionReference,
    scope: object,
  ): Promise<SessionTitleTarget | null> {
    const now = Date.now();
    const cached = this.references.get(reference.cacheKey);
    if (cached && (cached.pending || cached.expiresAt > now)) {
      return cached.promise;
    }
    const client = this.client;
    return this.load(this.references, reference.cacheKey, async () => {
      if (!client || !this.canRead("sessions.resolve", client, scope)) {
        throw new Error("Session link resolution requires a connected Gateway");
      }
      const result = await client.request<SessionsResolveResult>(
        "sessions.resolve",
        reference.params,
      );
      if (!result.ok) {
        // Missing and ambiguous references stay plain links.
        return null;
      }
      const target = {
        sessionKey: result.key,
        agentId: result.agentId,
        namespace: reference.namespace,
      };
      const title = readNonBlankString(result.displayName);
      const cachedTitle = this.cache.get(normalizeSessionKeyForUiComparison(target.sessionKey));
      if (
        title &&
        this.scope === scope &&
        (!cachedTitle || (!cachedTitle.pending && cachedTitle.expiresAt <= Date.now()))
      ) {
        const value = { ...target, title };
        this.remember(this.cache, normalizeSessionKeyForUiComparison(target.sessionKey), {
          expiresAt: Date.now() + SUCCESS_CACHE_MS,
          promise: Promise.resolve(value),
          value,
        });
      }
      return target;
    });
  }

  private remember<T>(cache: Map<string, CacheEntry<T>>, key: string, entry: CacheEntry<T>): void {
    cache.delete(key);
    cache.set(key, entry);
    for (const [candidate, value] of cache) {
      if (cache.size <= CACHE_LIMIT) {
        break;
      }
      if (!value.pending) {
        cache.delete(candidate);
      }
    }
  }

  private load<T>(
    cache: Map<string, CacheEntry<T>>,
    key: string,
    request: () => Promise<T>,
  ): Promise<T> {
    const entry: CacheEntry<T> = {
      expiresAt: Date.now() + SUCCESS_CACHE_MS,
      promise: Promise.resolve().then(request),
      pending: true,
    };
    entry.promise = entry.promise.then(
      (value) => {
        entry.pending = false;
        entry.value = value;
        if (value === null) {
          entry.expiresAt = Date.now() + FAILURE_CACHE_MS;
        }
        return value;
      },
      (error: unknown) => {
        entry.pending = false;
        entry.expiresAt = Date.now() + FAILURE_CACHE_MS;
        throw error;
      },
    );
    this.remember(cache, key, entry);
    return entry.promise;
  }

  private cachedOrSeededEntry(target: SessionTitleTarget): CacheEntry | undefined {
    const now = Date.now();
    const key = normalizeSessionKeyForUiComparison(target.sessionKey);
    const cached = this.cache.get(key);
    const displayOnlyRoster =
      this.context?.sessions.state.resultCached ||
      this.context?.gateway.snapshot.phase !== "connected";
    const row = this.context?.sessions.state.result?.sessions.find((candidate) =>
      areUiSessionKeysEquivalent(candidate.key, target.sessionKey),
    );
    if (!row || displayOnlyRoster) {
      if (cached && (cached.pending || cached.expiresAt > now)) {
        this.remember(this.cache, key, cached);
        return cached;
      }
      this.cache.delete(key);
      if (!row) {
        return undefined;
      }
    }
    const value: SessionTitle = {
      ...target,
      sessionKey: row.key,
      agentId: row.agentId ?? parseAgentSessionKey(row.key)?.agentId ?? target.agentId,
      title: row.displayName ?? row.derivedTitle,
    };
    if (displayOnlyRoster) {
      return {
        value,
        promise: Promise.resolve(value),
        expiresAt: now,
        fromCachedRoster: true,
      };
    }
    if (
      cached?.value &&
      cached.expiresAt > now &&
      cached.value.sessionKey === value.sessionKey &&
      cached.value.agentId === value.agentId &&
      cached.value.title === value.title
    ) {
      this.remember(this.cache, key, cached);
      return cached;
    }
    const entry = { expiresAt: now + SUCCESS_CACHE_MS, promise: Promise.resolve(value), value };
    this.remember(this.cache, key, entry);
    return entry;
  }

  private loadTitle(target: SessionTitleTarget): Promise<SessionTitle | undefined> {
    const client = this.client;
    if (!client || !this.canRead("controlUi.sessionPreview", client)) {
      return Promise.resolve(undefined);
    }
    const scope = this.currentScope();
    return this.load(
      this.cache,
      normalizeSessionKeyForUiComparison(target.sessionKey),
      async () => {
        if (!this.canRead("controlUi.sessionPreview", client, scope)) {
          throw new Error("Session title requires a connected Gateway");
        }
        const value = await client.request<ControlUiSessionPreview>("controlUi.sessionPreview", {
          sessionKey: target.sessionKey,
        });
        if (value.status !== "ok") {
          throw new Error("Session title unavailable");
        }
        return {
          sessionKey: value.sessionKey,
          agentId: value.agentId,
          namespace: target.namespace,
          title: readNonBlankString(value.title) ?? readNonBlankString(value.derivedTitle),
        };
      },
    );
  }

  private stampAnchor(
    entry: RegisteredTitle,
    target: SessionTitleTarget,
    titleRecord: SessionTitle | undefined,
    confirmMetadata: boolean,
    lookupReference: string | undefined,
  ): void {
    const { element: anchor, label } = entry;
    const title = titleRecord?.title;
    const href = pathForSession(
      target.namespace,
      target.agentId,
      target.sessionKey,
      this.context?.basePath,
      { displayName: title, exactKey: true, mainKey: this.mainKey() },
    );
    if (anchor.dataset.sessionKey !== target.sessionKey) {
      anchor.dataset.sessionKey = target.sessionKey;
    }
    if (!anchor.hasAttribute("data-session-title-only")) {
      if (!anchor.classList.contains("markdown-session-link")) {
        anchor.classList.add("markdown-session-link");
      }
      if (!anchor.dataset.sessionHref && href && anchor.getAttribute("href") !== href) {
        anchor.setAttribute("href", href);
      }
    }
    const previous = this.titledAnchors.get(anchor);
    const ownedTitle = previous?.title ?? entry.display?.title;
    if (!confirmMetadata && ownedTitle !== undefined) {
      return;
    }
    this.confirmTitle(entry, titleRecord, confirmMetadata, lookupReference);
    if (
      (previous || anchor.classList.contains("markdown-session-link--titled")) &&
      !ownsSessionTitleLabel(anchor, label, ownedTitle)
    ) {
      return;
    }
    if (!title) {
      if (titleRecord && ownsSessionTitleLabel(anchor, label, ownedTitle)) {
        entry.display?.onTitle(undefined);
        anchor.classList.remove("markdown-session-link--titled");
        label.textContent = target.sessionKey;
        this.titledAnchors.delete(anchor);
      }
      return;
    }
    this.titledAnchors.set(anchor, { scope: this.scope, key: target.sessionKey, title });
    // The producer retains this label across later rendering updates.
    stampSessionTitleLabel(anchor, label, title);
    entry.display?.onTitle(title);
  }
}
