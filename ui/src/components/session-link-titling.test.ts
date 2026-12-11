/* @vitest-environment jsdom */

import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import type { ApplicationContext } from "../app/context.ts";
import { MarkdownDomReconciler } from "../lib/markdown-dom-reconciler.ts";
import { compileTranscriptSearch } from "../pages/chat/chat-transcript-query.ts";
import { createTranscriptActions } from "../pages/chat/components/chat-transcript-actions.ts";
import { threadProps } from "../pages/chat/components/chat-transcript.test-support.ts";
import {
  cacheChatSessionSnapshot,
  createChatDisplayFacts,
  type ChatMessageCache,
} from "../pages/chat/session-message-cache.ts";
import { gatewayHelloForMethods } from "../test-helpers/gateway-methods.ts";
import { renderSolidRef } from "../test-helpers/render-solid-ref.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import { createMarkdownRef } from "./markdown-dom-ref.ts";
import { registerSessionTitleTarget } from "./markdown-link-display.ts";
import { toSanitizedMarkdownHtml } from "./markdown.ts";
import "./session-progress-hovercard-registration.ts";
import { SessionLinkTitler } from "./session-link-titling.ts";
import { SESSION_TITLE_TARGET_SELECTOR } from "./session-progress-hovercard-target.ts";

const SESSION_KEY = "agent:main:research";
const DASHBOARD_KEY = "agent:main:dashboard:d0effac9-3211-4641-b993-10f619f124e6";
function row(displayName?: string, key = SESSION_KEY): GatewaySessionRow {
  return { key, kind: "direct", displayName, updatedAt: Date.now() };
}
function registerTargets(titler: SessionLinkTitler, host: HTMLElement) {
  for (const target of host.querySelectorAll<HTMLElement>(SESSION_TITLE_TARGET_SELECTOR)) {
    titler.register(
      target,
      target.querySelector<HTMLElement>(".session-label") ?? document.createElement("span"),
    );
  }
}

function decorate(titler: SessionLinkTitler, element: HTMLElement) {
  titler.register(
    element,
    element.querySelector<HTMLElement>(".session-label") ?? document.createElement("span"),
  );
  return titler.decorate(element);
}

function renderMarkdown(
  titler: SessionLinkTitler,
  host: HTMLElement,
  value: string,
  fileLinks = false,
) {
  host.innerHTML = toSanitizedMarkdownHtml(value, { sessionLinks: true, fileLinks });
  registerTargets(titler, host);
  return () => host.querySelector<HTMLAnchorElement>("a.markdown-session-link")!;
}
function observe(host: HTMLElement) {
  const observer = new MutationObserver(() => undefined);
  observer.observe(host, { attributes: true, childList: true, subtree: true });
  return observer;
}
function expectTitle(element: Element, title: string) {
  expect(element).toMatchObject({ textContent: title });
  expect(element.querySelectorAll(":scope > .session-label")).toHaveLength(1);
  expect(element.querySelector(".session-label")?.textContent).toBe(title);
}
function expectAttributes(element: Element, attributes: Record<string, string | null>) {
  expect(
    Object.fromEntries(Object.keys(attributes).map((key) => [key, element.getAttribute(key)])),
  ).toEqual(attributes);
}
async function refresh(titler: SessionLinkTitler) {
  titler.refresh();
  await vi.runAllTimersAsync();
}

function sessionContext(rows: GatewaySessionRow[] = [], origin?: string): ApplicationContext {
  return {
    basePath: "",
    ...(origin
      ? {
          runtimeConfig: {
            state: { configSnapshot: { runtimeConfig: { gateway: { publicOrigin: origin } } } },
          },
        }
      : {}),
    sessions: {
      state: { result: { count: rows.length, sessions: rows } },
      subscribe: () => () => undefined,
    },
    agentSelection: { subscribe: () => () => undefined },
    agents: { state: { agentsList: { defaultId: "main", mainKey: "main" } } },
    gateway: {
      connectionRevision: 0,
      snapshot: {
        hello: gatewayHelloForMethods(["controlUi.sessionPreview"]),
        phase: "connected",
        selfUser: { id: "first-profile" },
      },
    },
  } as unknown as ApplicationContext;
}

function sessionAnchor(sessionKey = SESSION_KEY): HTMLAnchorElement {
  const anchor = document.createElement("a");
  anchor.className = "markdown-session-link";
  anchor.dataset.sessionKey = sessionKey;
  anchor.textContent = sessionKey;
  return anchor;
}

