/* @vitest-environment jsdom */

import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import type { ApplicationContext } from "../app/context.ts";
import { prepareChatMessageRender } from "../lib/chat/message-display.ts";
import { MarkdownDomReconciler } from "../lib/markdown-dom-reconciler.ts";
import { transcriptMessageSourceKey } from "../pages/chat/chat-thread-item-identity.ts";
import { compileTranscriptSearch } from "../pages/chat/chat-transcript-query.ts";
import {
  reduceChatSessionProjection,
  retireChatPrivateDisplay,
} from "../pages/chat/history-merge.ts";
import {
  cacheChatSessionSnapshot,
  createChatDisplayFacts,
  readChatSessionSnapshot,
  type ChatMessageCache,
} from "../pages/chat/session-message-cache.ts";
import { gatewayHelloForMethods } from "../test-helpers/gateway-methods.ts";
import { renderSolidRef } from "../test-helpers/render-solid-ref.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import { createMarkdownRef } from "./markdown-dom-ref.ts";
import { registerSessionTitleTarget, stampSessionTitleLabel } from "./markdown-link-display.ts";
import { toSanitizedMarkdownHtml } from "./markdown.ts";
import { SessionLinkTitler } from "./session-link-titling.ts";
import "./session-progress-hovercard-registration.ts";
import { SESSION_TITLE_TARGET_SELECTOR } from "./session-progress-hovercard-target.ts";
import type { SessionProgressHovercardProvider } from "./session-progress-hovercard.runtime.tsx";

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

  it("preserves an override of a replayed label before its first lookup", async () => {
    const request = vi.fn().mockResolvedValue({ ok: false });
    const { host, titler } = createTitler([], request);
    host.innerHTML = toSanitizedMarkdownHtml("[Plan](/chat/main/d0effac9)", {
      sessionLinks: true,
    });
    const target = host.querySelector<HTMLAnchorElement>("a.markdown-session-link")!;
    const label = document.createElement("span");
    const anchor = stampSessionTitleLabel(target, label, "Saved plan");
    const onTitle = vi.fn();
    const release = titler.register(anchor, label, { title: "Saved plan", onTitle });
    anchor.classList.remove("markdown-session-link--titled");
    await titler.decorate(anchor);
    expect(label.textContent).toBe("Saved plan");
    request.mockResolvedValue({
      ok: true,
      key: DASHBOARD_KEY,
      agentId: "main",
      displayName: "Restored plan",
    });
    await vi.advanceTimersByTimeAsync(31_000);
    await titler.decorate(anchor);
    expect(label.textContent).toBe("Saved plan");
    expect(anchor.classList.contains("markdown-session-link--titled")).toBe(false);
    expect(onTitle).not.toHaveBeenCalled();
    release();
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
  it.for(["id", "sequence", "send"] as const)(
    "keeps Find aligned with %s-owned labels across replacement, disposal and unload",
    async (identity, { onTestFinished }) => {
      const wallNow = Date.now.bind(Date);
      let elapsed = 0;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => wallNow() + elapsed);
      onTestFinished(() => clock.mockRestore());
      const targets = Array.from({ length: 9 }, (_, index) =>
        row(`Field survey ${index}`, `agent:main:survey-${index}`),
      );
      const rows = [...targets];
      const lateKey = "agent:main:late-survey";
      const source = [
        ...rows.map(({ key }, index) =>
          index % 2 ? `${location.origin}/chat?session=${key}` : key,
        ),
        targets[0]!.key,
        lateKey,
      ].join("\n\n");
      const message = {
        role: identity === "send" ? "user" : "assistant",
        content: source,
        __openclaw:
          identity === "send"
            ? { kind: "pending-send", idempotencyKey: "submission" }
            : identity === "id"
              ? { id: "reference", seq: 1 }
              : { seq: 1 },
      };
      const controls = Array.from({ length: 81 }, (_, index) => ({
        role: "user",
        content: "Travel checklist",
        __openclaw: { id: `control-${index}`, seq: index + 2 },
      }));
      controls[0]!.content = targets[8]!.key;
      const messages = [message, ...controls];
      const state = {
        sessionKey: SESSION_KEY,
        assistantAgentId: "main",
        currentSessionId: "saved",
        chatMessages: [] as unknown[],
      };
      reduceChatSessionProjection(state, { type: "snapshotLoaded", messages });
      const cache: ChatMessageCache = new Map();
      cacheChatSessionSnapshot(cache, state, state, {
        messages,
        sessionId: "saved",
        pagination: { hasMore: false },
      });
      const displayFacts = createChatDisplayFacts(cache, state, state);
      const messageId = identity === "id" ? "reference" : null;
      const sourceKey = transcriptMessageSourceKey(message);
      const display = displayFacts.forRow(messageId, sourceKey)!;
      const provider = Object.assign(
        document.createElement(
          "openclaw-session-progress-hovercard-provider",
        ) as SessionProgressHovercardProvider,
        { context: sessionContext(rows) },
      );
      document.body.append(provider);
      onTestFinished(() => provider.remove());
      const host = provider.appendChild(document.createElement("div"));
      let markdown = new MarkdownDomReconciler(host, (anchor, label) =>
        registerSessionTitleTarget(anchor, label, display),
      );
      onTestFinished(() => markdown.dispose());
      markdown.updateHtml(toSanitizedMarkdownHtml(source, { sessionLinks: true }));
      await waitForSolid(() =>
        expect([...host.querySelectorAll("a")].map((anchor) => anchor.textContent)).toEqual([
          ...[...targets, targets[0]!].map((item) => item.displayName),
          lateKey,
        ]),
      );
      let shownMessage: unknown = message;
      const matches = (query: string, candidate: unknown = shownMessage) =>
        compileTranscriptSearch(query, (key, href, confirm) =>
          provider.readSessionLinkTitle(key, href, confirm),
        ).matches!(candidate, { messages: new Map(), revision: 0, displayFacts });
      expect(matches("Field survey 8")).toBe(true);
      rows.push(row("Visible late lookup", lateKey));
      expect(matches("Visible late lookup")).toBe(true);
      expect([...host.querySelectorAll("a")].at(-1)?.textContent).toBe(lateKey);
      rows.length = 0;
      elapsed += 6 * 60_000;
      expect(matches("Field survey 8")).toBe(true);
      expect(matches("Field survey 8", controls[0])).toBe(false);

      if (identity === "send") {
        markdown.dispose();
        host.remove();
      }
      const replacement = {
        ...message,
        content: [{ type: "text", text: source }],
        __openclaw:
          identity === "send"
            ? { id: "reference", seq: 1, idempotencyKey: "submission" }
            : message.__openclaw,
      };
      reduceChatSessionProjection(state, {
        type: "snapshotLoaded",
        messages: [replacement, ...controls],
      });
      shownMessage = state.chatMessages[0];
      expect(shownMessage).not.toBe(message);
      expect(matches("Field survey 8")).toBe(true);
      if (identity === "send") {
        provider.append(host);
        const receivedDisplay = displayFacts.forRow("reference", sourceKey)!;
        markdown = new MarkdownDomReconciler(host, (anchor, label) =>
          registerSessionTitleTarget(anchor, label, receivedDisplay),
        );
      }
      markdown.updateHtml(
        toSanitizedMarkdownHtml(prepareChatMessageRender(shownMessage).displayMarkdown, {
          sessionLinks: true,
        }),
      );
      expect(matches("Field survey 8")).toBe(true);
      const retained = displayFacts.forRow(messageId, sourceKey)!;
      expect(
        Object.values(retained.read()?.facts?.links ?? {}).filter((link) => link.title),
      ).toHaveLength(9);
      expect(Object.keys(readChatSessionSnapshot(cache, state, state)?.rowDisplay ?? {})).toEqual(
        [],
      );

      retireChatPrivateDisplay(state);
      expect(retained.read()?.facts?.links).toBeUndefined();
      rows.push(...targets);
      provider.context = sessionContext(rows);
      await waitForSolid(() =>
        expect(retained.read()?.facts?.links?.["session:agent:main:survey-8"]?.title).toBe(
          "Field survey 8",
        ),
      );
      rows.length = 0;
      elapsed += 6 * 60_000;
      expect(matches("Field survey 8")).toBe(true);

      rows.push(...targets);
      expect(provider.readSessionLinkTitle(targets[0]!.key, "")).toBe("Field survey 0");
      const links = [...host.querySelectorAll<HTMLAnchorElement>("a.markdown-session-link")];
      links[3]!.querySelector(".session-label")!.textContent = "Updated by the producer";
      links[1]!.classList.remove("markdown-session-link--titled");
      links[2]!.replaceChildren(document.createTextNode("Replacement node"));
      links[targets.length]!.classList.remove("markdown-session-link--titled");
      expect(matches("Field survey 0")).toBe(true);
      expect(matches("Field survey 3")).toBe(false);
      expect(matches("Field survey 1")).toBe(false);
      expect(matches("Field survey 2")).toBe(false);
      rows.length = 0;
      elapsed += 6 * 60_000;
      markdown.dispose();
      host.remove();
      expect(host.isConnected).toBe(false);
      expect(matches("Field survey 8")).toBe(true);
      expect(matches("Field survey 8", controls[0])).toBe(false);
      expect(matches("Field survey 0")).toBe(true);
      expect(matches("Field survey 3")).toBe(false);
      expect(matches("Field survey 1")).toBe(false);
      expect(matches("survey-8")).toBe(true);
      expect(prepareChatMessageRender(shownMessage).displayMarkdown).toBe(source);
      rows.push(row("Late survey", lateKey));
      expect(matches("Late survey")).toBe(true);
      rows.length = 0;
      elapsed += 6 * 60_000;
      expect(matches("Late survey")).toBe(true);

      rows.push(
        ...targets.map((target) =>
          target.key === targets[8]!.key ? row("Renamed survey", target.key) : target,
        ),
      );
      expect(matches("Renamed survey")).toBe(true);
      expect(matches("Field survey 8")).toBe(false);
      expect(matches("Field survey 1")).toBe(false);
      rows.length = 0;
      elapsed += 6 * 60_000;
      expect(matches("Renamed survey")).toBe(true);
      expect(matches("Field survey 8")).toBe(false);
      rows.push(row(undefined, targets[8]!.key));
      expect(matches("Renamed survey")).toBe(false);
      rows.length = 0;
      elapsed += 6 * 60_000;
      expect(matches("Renamed survey")).toBe(false);
      expect(matches("Field survey 8")).toBe(false);
      rows.push(row("Restored survey", targets[8]!.key));
      expect(matches("Restored survey")).toBe(true);
      retireChatPrivateDisplay(state);
      expect(retained.read()?.facts?.links).toBeUndefined();
      reduceChatSessionProjection(state, { type: "sessionReset" });
      expect(retained.read()).toBeUndefined();
      retained.write({ links: { "session:agent:main:survey-8": { title: "Late reply" } } });
      expect(retained.read()).toBeUndefined();
    },
  );

  it.for(["none", "detached", "text", "marker", "node"] as const)(
    "withdraws a resolved URL without reviving an overridden producer (%s)",
    async (override, { onTestFinished }) => {
      const detached = override === "detached";
      const overridden = override !== "none" && !detached;
      const wallNow = Date.now.bind(Date);
      let elapsed = 0;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => wallNow() + elapsed);
      onTestFinished(() => clock.mockRestore());
      const href = "/chat/main/d0effac9?view=details#latest";
      const source = `[Plan](${href})`;
      const publicSource = `[Plan](https://chat.example${href})`;
      const messages = ["earlier", "visible", "direct"].map((id, index) => ({
        role: "assistant",
        content: index === 0 ? publicSource : index === 1 ? source : DASHBOARD_KEY,
        __openclaw: { id, seq: index + 1 },
      }));
      const state = {
        sessionKey: SESSION_KEY,
        assistantAgentId: "main",
        currentSessionId: "saved",
        chatMessages: [] as unknown[],
      };
      reduceChatSessionProjection(state, { type: "snapshotLoaded", messages });
      const facts = createChatDisplayFacts(new Map(), state, state);
      let resolution: "available" | "unavailable" | "missing" = "available";
      const missing = Promise.withResolvers<{ ok: false }>();
      const request = vi.fn(async (method: string) => {
        if (method === "controlUi.sessionPreview") {
          return previewResponse({ sessionKey: DASHBOARD_KEY });
        }
        if (resolution === "unavailable") {
          throw new Error("Temporary transport failure");
        }
        return resolution === "available"
          ? { ok: true, key: DASHBOARD_KEY, agentId: "main", displayName: "Research plan" }
          : missing.promise;
      });
      const context = sessionContext([], "https://chat.example");
      const listeners = new Set<Parameters<typeof context.sessions.subscribe>[0]>();
      context.sessions.subscribe = (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      };
      const provider = Object.assign(
        document.createElement(
          "openclaw-session-progress-hovercard-provider",
        ) as SessionProgressHovercardProvider,
        { context, client: { request } as unknown as GatewayBrowserClient },
      );
      document.body.append(provider);
      onTestFinished(() => provider.remove());
      const parts = messages.map((message) => {
        const host = provider.appendChild(document.createElement("div"));
        const display = facts.forRow(message.__openclaw.id)!;
        const markdown = new MarkdownDomReconciler(host, (anchor, label) =>
          registerSessionTitleTarget(anchor, label, display),
        );
        onTestFinished(() => markdown.dispose());
        markdown.updateHtml(toSanitizedMarkdownHtml(message.content, { sessionLinks: true }));
        return { host, markdown, display };
      });
      await waitForSolid(() =>
        expect(parts.map(({ host }) => host.textContent)).toEqual([
          "Research plan",
          "Research plan",
          "Research plan",
        ]),
      );
      const matches = (query: string, index = 0) =>
        compileTranscriptSearch(query, (key, url, confirm) =>
          provider.readSessionLinkTitle(key, url, confirm),
        ).matches!(messages[index], { messages: new Map(), revision: 0, displayFacts: facts });
      parts[0]!.markdown.dispose();
      parts[0]!.host.remove();
      parts[2]!.markdown.dispose();
      parts[2]!.host.remove();
      resolution = "unavailable";
      elapsed += 6 * 60_000;
      const initialRequests = request.mock.calls.length;
      for (const listener of listeners) {
        listener(context.sessions.state);
      }
      await waitForSolid(() => expect(request.mock.calls.length).toBeGreaterThan(initialRequests));
      expect(parts[1]!.host.textContent).toBe("Research plan");
      expect(matches("Research plan")).toBe(true);
      if (overridden) {
        const anchor = parts[1]!.host.querySelector("a")!;
        if (override === "marker") {
          anchor.classList.remove("markdown-session-link--titled");
        } else if (override === "node") {
          anchor.replaceChildren(document.createTextNode("Producer caption"));
        } else {
          anchor.querySelector(".session-label")!.textContent = "Producer caption";
        }
        expect(matches("Research plan", 1)).toBe(false);
      }
      resolution = "missing";
      elapsed += 31_000;
      const beforeMissing = request.mock.calls.length;
      for (const listener of listeners) {
        listener(context.sessions.state);
      }
      await waitForSolid(() => expect(request.mock.calls.length).toBeGreaterThan(beforeMissing));
      if (detached) {
        parts[1]!.markdown.dispose();
        parts[1]!.host.remove();
        expect(matches("Research plan", 1)).toBe(true);
      }
      missing.resolve({ ok: false });
      if (detached) {
        await waitForSolid(() => {
          const row = parts[1]!.display.read();
          expect(row).toBeDefined();
          expect(Object.values(row?.facts?.links ?? {}).some((link) => link.title)).toBe(false);
        });
      }
      await waitForSolid(() => expect(provider.readSessionLinkTitle("", href)).toBeNull());
      expect(parts[1]!.host.textContent).toBe(
        override === "marker" || detached
          ? "Research plan"
          : overridden
            ? "Producer caption"
            : DASHBOARD_KEY,
      );
      const link = parts[1]!.host.querySelector("a")!;
      expectAttributes(link, { href, "data-session-key": null });
      elapsed += 6 * 60_000;
      expect(matches("Research plan")).toBe(false);
      expect(matches("Research plan", 2)).toBe(true);
      expect(matches("d0effac9")).toBe(true);
      expect(messages[0]!.content).toBe(publicSource);
      resolution = "available";
      const restoredHost = provider.appendChild(document.createElement("div"));
      const restoredDisplay = facts.forRow(messages[0]!.__openclaw.id)!;
      const restored = new MarkdownDomReconciler(restoredHost, (anchor, label) =>
        registerSessionTitleTarget(anchor, label, restoredDisplay),
      );
      onTestFinished(() => restored.dispose());
      restored.updateHtml(toSanitizedMarkdownHtml(publicSource, { sessionLinks: true }));
      await waitForSolid(() => expect(restoredHost.textContent).toBe("Research plan"));
      expect(parts[1]!.host.textContent).toBe(
        override === "marker" || !overridden ? "Research plan" : "Producer caption",
      );
      expect(matches("Research plan", 1)).toBe(!overridden);
      parts[1]!.markdown.dispose();
      parts[1]!.host.remove();
      restored.dispose();
      restoredHost.remove();
      elapsed += 6 * 60_000;
      expect(matches("Research plan")).toBe(true);
      expect(matches("Research plan", 1)).toBe(!overridden);
    },
  );

  it.for([false, true])(
    "refreshes detached aliases without reviving producer overrides (%s)",
    async (overridden, { onTestFinished }) => {
      const wallNow = Date.now.bind(Date);
      let elapsed = 0;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => wallNow() + elapsed);
      onTestFinished(() => clock.mockRestore());
      const bareKey = "agent:MAIN:research";
      const messages = [
        `[Plan](${location.origin}/chat?session=${SESSION_KEY})`,
        bareKey,
        bareKey,
      ].map((content, index) => ({
        role: "assistant",
        content,
        __openclaw: { id: `alias-${index}`, seq: index + 1 },
      }));
      const state = {
        sessionKey: SESSION_KEY,
        assistantAgentId: "main",
        currentSessionId: "saved",
        chatMessages: [] as unknown[],
      };
      reduceChatSessionProjection(state, { type: "snapshotLoaded", messages });
      const cache: ChatMessageCache = new Map();
      cacheChatSessionSnapshot(cache, state, state, {
        messages,
        sessionId: "saved",
        pagination: { hasMore: false },
        rowDisplay: {
          "alias-2": { links: { [`session:${bareKey}`]: { title: "Research plan" } } },
        },
      });
      const facts = createChatDisplayFacts(cache, state, state);
      const rows = overridden ? [row("Research plan")] : [];
      const context = sessionContext(rows);
      const listeners = new Set<Parameters<typeof context.sessions.subscribe>[0]>();
      context.sessions.subscribe = (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      };
      const provider = Object.assign(
        document.createElement(
          "openclaw-session-progress-hovercard-provider",
        ) as SessionProgressHovercardProvider,
        { context },
      );
      document.body.append(provider);
      onTestFinished(() => provider.remove());
      const parts = messages.slice(0, 2).map((message) => {
        const host = provider.appendChild(document.createElement("div"));
        const display = facts.forRow(message.__openclaw.id)!;
        const markdown = new MarkdownDomReconciler(host, (anchor, label) =>
          registerSessionTitleTarget(anchor, label, display),
        );
        onTestFinished(() => markdown.dispose());
        markdown.updateHtml(toSanitizedMarkdownHtml(message.content, { sessionLinks: true }));
        return { host, markdown };
      });
      await waitForSolid(() =>
        expect(parts.map(({ host }) => host.textContent)).toEqual([
          overridden ? "Research plan" : "Plan",
          overridden ? "Research plan" : bareKey,
        ]),
      );
      const matches = (query: string, index = 0) =>
        compileTranscriptSearch(query, (key, href, confirm) =>
          provider.readSessionLinkTitle(key, href, confirm),
        ).matches!(messages[index], { messages: new Map(), revision: 0, displayFacts: facts });
      if (overridden) {
        parts[0]!.host.querySelector(".session-label")!.textContent = "Producer caption";
        expect(matches("Research plan")).toBe(false);
      }
      parts[0]!.markdown.dispose();
      parts[0]!.host.remove();
      if (!overridden) {
        rows.push(row("Research plan"));
        for (const listener of listeners) {
          listener(context.sessions.state);
        }
        await waitForSolid(() => expect(parts[1]!.host.textContent).toBe("Research plan"));
        expect(matches("Research plan")).toBe(true);
      }
      for (const title of ["Renamed plan", undefined, "Restored plan"]) {
        rows.splice(0, rows.length, row(title));
        for (const listener of listeners) {
          listener(context.sessions.state);
        }
        await waitForSolid(() => expect(parts[1]!.host.textContent).toBe(title ?? bareKey));
        rows.length = 0;
        elapsed += 6 * 60_000;
        if (title === "Renamed plan") {
          const savedHost = provider.appendChild(document.createElement("div"));
          const savedDisplay = facts.forRow("alias-2")!;
          const saved = new MarkdownDomReconciler(savedHost, (anchor, label) =>
            registerSessionTitleTarget(anchor, label, savedDisplay),
          );
          onTestFinished(() => saved.dispose());
          saved.updateHtml(toSanitizedMarkdownHtml(bareKey, { sessionLinks: true }));
          await waitForSolid(() => expect(savedHost.textContent).toBe("Research plan"));
          saved.dispose();
          savedHost.remove();
          rows.push(row(title));
          for (const listener of listeners) {
            listener(context.sessions.state);
          }
          await waitForSolid(() => expect(parts[1]!.host.textContent).toBe(title));
          rows.length = 0;
          elapsed += 6 * 60_000;
          expect(matches("Renamed plan", 2)).toBe(true);
          expect(matches("Research plan", 2)).toBe(false);
        }
        expect(matches("Research plan")).toBe(false);
        if (title) {
          expect(matches(title)).toBe(!overridden);
        } else {
          expect(matches("Renamed plan")).toBe(false);
        }
      }
      context.sessions.state.resultCached = true;
      for (const cachedTitle of ["Older cached plan", undefined]) {
        rows.splice(0, rows.length, row(cachedTitle));
        for (const listener of listeners) {
          listener(context.sessions.state);
        }
        await waitForSolid(() => expect(parts[1]!.host.textContent).toBe("Restored plan"));
        expect(matches("Restored plan")).toBe(!overridden);
        expect(matches("Older cached plan")).toBe(false);
      }
      context.sessions.state.resultCached = false;
      parts[1]!.markdown.dispose();
      parts[1]!.host.remove();
      rows.splice(0, rows.length, row("Find-only plan"));
      const confirmationVisits = new Map<object, number>();
      const countedFacts: typeof facts = {
        forRow(id, sourceKey) {
          const display = facts.forRow(id, sourceKey);
          return (
            display && {
              ...display,
              confirmSessionLinks(confirmation, confirm) {
                display.confirmSessionLinks?.(confirmation, (link) => {
                  confirmationVisits.set(link, (confirmationVisits.get(link) ?? 0) + 1);
                  confirm(link);
                });
              },
            }
          );
        },
      };
      const query = compileTranscriptSearch("Find-only plan", (key, href, confirm) =>
        provider.readSessionLinkTitle(key, href, confirm),
      );
      const recovery = { messages: new Map(), revision: 0, displayFacts: countedFacts };
      expect(query.matches!(messages[1], recovery)).toBe(true);
      expect(query.matches!(messages[2], recovery)).toBe(true);
      expect(Math.max(0, ...confirmationVisits.values())).toBeLessThanOrEqual(1);
      rows.length = 0;
      elapsed += 6 * 60_000;
      expect(matches("Find-only plan")).toBe(!overridden);
      expect(matches("Restored plan")).toBe(false);
    },
  );

  it("retires a released duplicate when the current title is withdrawn", async ({
    onTestFinished,
  }) => {
    const message = {
      role: "assistant",
      content: `${SESSION_KEY} ${SESSION_KEY}`,
      __openclaw: { id: "duplicates", seq: 1 },
    };
    const state = {
      sessionKey: SESSION_KEY,
      assistantAgentId: "main",
      currentSessionId: "saved",
      chatMessages: [] as unknown[],
    };
    reduceChatSessionProjection(state, { type: "snapshotLoaded", messages: [message] });
    const cache: ChatMessageCache = new Map();
    cacheChatSessionSnapshot(cache, state, state, {
      messages: [message],
      sessionId: "saved",
      pagination: { hasMore: false },
    });
    const facts = createChatDisplayFacts(cache, state, state);
    const display = facts.forRow("duplicates")!;
    const rows = [row("Research plan")];
    const context = sessionContext(rows);
    const listeners = new Set<Parameters<typeof context.sessions.subscribe>[0]>();
    context.sessions.subscribe = (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    const provider = Object.assign(
      document.createElement(
        "openclaw-session-progress-hovercard-provider",
      ) as SessionProgressHovercardProvider,
      { context },
    );
    document.body.append(provider);
    onTestFinished(() => provider.remove());
    const parts = [0, 1].map(() => {
      const host = provider.appendChild(document.createElement("div"));
      const markdown = new MarkdownDomReconciler(host, (anchor, label) =>
        registerSessionTitleTarget(anchor, label, display),
      );
      onTestFinished(() => markdown.dispose());
      markdown.updateHtml(toSanitizedMarkdownHtml(SESSION_KEY, { sessionLinks: true }));
      return { host, markdown };
    });
    await waitForSolid(() =>
      expect(parts.map(({ host }) => host.textContent)).toEqual(["Research plan", "Research plan"]),
    );
    const query = compileTranscriptSearch("Research plan", (key, href, confirm) =>
      provider.readSessionLinkTitle(key, href, confirm),
    );
    const matches = () =>
      query.matches!(message, { messages: new Map(), revision: 0, displayFacts: facts });
    parts[0]!.markdown.dispose();
    parts[0]!.host.remove();
    expect(matches()).toBe(true);
    rows[0] = row();
    for (const listener of listeners) {
      listener(context.sessions.state);
    }
    await waitForSolid(() => expect(parts[1]!.host.textContent).toBe(SESSION_KEY));
    expect(matches()).toBe(false);
    parts[1]!.markdown.dispose();
    parts[1]!.host.remove();
    expect(matches()).toBe(false);
  });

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