function previewResponse(overrides: Record<string, unknown> = {}) {
  return {
    status: "ok",
    sessionKey: SESSION_KEY,
    title: "Research plan",
    agentId: "main",
    ...overrides,
  };
}

function createTitler(rows: GatewaySessionRow[] = [], request = vi.fn()) {
  const host = document.createElement("div");
  const titler = new SessionLinkTitler();
  titler.client = { request } as unknown as GatewayBrowserClient;
  titler.context = sessionContext(rows);
  return { host, request, titler };
}

describe("SessionLinkTitler", () => {
  it("keeps a plain session link when the connection cannot read previews", async () => {
    const { titler, request } = createTitler();
    titler.context!.gateway.snapshot.hello = gatewayHelloForMethods(
      ["controlUi.sessionPreview", "sessions.resolve"],
      ["operator.sessions.read"],
    );
    const anchor = sessionAnchor();
    await decorate(titler, anchor);
    await vi.advanceTimersByTimeAsync(60_000);
    await refresh(titler);
    expect(request).not.toHaveBeenCalled();
    expect(anchor.textContent).toBe(SESSION_KEY);
  });
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-16T12:00:00Z"));
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("bounds preview requests across roster refreshes and skips retired or locally resolved links", async () => {
    const gate = Promise.withResolvers<void>();
    let active = 0;
    let peak = 0;
    const request = vi.fn(async (_method: string, { sessionKey }: { sessionKey: string }) => {
      peak = Math.max(peak, ++active);
      await gate.promise;
      active--;
      return previewResponse({ sessionKey, title: `Title for ${sessionKey}` });
    });
    const rows: GatewaySessionRow[] = [];
    const { titler } = createTitler(rows, request);
    const updated = sessionAnchor("agent:main:updated");
    const links = [
      updated,
      ...Array.from({ length: 100 }, (_, index) => sessionAnchor(`agent:main:run-${index}`)),
    ];
    const removed = sessionAnchor("agent:main:removed");
    const local = sessionAnchor("agent:main:local");
    for (const link of links) {
      titler.register(link, document.createElement("span"));
    }
    const unregister = titler.register(removed, document.createElement("span"));
    titler.register(local, document.createElement("span"));
    await vi.runAllTimersAsync();
    const firstBatch = request.mock.calls.length;
    expect(firstBatch).toBeGreaterThan(0);
    expect(firstBatch).toBeLessThanOrEqual(4);

    const removedLookup = titler.decorate(removed);
    unregister();
    await removedLookup;
    rows.push(
      row("Roster title", local.dataset.sessionKey),
      row("Updated roster title", updated.dataset.sessionKey),
    );
    await refresh(titler);
    expectTitle(local, "Roster title");
    expect(request).toHaveBeenCalledTimes(firstBatch);

    gate.resolve();
    await vi.runAllTimersAsync();
    expect(peak).toBeLessThanOrEqual(4);
    expect(request).toHaveBeenCalledTimes(links.length);
    expect(request.mock.calls).toEqual(
      expect.arrayContaining(
        links.map((link) => ["controlUi.sessionPreview", { sessionKey: link.dataset.sessionKey }]),
      ),
    );
    expectTitle(updated, "Updated roster title");
    for (const link of links.slice(1)) {
      expectTitle(link, `Title for ${link.dataset.sessionKey}`);
    }
  });

  it("uses a replacement Gateway while its predecessor still has pending previews", async () => {
    const gate = Promise.withResolvers<ReturnType<typeof previewResponse>>();
    const { titler } = createTitler(
      [],
      vi.fn(() => gate.promise),
    );
    const queued = sessionAnchor("agent:main:queued");
    const links = [
      ...Array.from({ length: 5 }, (_, index) => sessionAnchor(`agent:main:old-${index}`)),
      queued,
    ];
    for (const link of links) {
      titler.register(link, document.createElement("span"));
    }
    await vi.runAllTimersAsync();
    const retired = vi.fn();
    const oldQueue = titler.decorate(queued).then(retired);
    const replacement = vi.fn(async (_method: string, { sessionKey }: { sessionKey: string }) =>
      previewResponse({ sessionKey, title: "Current Gateway" }),
    );
    titler.client = createTitler([], replacement).titler.client;
    await refresh(titler);
    expect(retired).toHaveBeenCalledOnce();
    expect(replacement).toHaveBeenCalledTimes(links.length);
    gate.resolve(previewResponse({ title: "Previous Gateway" }));
    await oldQueue;
    await vi.runAllTimersAsync();
    for (const link of links) {
      expectTitle(link, "Current Gateway");
    }
  });

  it("shares a pending preview after the roster fills the title cache", async () => {
    const gate = Promise.withResolvers<ReturnType<typeof previewResponse>>();
    const rows: GatewaySessionRow[] = [];
    const { titler, request } = createTitler(
      rows,
      vi.fn(() => gate.promise),
    );
    const first = sessionAnchor();
    const second = sessionAnchor();
    const firstTitle = decorate(titler, first);
    await vi.runAllTimersAsync();
    rows.push(
      ...Array.from({ length: 101 }, (_, index) => row("Local title", `agent:main:local-${index}`)),
    );
    for (const { key } of rows) {
      titler.register(sessionAnchor(key), document.createElement("span"));
    }
    await refresh(titler);
    const secondTitle = decorate(titler, second);
    await vi.runAllTimersAsync();
    expect(request).toHaveBeenCalledExactlyOnceWith("controlUi.sessionPreview", {
      sessionKey: SESSION_KEY,
    });
    gate.resolve(previewResponse());
    await Promise.all([firstTitle, secondTitle]);
    expectTitle(first, "Research plan");
    expectTitle(second, "Research plan");
  });

  it("caches titles and retains producer labels", async () => {
    const request = vi.fn().mockResolvedValue(previewResponse());
    const { titler } = createTitler([], request);
    const first = sessionAnchor();
    const second = sessionAnchor();
    const label = document.createElement("span");
    label.className = "session-label";
    label.textContent = SESSION_KEY;
    first.replaceChildren(label);

    await decorate(titler, first);
    await decorate(titler, second);

    expectTitle(first, "Research plan");
    expectTitle(second, "Research plan");
    await decorate(titler, first);
    expectTitle(first, "Research plan");
    expect(first.getAttribute("href")).toBe("/chat/main/research");
    expect(request).toHaveBeenCalledExactlyOnceWith("controlUi.sessionPreview", {
      sessionKey: SESSION_KEY,
    });
    expect(first.firstElementChild).toBe(label);
    label.textContent = "Updated by the producer";
    expect(first.textContent).toBe("Updated by the producer");
    titler.context = sessionContext([row("Replacement Gateway")]);
    await decorate(titler, first);
    expect(first.firstElementChild).toBe(label);
    expect(first.textContent).toBe("Updated by the producer");
  });

  it.each(["a", "span"])("reconciles %s roster titles without replaying equal labels", (tag) => {
    const rows = [row("Saved research")];
    const { host, titler, request } = createTitler(rows);
    const anchor = tag === "a" ? sessionAnchor() : document.createElement("span");
    if (tag === "span") {
      anchor.dataset.sessionTitleOnly = "";
      anchor.dataset.sessionKey = SESSION_KEY;
    }
    const label = document.createElement("span");
    label.className = "session-label";
    if (tag === "a") {
      label.textContent = "Saved research";
      anchor.classList.add("markdown-session-link--titled");
    }
    anchor.replaceChildren(label);
    host.append(anchor);
    const onTitle = vi.fn();
    titler.register(anchor, label, { title: tag === "a" ? "Saved research" : undefined, onTitle });
    const observer = observe(anchor);
    try {
      for (const title of ["Saved research", "Current research", undefined]) {
        rows[0] = row(title);
        titler.refresh();
        expectTitle(anchor, title ?? SESSION_KEY);
        expect(anchor.firstElementChild).toBe(label);
        expect(anchor.classList.contains("markdown-session-link--titled")).toBe(Boolean(title));
        expect(onTitle).toHaveBeenLastCalledWith(title);
        if (tag === "span") {
          expectAttributes(anchor, { title: null, href: null });
          expect(anchor.matches("a, [href], [tabindex], .markdown-session-link")).toBe(false);
          expect(anchor.parentElement).toBe(host);
        }
        observer.takeRecords();
        titler.refresh();
        expect(observer.takeRecords()).toEqual([]);
      }
      expect(request).not.toHaveBeenCalled();
    } finally {
      observer.disconnect();
    }
  });

  it.each(
    ["cached", "pending"].flatMap((state) =>
      ["replacement", "reconnect", "profile", "client ABA"].map((change) => ({ state, change })),
    ),
  )("retires $state titles after $change", async ({ state, change }) => {
    const oldPreview = Promise.withResolvers<ReturnType<typeof previewResponse>>();
    const request = vi.fn().mockImplementation(() => oldPreview.promise);
    const { titler } = createTitler([], request);
    const previous = sessionAnchor();
    const decorating = decorate(titler, previous);
    await Promise.resolve();
    if (state === "cached") {
      oldPreview.resolve(previewResponse({ title: "Previous Gateway" }));
      await decorating;
    }
    request.mockResolvedValue(previewResponse({ title: "Current Gateway" }));
    if (change === "replacement") {
      const replacement = createTitler([], request);
      titler.client = replacement.titler.client;
      titler.context = replacement.titler.context;
    } else if (change === "reconnect") {
      Object.assign(titler.context!.gateway, { connectionRevision: 1 });
    } else if (change === "profile") {
      Object.assign(titler.context!.gateway.snapshot, { selfUser: { id: "next-profile" } });
    } else {
      const client = titler.client;
      titler.client = null;
      titler.client = client;
    }
    oldPreview.resolve(previewResponse({ title: "Previous Gateway" }));
    await decorating;
    expect(previous.textContent).toBe(state === "cached" ? "Previous Gateway" : SESSION_KEY);
    const current = state === "cached" ? previous : sessionAnchor();
    await decorate(titler, current);

    expect(current.textContent).toBe("Current Gateway");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("expires successful and failed cache entries at their separate TTLs", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(previewResponse({ title: undefined }))
      .mockResolvedValueOnce({ status: "unavailable" })
      .mockResolvedValueOnce(previewResponse());
    const { titler } = createTitler([], request);

    await decorate(titler, sessionAnchor());
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await decorate(titler, sessionAnchor());
    await decorate(titler, sessionAnchor());
    expect(request).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(30_000);
    await decorate(titler, sessionAnchor());
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("keeps a displayed title searchable after the resolution cache expires", async () => {
    const request = vi
      .fn()
      .mockResolvedValue(previewResponse({ title: "Quarterly capacity plan" }));
    const { titler } = createTitler([], request);
    const anchor = sessionAnchor();
    await decorate(titler, anchor);
    expect(anchor.textContent).toBe("Quarterly capacity plan");
    expect(titler.readTitle(SESSION_KEY, "")).toBe("Quarterly capacity plan");

    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(anchor.textContent).toBe("Quarterly capacity plan");
    expect(titler.readTitle(SESSION_KEY, "")).toBe("Quarterly capacity plan");
  });

  it.each(["key", "url"])("retains only the loaded message's owned %s title", async (kind) => {
    const href = kind === "url" ? "/chat/main/d0effac9" : "";
    const key = href ? DASHBOARD_KEY : SESSION_KEY;
    const request = vi.fn(async (method: string) =>
      method === "sessions.resolve"
        ? { ok: true, key, agentId: "main" }
        : previewResponse({ sessionKey: key, title: "Quarterly capacity plan" }),
    );
    const { titler } = createTitler([], request);
    const source = { role: "assistant", content: href ? `See [Plan](${href}).` : `See ${key}.` };
    const anchor = sessionAnchor(key);
    if (href) {
      anchor.dataset.sessionHref = href;
    }
    const label = document.createElement("span");
    const unregister = titler.register(anchor, label, { source, onTitle: () => {} });
    await titler.decorate(anchor);
    expect(anchor.textContent).toBe("Quarterly capacity plan");
    const search = compileTranscriptSearch(
      "See Quarterly capacity plan",
      (linkKey, linkHref, message) => titler.readTitle(linkKey, linkHref, message),
    );
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(search.matches?.(source)).toBe(true);
    label.textContent = "Producer label";
    expect(search.matches?.(source)).toBe(false);
    label.textContent = "Quarterly capacity plan";
    expect(search.matches?.(source)).toBe(true);
    anchor.classList.remove("markdown-session-link--titled");
    expect(search.matches?.(source)).toBe(false);
    anchor.classList.add("markdown-session-link--titled");
    unregister();
    expect(search.matches?.(source)).toBe(true);
    expect(search.matches?.({ ...source })).toBe(false);
    expect(titler.readTitle(href ? "" : key, href)).toBeUndefined();
  });

  it.each(["detached", "fresh", "live"])(
    "retires withdrawn repeated titles (%s copy)",
    async (copy) => {
      const { titler, request } = createTitler([], vi.fn().mockResolvedValue(previewResponse()));
      const source = {};
      const first = sessionAnchor();
      const second = sessionAnchor();
      const firstLabel = document.createElement("span");
      const secondLabel = document.createElement("span");
      const releaseFirst = titler.register(first, firstLabel, { source, onTitle: () => {} });
      const releaseSecond = titler.register(second, secondLabel, { source, onTitle: () => {} });
      await titler.decorate(first);
      await titler.decorate(second);
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      secondLabel.textContent = "Producer label";
      expect(titler.readTitle(SESSION_KEY, "", source)).toBe("Research plan");
      firstLabel.textContent = "Another label";
      expect(titler.readTitle(SESSION_KEY, "", source)).toBeUndefined();
      firstLabel.textContent = "Research plan";
      secondLabel.textContent = "Research plan";
      if (copy !== "live") {
        releaseFirst();
      }
      expect(titler.readTitle(SESSION_KEY, "", source)).toBe("Research plan");
      request.mockResolvedValue(previewResponse({ title: undefined }));
      if (copy === "fresh") {
        releaseSecond();
        const replacement = sessionAnchor();
        const release = titler.register(replacement, document.createElement("span"), {
          source,
          onTitle: () => {},
        });
        await titler.decorate(replacement);
        expect(replacement.textContent).toBe(SESSION_KEY);
        release();
      } else {
        await titler.decorate(second);
        expect(second.textContent).toBe(SESSION_KEY);
        releaseSecond();
        if (copy === "live") {
          expect(titler.readTitle(SESSION_KEY, "", source)).toBe("Research plan");
          releaseFirst();
        }
      }
      expect(titler.readTitle(SESSION_KEY, "", source)).toBeUndefined();
    },
  );

  it("keeps retained titles through row replacement but not row unload", async () => {
    const source = { role: "assistant", content: SESSION_KEY, __openclaw: { id: "message" } };
    const cache: ChatMessageCache = new Map();
    const target = { sessionKey: SESSION_KEY, assistantAgentId: "main" };
    const write = (messages: unknown[]) =>
      cacheChatSessionSnapshot(cache, target, target, {
        messages,
        sessionId: "loaded",
        pagination: { hasMore: false },
      });
    write([source]);
    const facts = createChatDisplayFacts(cache, target, target);
    const { actions } = createTranscriptActions(
      {},
      threadProps("retained-title", SESSION_KEY, [source], { displayFacts: facts }),
    );
    const { titler } = createTitler([], vi.fn().mockResolvedValue(previewResponse()));
    const anchor = sessionAnchor();
    const release = titler.register(anchor, document.createElement("span"), {
      source: actions.displayFacts?.forRow("message")?.source,
      onTitle: () => {},
    });
    await titler.decorate(anchor);
    release();
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    write([{ ...source, timestamp: 1 }]);
    const title = () => titler.readTitle(SESSION_KEY, "", facts.forRow("message")?.source);
    expect(title()).toBe("Research plan");
    write([]);
    expect(title()).toBeUndefined();
    write([source]);
    expect(title()).toBeUndefined();
  });

  it("keeps displayed titles beyond the lookup cache limit", async () => {
    const request = vi.fn(async (method: string, params?: { sessionKey?: string }) =>
      method === "sessions.resolve"
        ? { ok: false }
        : previewResponse({ sessionKey: params?.sessionKey, title: `Plan ${params?.sessionKey}` }),
    );
    const { titler } = createTitler([], request);
    const keys: string[] = [];
    const sources: object[] = [];
    for (let index = 0; index < 101; index += 1) {
      const key = `agent:main:research-${index}`;
      keys.push(key);
      const source = { role: "assistant", content: key };
      sources.push(source);
      const anchor = sessionAnchor(key);
      const unregister = titler.register(anchor, document.createElement("span"), {
        source,
        onTitle: () => {},
      });
      await titler.decorate(anchor);
      unregister();
    }

    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(titler.readTitle(keys[0]!, "", sources[0])).toBe(`Plan ${keys[0]}`);
    expect(titler.readTitle(keys[100]!, "", sources[100])).toBe(`Plan ${keys[100]}`);
  });

  it("keeps a URL-addressed title searchable after the reference cache expires", async () => {
    const key = DASHBOARD_KEY;
    const request = vi.fn(async (method: string) =>
      method === "sessions.resolve"
        ? { ok: true, key, agentId: "main" }
        : previewResponse({ sessionKey: key, title: undefined, derivedTitle: "Derived plan" }),
    );
    const { host, titler } = createTitler([], request);
    titler.context = sessionContext([], "https://chat.example");
    const href = "/chat/main/d0effac9?view=details";
    const link = renderMarkdown(titler, host, `[Plan](${href})`)();
    await refresh(titler);
    await refresh(titler);
    expect(link.textContent).toBe("Derived plan");
    expect(titler.readTitle("", href)).toBe("Derived plan");

    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(link.textContent).toBe("Derived plan");
    expect(titler.readTitle("", href)).toBe("Derived plan");
  });

  it.each([false, true])("keeps unresolved URLs navigable (retired title: %s)", async (retired) => {
    const key = DASHBOARD_KEY;
    const request = vi.fn().mockResolvedValue({
      ok: false,
      candidates: [key, key.replace("3211", "4322")].map((candidate) => ({
        key: candidate,
        agentId: "main",
      })),
    });
    const { host, titler } = createTitler(retired ? [row("Previous Gateway", key)] : [], request);
    const href = "/chat/main/d0effac9?view=details#latest";
    const link = renderMarkdown(titler, host, `[Plan](${href})`)();
    if (retired) {
      await decorate(titler, link);
      expect(link.textContent).toBe("Previous Gateway");
      titler.context = sessionContext();
    }
    const label = link.firstElementChild;
    await refresh(titler);
    await refresh(titler);
    expect(link.textContent).toBe(retired ? key : "Plan");
    expect(link.firstElementChild).toBe(label);
    expect(link.classList.contains("markdown-session-link--titled")).toBe(false);
    expectAttributes(link, { title: null, "data-session-key": null, href });
    expect(request).toHaveBeenCalledExactlyOnceWith("sessions.resolve", {
      shortId: "d0effac9",
      agentId: "main",
      allowMissing: true,
    });
  });

  it.each([true, false])(
    "titles unloaded URLs without advertised resolution (full key: %s)",
    async (fullKey) => {
      const displayName = fullKey ? "Peter's plan" : undefined;
      const source = fullKey
        ? "`https://chat.example/chat/main/dashboard/d0effac9-3211-4641-b993-10f619f124e6`"
        : "[Plan](/chat/main/d0effac9?view=details)";
      const params = fullKey
        ? {
            reference: { key: DASHBOARD_KEY },
            agentId: "main",
            includeGlobal: true,
            includeUnknown: true,
            allowMissing: true,
          }
        : { shortId: "d0effac9", agentId: "main", allowMissing: true };
      const key = DASHBOARD_KEY;
      const request = vi.fn(async (method: string) =>
        method === "sessions.resolve"
          ? { ok: true, key, agentId: "main", ...(displayName ? { displayName } : {}) }
          : previewResponse({ sessionKey: key, title: undefined, derivedTitle: "Derived plan" }),
      );
      const { host, titler } = createTitler([], request);
      titler.context = sessionContext([], "https://chat.example");
      titler.context.gateway.snapshot.phase = "connecting";
      const getLink = renderMarkdown(titler, host, source);
      await refresh(titler);
      expect(request).not.toHaveBeenCalled();
      titler.context.gateway.snapshot.phase = "connected";
      await refresh(titler);
      const link = getLink();

      expect(link).toMatchObject({
        textContent: displayName ?? "Derived plan",
        dataset: { sessionKey: key },
      });
      expect(link.hasAttribute("title")).toBe(false);
      expect(request).toHaveBeenNthCalledWith(1, "sessions.resolve", params);
      expect(request).toHaveBeenCalledTimes(displayName ? 1 : 2);

      const observer = observe(host);
      await refresh(titler);
      expect(observer.takeRecords()).toEqual([]);
      observer.disconnect();
      expect(request).toHaveBeenCalledTimes(displayName ? 1 : 2);
    },
  );

  it.each([
    ["bare URL", `${location.origin}/chat/main/d0effac9?view=details#latest`],
    ["relative href", "[Contract](/chat/main/old-name-d0effac9?view=details#latest)"],
    ["titled short href", "[Contract](/chat/main/shared-contract-d0effac9?view=details#latest)"],
    ["slug-only href", "[Contract](/chat/main/shared-contract?view=details#latest)"],
    ["inline code", "`/chat/main/d0effac9?view=details#latest`"],
    ["public URL", "https://chat.example/chat/main/d0effac9?view=details#latest"],
    ["public inline code", "`https://chat.example/chat/main/d0effac9?view=details#latest`"],
  ])("preserves hover identity and route intent for %s", async (_kind, markdown) => {
    const key = DASHBOARD_KEY;
    const session = row("Shared contract", key);
    const rows: GatewaySessionRow[] = [session];
    const { host, titler, request } = createTitler(rows);
    titler.context = sessionContext(rows, "https://CHAT.example:443/");
    host.innerHTML = toSanitizedMarkdownHtml(markdown, { sessionLinks: true, fileLinks: true });
    registerTargets(titler, host);
    titler.refresh();
    await Promise.resolve();
    const link = host.querySelector<HTMLAnchorElement>("a.markdown-session-link")!;
    expect(link).toMatchObject({ dataset: { sessionKey: key }, textContent: "Shared contract" });
    expectAttributes(link, { title: null, target: null });
    expect(link.getAttribute("href")).toMatch(
      /^\/chat\/main\/(?:.*d0effac9|shared-contract)\?view=details#latest$/,
    );
    expect(request).not.toHaveBeenCalled();
    titler.disconnect();
  });

  it("reconciles roster changes without redundant mutations", () => {
    const key = DASHBOARD_KEY;
    const rows: GatewaySessionRow[] = [];
    const { host, titler, request } = createTitler(rows, vi.fn().mockResolvedValue({ ok: false }));
    const hrefs = ["d0effac9?view=details#first", "d0effac9?view=details#second", "aabbccdd"].map(
      (path) => `/chat/main/${path}`,
    );
    host.innerHTML = toSanitizedMarkdownHtml(
      hrefs.map((href, index) => `[Link ${index}](${href})`).join(" ") +
        " " +
        "[Remote](https://elsewhere.example/chat/main/d0effac9) `https://elsewhere.example/chat/main/d0effac9`",
      { sessionLinks: true },
    );
    registerTargets(titler, host);
    titler.refresh();
    const links = [...host.querySelectorAll<HTMLAnchorElement>("a.markdown-session-link")];
    const keys = () => links.map((link) => link.dataset.sessionKey);
    const unresolved = [undefined, undefined, undefined];
    expect(keys()).toEqual(unresolved);
    expect(links[0]?.getAttribute("href")).toBe(hrefs[0]);
    rows.push(row("Shared contract", key));
    titler.refresh();
    expect(keys()).toEqual([key, key, undefined]);
    const observer = observe(host);
    try {
      rows[0] = { ...rows[0]!, updatedAt: Date.now() + 1 };
      titler.refresh();
      expect(observer.takeRecords()).toEqual([]);
      expect(links.map((link) => link.getAttribute("href"))).toEqual(hrefs);

      rows.push({ key: key.replace("3211", "4322"), kind: "direct", updatedAt: Date.now() });
      titler.refresh();
      expect(keys()).toEqual(unresolved);
      observer.takeRecords();
      titler.refresh();
      expect(observer.takeRecords()).toEqual([]);

      rows.pop();
      titler.refresh();
      expect(keys()).toEqual([key, key, undefined]);
      expect(host.querySelectorAll("a:not(.markdown-session-link)")).toHaveLength(1);
      expect(host.querySelector<HTMLAnchorElement>("a:not(.markdown-session-link)")?.target).toBe(
        "_blank",
      );
      expect(host.querySelector("code")?.parentElement?.tagName).not.toBe("A");
      // Roster-resolved links never need a title request.
      expect(request).not.toHaveBeenCalledWith("controlUi.sessionPreview", expect.anything());
    } finally {
      observer.disconnect();
    }
  });
});

describe("producer-owned session titles", () => {
  it.for([1, 2])(
    "restores %i chat titles alongside other cached links",
    async (count, { onTestFinished, signal }) => {
      const rows = [row("Design notes"), row("Release checklist", "agent:main:release")].slice(
        0,
        count,
      );
      const provider = Object.assign(
        document.createElement("openclaw-session-progress-hovercard-provider"),
        {
          context: sessionContext(rows),
        },
      );
      document.body.append(provider);
      onTestFinished(() => provider.remove());
      const cache: ChatMessageCache = new Map();
      const target = { sessionKey: SESSION_KEY, assistantAgentId: "main" };
      const others = Object.fromEntries(
        Array.from({ length: 8 - count }, (_, i) => [
          `session:agent:main:other-${i}`,
          { title: `Other ${i}` },
        ]),
      );
      const oldKey = `session:${location.origin}/chat`;
      cacheChatSessionSnapshot(cache, target, target, {
        messages: [{ role: "user", content: "links", __openclaw: { id: "message" } }],
        sessionId: "saved",
        pagination: { hasMore: false },
        rowDisplay: { message: { links: { ...others, [oldKey]: { title: "Stale title" } } } },
      });
      const display = createChatDisplayFacts(cache, target, target).forRow("message")!;
      const html = toSanitizedMarkdownHtml(
        rows.map(({ key }) => `[Chat](/chat?session=${key}&token=private-value)`).join(" "),
        { sessionLinks: true },
      );
      for (const host of [
        provider.appendChild(document.createElement("div")),
        document.createElement("div"),
      ]) {
        const markdown = new MarkdownDomReconciler(host, (anchor, label) =>
          registerSessionTitleTarget(anchor, label, display),
        );
        const titled = host.isConnected ? Promise.withResolvers<void>() : undefined;
        const observer =
          titled &&
          new MutationObserver(() => {
            if (host.querySelectorAll("a.markdown-session-link--titled").length === count) {
              titled.resolve();
            }
          });
        observer?.observe(host, { attributeFilter: ["class"], childList: true, subtree: true });
        const abort = () => titled?.reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        try {
          markdown.updateHtml(html);
          if (titled) {
            await titled.promise;
          }
          expect([...host.querySelectorAll("a")].map((a) => a.textContent)).toEqual(
            rows.map((r) => r.displayName),
          );
        } finally {
          signal.removeEventListener("abort", abort);
          observer?.disconnect();
          markdown.dispose();
        }
      }
      const links = display.read()?.facts?.links;
      expect(links).toMatchObject(others);
      expect(Object.keys(links ?? {})).not.toContain(oldKey);
      expect(JSON.stringify(links)).not.toContain("private-value");
    },
  );

  it("titles late Markdown links across provider remounts and retires a removed pending target", async ({
    onTestFinished,
  }) => {
    const preview = Promise.withResolvers<ReturnType<typeof previewResponse>>();
    const request = vi.fn((method: string) => {
      if (method === "sessions.resolve") {
        return Promise.resolve({
          ok: true,
          key: DASHBOARD_KEY,
          agentId: "main",
          displayName: "Shared contract",
        });
      }
      if (method === "controlUi.sessionPreview") {
        return preview.promise;
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    const provider = Object.assign(
      document.createElement("openclaw-session-progress-hovercard-provider"),
      { client: { request }, context: sessionContext() },
    );
    const mountPoint = provider.appendChild(document.createElement("div"));
    const host = document.createElement("div");
    document.body.append(provider);
    const [content, setContent] = createSignal("");
    const view = renderSolidRef(
      () => createMarkdownRef(() => ({ content: content(), incremental: true })),
      { container: mountPoint, targetElement: host },
    );
    onTestFinished(() => {
      view.unmount();
      provider.remove();
    });
    const first = toSanitizedMarkdownHtml("[Plan](/chat/main/d0effac9?view=details#latest)", {
      sessionLinks: true,
    });
    const second = toSanitizedMarkdownHtml(SESSION_KEY, { sessionLinks: true });
    setContent(first);
    await waitForSolid(() => expect(host.querySelector("a")).not.toBeNull());
    await vi.dynamicImportSettled();
    await vi.waitFor(() => expect(host.textContent?.trim()).toBe("Shared contract"));
    const firstLink = host.querySelector<HTMLAnchorElement>("a")!;
    expect(firstLink.getAttribute("href")).toBe("/chat/main/d0effac9?view=details#latest");

    provider.remove();
    await Promise.resolve();
    provider.context = sessionContext([row("Reconnected plan", DASHBOARD_KEY)]);
    document.body.append(provider);
    await vi.waitFor(() => expect(firstLink.textContent).toBe("Reconnected plan"));
    expect(host.querySelector("a")).toBe(firstLink);

    setContent(first + second);
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith("controlUi.sessionPreview", { sessionKey: SESSION_KEY }),
    );
    const removed = host.querySelector<HTMLAnchorElement>(`a[data-session-key="${SESSION_KEY}"]`)!;
    setContent(first);
    await waitForSolid(() => expect(removed.isConnected).toBe(false));
    preview.resolve(previewResponse());
    setContent(first + second);
    await vi.waitFor(() =>
      expect(host.querySelector(`a[data-session-key="${SESSION_KEY}"]`)?.textContent).toBe(
        "Research plan",
      ),
    );
    expect(host.querySelector("a")).toBe(firstLink);
    expect(removed.textContent).toBe(SESSION_KEY);
    expect(removed.classList.contains("markdown-session-link--titled")).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("releases a Markdown target before its lazy registration starts", async ({
    onTestFinished,
  }) => {
    const request = vi.fn();
    const provider = Object.assign(
      document.createElement("openclaw-session-progress-hovercard-provider"),
      { client: { request }, context: sessionContext() },
    );
    const host = provider.appendChild(document.createElement("div"));
    document.body.append(provider);
    onTestFinished(() => provider.remove());
    const markdown = new MarkdownDomReconciler(host, registerSessionTitleTarget);
    markdown.updateHtml(toSanitizedMarkdownHtml(SESSION_KEY, { sessionLinks: true }));
    markdown.dispose();
    await vi.dynamicImportSettled();
    expect(request).not.toHaveBeenCalled();
    expect(host.textContent).toBe("");
  });
});
