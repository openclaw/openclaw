import { EventEmitter } from "node:events";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getFenceHttpCredentials,
  hasFenceHttpCredentials,
  markRelayBrowser,
  setFenceHttpCredentials,
} from "./pw-session-http-auth.js";
import { installNavigationAuthorityFence } from "./pw-session-navigation-fence.js";

type MockSession = EventEmitter & {
  send: ReturnType<typeof vi.fn<(method: string, params?: unknown) => Promise<unknown>>>;
  detach: ReturnType<typeof vi.fn<() => Promise<void>>>;
};

const openPages = new Set<EventEmitter>();

afterEach(() => {
  for (const page of openPages) {
    page.emit("close");
  }
  openPages.clear();
  vi.restoreAllMocks();
});

function createMockSession(
  options: {
    mainFrameId?: string;
    send?: (method: string, params?: unknown) => unknown;
  } = {},
): MockSession {
  const frameId = options.mainFrameId ?? "MAIN_FRAME";
  const send = vi.fn<(method: string, params?: unknown) => Promise<unknown>>(
    async (method, params) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: frameId, url: "about:blank" } } };
      }
      return await options.send?.(method, params);
    },
  );
  const detach = vi.fn<() => Promise<void>>(async () => {});
  return Object.assign(new EventEmitter(), { send, detach });
}

function createMockBrowser(
  openSession: () => Promise<MockSession>,
  getContexts?: () => BrowserContext[],
): Browser {
  return {
    newBrowserCDPSession: openSession,
    ...(getContexts ? { contexts: getContexts } : {}),
  } as unknown as Browser;
}

function createMockContext(browser: Browser | null = null) {
  const sessions = new WeakMap<object, MockSession>();
  const context = {
    browser: () => browser,
    newCDPSession: async (page: object) => {
      const session = sessions.get(page);
      if (!session) {
        throw new Error("Missing mock CDP session");
      }
      return session;
    },
  };
  const createPage = (session: MockSession, options: { isClosed?: () => boolean } = {}) => {
    const page = Object.assign(new EventEmitter(), {
      context: () => context,
      isClosed: options.isClosed ?? (() => false),
    });
    sessions.set(page, session);
    openPages.add(page);
    return page as unknown as Page & EventEmitter;
  };
  return {
    context: context as unknown as BrowserContext,
    createPage,
  };
}

function createChildTargetSession() {
  const childCommands: Array<{ method: string; params?: unknown }> = [];
  let detachOnFetchEnable = false;
  const session = createMockSession({
    send: (method, params) => {
      if (method !== "Target.sendMessageToTarget") {
        return {};
      }
      const { sessionId, message } = params as { sessionId: string; message: string };
      const decoded = JSON.parse(message) as {
        id: number;
        method: string;
        params?: unknown;
      };
      childCommands.push({ method: decoded.method, params: decoded.params });
      if (detachOnFetchEnable && decoded.method === "Fetch.enable") {
        queueMicrotask(() => {
          session.emit("Target.detachedFromTarget", { sessionId });
        });
        return {};
      }
      queueMicrotask(() => {
        session.emit("Target.receivedMessageFromTarget", {
          sessionId,
          message: JSON.stringify({ id: decoded.id, result: {} }),
        });
      });
      return {};
    },
  });
  return {
    session,
    childCommands,
    detachOnNextChildFetchEnable: () => {
      detachOnFetchEnable = true;
    },
  };
}

function createGatedFetchEnableSession(gate: Promise<void>, holdCallNumber: number) {
  let fetchEnableCount = 0;
  const session = createMockSession({
    send: async (method) => {
      if (method === "Fetch.enable") {
        fetchEnableCount += 1;
        if (fetchEnableCount === holdCallNumber) {
          await gate;
        }
      }
      return {};
    },
  });
  return {
    session,
    fetchEnableCount: () => fetchEnableCount,
  };
}

function createFailingFetchEnableSession(message: string) {
  let armed = false;
  const session = createMockSession({
    send: (method) => {
      if (method === "Fetch.enable" && armed) {
        armed = false;
        throw new Error(message);
      }
      return {};
    },
  });
  return {
    session,
    failNextFetchEnable: () => {
      armed = true;
    },
  };
}

function fetchEnableCalls(session: MockSession): unknown[] {
  return session.send.mock.calls
    .filter(([method]) => method === "Fetch.enable")
    .map(([, params]) => params);
}

function authContinueCalls(session: MockSession): unknown[] {
  return session.send.mock.calls
    .filter(([method]) => method === "Fetch.continueWithAuth")
    .map(([, params]) => params);
}

const documentPatterns = [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }];

describe("navigation authority fence HTTP Basic auth", () => {
  it("enables auth before fencing, answers once per origin, and cancels retries", async () => {
    const { context, createPage } = createMockContext();
    const session = createMockSession();
    const page = createPage(session);
    await setFenceHttpCredentials(context, { username: "alice", password: "secret" });

    const dispose = await installNavigationAuthorityFence(page, {}, () => {});
    expect(fetchEnableCalls(session)).toStrictEqual([
      { patterns: documentPatterns, handleAuthRequests: true },
    ]);

    session.emit("Fetch.authRequired", {
      requestId: "req-1",
      frameId: "MAIN_FRAME",
      authChallenge: { source: "Server", origin: "https://app.example" },
    });
    session.emit("Fetch.authRequired", {
      requestId: "req-1",
      frameId: "MAIN_FRAME",
      authChallenge: { source: "Server", origin: "https://app.example" },
    });
    session.emit("Fetch.authRequired", {
      requestId: "req-1",
      frameId: "MAIN_FRAME",
      authChallenge: { source: "Server", origin: "https://redirect.example" },
    });

    await vi.waitFor(() => {
      expect(authContinueCalls(session)).toHaveLength(3);
    });
    expect(authContinueCalls(session)).toStrictEqual([
      {
        requestId: "req-1",
        authChallengeResponse: {
          response: "ProvideCredentials",
          username: "alice",
          password: "secret",
        },
      },
      {
        requestId: "req-1",
        authChallengeResponse: { response: "CancelAuth" },
      },
      {
        requestId: "req-1",
        authChallengeResponse: {
          response: "ProvideCredentials",
          username: "alice",
          password: "secret",
        },
      },
    ]);
    await expect(dispose()).resolves.toBeUndefined();
  });

  it("updates an already-fenced tab when credentials are set and cleared", async () => {
    const { context, createPage } = createMockContext();
    const session = createMockSession();
    const page = createPage(session);

    const dispose = await installNavigationAuthorityFence(page, {}, () => {});
    expect(fetchEnableCalls(session)).toStrictEqual([{ patterns: documentPatterns }]);

    await setFenceHttpCredentials(context, { username: "bob", password: "pw" });
    expect(fetchEnableCalls(session)).toStrictEqual([
      { patterns: documentPatterns },
      { patterns: documentPatterns, handleAuthRequests: true },
    ]);

    session.emit("Fetch.authRequired", {
      requestId: "req-after-set",
      frameId: "MAIN_FRAME",
      authChallenge: { source: "Server", origin: "https://app.example" },
    });
    await vi.waitFor(() => {
      expect(authContinueCalls(session)).toHaveLength(1);
    });
    expect(authContinueCalls(session)).toStrictEqual([
      {
        requestId: "req-after-set",
        authChallengeResponse: {
          response: "ProvideCredentials",
          username: "bob",
          password: "pw",
        },
      },
    ]);

    await setFenceHttpCredentials(context, null);
    expect(fetchEnableCalls(session)).toStrictEqual([
      { patterns: documentPatterns },
      { patterns: documentPatterns, handleAuthRequests: true },
      { patterns: documentPatterns },
    ]);

    session.emit("Fetch.authRequired", {
      requestId: "req-after-clear",
      frameId: "MAIN_FRAME",
      authChallenge: { source: "Server", origin: "https://app.example" },
    });
    await vi.waitFor(() => {
      expect(authContinueCalls(session)).toHaveLength(2);
    });
    expect(authContinueCalls(session)[1]).toStrictEqual({
      requestId: "req-after-clear",
      authChallengeResponse: { response: "Default" },
    });

    await setFenceHttpCredentials(context, { username: "bob", password: "pw2" });
    session.emit("Fetch.authRequired", {
      requestId: "req-after-clear",
      frameId: "MAIN_FRAME",
      authChallenge: { source: "Server", origin: "https://app.example" },
    });
    await vi.waitFor(() => {
      expect(authContinueCalls(session)).toHaveLength(3);
    });
    expect(authContinueCalls(session)[2]).toStrictEqual({
      requestId: "req-after-clear",
      authChallengeResponse: {
        response: "ProvideCredentials",
        username: "bob",
        password: "pw2",
      },
    });
    await expect(dispose()).resolves.toBeUndefined();
  });

  it("defers Proxy challenges with Default without consuming the Server attempt", async () => {
    const { context, createPage } = createMockContext();
    const session = createMockSession();
    const page = createPage(session);
    await setFenceHttpCredentials(context, { username: "alice", password: "secret" });

    const dispose = await installNavigationAuthorityFence(page, {}, () => {});

    session.emit("Fetch.authRequired", {
      requestId: "req-proxy",
      frameId: "MAIN_FRAME",
      authChallenge: { source: "Proxy", origin: "http://proxy.internal:8080" },
    });
    session.emit("Fetch.authRequired", {
      requestId: "req-proxy",
      frameId: "MAIN_FRAME",
      authChallenge: { source: "Server", origin: "https://app.example" },
    });
    session.emit("Fetch.authRequired", {
      requestId: "req-proxy",
      frameId: "MAIN_FRAME",
      authChallenge: { source: "Server", origin: "https://app.example" },
    });

    await vi.waitFor(() => {
      expect(authContinueCalls(session)).toHaveLength(3);
    });
    expect(authContinueCalls(session)).toStrictEqual([
      {
        requestId: "req-proxy",
        authChallengeResponse: { response: "Default" },
      },
      {
        requestId: "req-proxy",
        authChallengeResponse: {
          response: "ProvideCredentials",
          username: "alice",
          password: "secret",
        },
      },
      {
        requestId: "req-proxy",
        authChallengeResponse: { response: "CancelAuth" },
      },
    ]);
    await expect(dispose()).resolves.toBeUndefined();
  });

  it("handles child iframe auth and ignores detached child Fetch.enable errors", async () => {
    const { context, createPage } = createMockContext();
    const { session, childCommands, detachOnNextChildFetchEnable } = createChildTargetSession();
    const page = createPage(session);
    const dispose = await installNavigationAuthorityFence(page, {}, () => {});

    session.emit("Target.attachedToTarget", {
      sessionId: "child-session",
      targetInfo: { type: "iframe", targetId: "CHILD_FRAME", url: "https://child.example/" },
    });
    await vi.waitFor(() => {
      expect(
        childCommands.some((entry) => entry.method === "Runtime.runIfWaitingForDebugger"),
      ).toBe(true);
    });

    await setFenceHttpCredentials(context, { username: "frame-user", password: "frame-pass" });
    expect(
      childCommands.filter((entry) => entry.method === "Fetch.enable").map((entry) => entry.params),
    ).toStrictEqual([
      { patterns: documentPatterns },
      { patterns: documentPatterns, handleAuthRequests: true },
    ]);

    session.emit("Target.receivedMessageFromTarget", {
      sessionId: "child-session",
      message: JSON.stringify({
        method: "Fetch.authRequired",
        params: {
          requestId: "child-req",
          frameId: "CHILD_FRAME",
          authChallenge: { source: "Server", origin: "https://child.example" },
        },
      }),
    });
    await vi.waitFor(() => {
      expect(childCommands.some((entry) => entry.method === "Fetch.continueWithAuth")).toBe(true);
    });
    expect(
      childCommands
        .filter((entry) => entry.method === "Fetch.continueWithAuth")
        .map((entry) => entry.params),
    ).toStrictEqual([
      {
        requestId: "child-req",
        authChallengeResponse: {
          response: "ProvideCredentials",
          username: "frame-user",
          password: "frame-pass",
        },
      },
    ]);

    detachOnNextChildFetchEnable();
    await expect(setFenceHttpCredentials(context, null)).resolves.toBeUndefined();
    expect(hasFenceHttpCredentials(context)).toBe(false);
    await expect(dispose()).resolves.toBeUndefined();
  });

  it("propagates root target Fetch.enable errors and rolls back credentials on set", async () => {
    const { context, createPage } = createMockContext();
    const { session, failNextFetchEnable } = createFailingFetchEnableSession(
      "root fetch enable failed",
    );
    const page = createPage(session);
    await setFenceHttpCredentials(context, { username: "prior", password: "old" });
    const dispose = await installNavigationAuthorityFence(page, {}, () => {});

    failNextFetchEnable();
    await expect(
      setFenceHttpCredentials(context, { username: "next", password: "new" }),
    ).rejects.toThrow("root fetch enable failed");
    expect(getFenceHttpCredentials(context)).toStrictEqual({
      username: "prior",
      password: "old",
    });

    failNextFetchEnable();
    await expect(setFenceHttpCredentials(context, null)).rejects.toThrow(
      "root fetch enable failed",
    );
    expect(hasFenceHttpCredentials(context)).toBe(false);
    expect(getFenceHttpCredentials(context)).toBeUndefined();
    await expect(dispose()).resolves.toBeUndefined();
  });

  it("reconciles backstop auth across startup and isolates distinct contexts", async () => {
    const initialEnableGate = Promise.withResolvers<void>();
    const { session: browserSession } = createGatedFetchEnableSession(initialEnableGate.promise, 1);
    const contextList: BrowserContext[] = [];
    const browser = createMockBrowser(
      async () => browserSession,
      () => contextList,
    );
    const first = createMockContext(browser);
    const second = createMockContext(browser);
    contextList.push(first.context, second.context);

    const sessionA = createMockSession({ mainFrameId: "MAIN_A" });
    const sessionB = createMockSession({ mainFrameId: "MAIN_B" });
    const pageA = first.createPage(sessionA);
    const pageB = second.createPage(sessionB);

    const disposeA = await installNavigationAuthorityFence(pageA, {}, () => {});
    const disposeB = await installNavigationAuthorityFence(pageB, {}, () => {});
    await vi.waitFor(() => {
      expect(fetchEnableCalls(browserSession)).toHaveLength(1);
    });
    expect(fetchEnableCalls(browserSession)[0]).toStrictEqual({ patterns: documentPatterns });

    await setFenceHttpCredentials(first.context, { username: "ctx-a", password: "pw-a" });
    initialEnableGate.resolve();

    await vi.waitFor(() => {
      expect(fetchEnableCalls(browserSession)).toHaveLength(2);
    });
    expect(fetchEnableCalls(browserSession)[1]).toStrictEqual({
      patterns: documentPatterns,
      handleAuthRequests: true,
    });

    sessionA.emit("Page.frameAttached", { frameId: "CHILD_A", parentFrameId: "MAIN_A" });
    sessionB.emit("Page.frameAttached", { frameId: "CHILD_B", parentFrameId: "MAIN_B" });

    browserSession.emit("Fetch.authRequired", {
      requestId: "backstop-a",
      frameId: "CHILD_A",
      authChallenge: { source: "Server", origin: "https://a.example" },
    });
    browserSession.emit("Fetch.authRequired", {
      requestId: "backstop-b",
      frameId: "CHILD_B",
      authChallenge: { source: "Server", origin: "https://b.example" },
    });
    browserSession.emit("Fetch.authRequired", {
      requestId: "backstop-unknown",
      frameId: "UNKNOWN_FRAME",
      authChallenge: { source: "Server", origin: "https://unknown.example" },
    });

    await vi.waitFor(() => {
      expect(authContinueCalls(browserSession)).toHaveLength(3);
    });
    expect(authContinueCalls(browserSession)).toStrictEqual([
      {
        requestId: "backstop-a",
        authChallengeResponse: {
          response: "ProvideCredentials",
          username: "ctx-a",
          password: "pw-a",
        },
      },
      {
        requestId: "backstop-b",
        authChallengeResponse: { response: "Default" },
      },
      {
        requestId: "backstop-unknown",
        authChallengeResponse: { response: "Default" },
      },
    ]);

    await setFenceHttpCredentials(first.context, null);
    await vi.waitFor(() => {
      expect(fetchEnableCalls(browserSession)).toHaveLength(3);
    });
    expect(fetchEnableCalls(browserSession)[2]).toStrictEqual({ patterns: documentPatterns });

    await expect(disposeA()).resolves.toBeUndefined();
    await expect(disposeB()).resolves.toBeUndefined();
  });

  it("stops the backstop and rolls back credentials when backstop auth update fails", async () => {
    const { session: browserSession, failNextFetchEnable } = createFailingFetchEnableSession(
      "backstop auth enable failed",
    );
    const browser = createMockBrowser(async () => browserSession);
    const { context, createPage } = createMockContext(browser);
    const session = createMockSession();
    const page = createPage(session);

    const dispose = await installNavigationAuthorityFence(page, {}, () => {});
    await vi.waitFor(() => {
      expect(fetchEnableCalls(browserSession)).toHaveLength(1);
    });

    failNextFetchEnable();
    await expect(
      setFenceHttpCredentials(context, { username: "alice", password: "secret" }),
    ).rejects.toThrow("backstop auth enable failed");
    expect(browserSession.detach).toHaveBeenCalledOnce();
    expect(hasFenceHttpCredentials(context)).toBe(false);
    expect(fetchEnableCalls(session).at(-1)).toStrictEqual({ patterns: documentPatterns });
    await expect(dispose()).resolves.toBeUndefined();
  });

  it("enables auth on an already-ready backstop when a credentialed tab joins later", async () => {
    const browserSession = createMockSession();
    const browser = createMockBrowser(async () => browserSession);
    const first = createMockContext(browser);
    const second = createMockContext(browser);

    const pageA = first.createPage(createMockSession({ mainFrameId: "MAIN_A" }));
    const disposeA = await installNavigationAuthorityFence(pageA, {}, () => {});
    await vi.waitFor(() => {
      expect(fetchEnableCalls(browserSession)).toStrictEqual([{ patterns: documentPatterns }]);
    });

    await setFenceHttpCredentials(second.context, { username: "late", password: "pw" });
    const pageB = second.createPage(createMockSession({ mainFrameId: "MAIN_B" }));
    const disposeB = await installNavigationAuthorityFence(pageB, {}, () => {});

    expect(fetchEnableCalls(browserSession)).toStrictEqual([
      { patterns: documentPatterns },
      { patterns: documentPatterns, handleAuthRequests: true },
    ]);
    await expect(disposeA()).resolves.toBeUndefined();
    await expect(disposeB()).resolves.toBeUndefined();
  });

  it("shares credentials across browsers marked with the same borrowed relay scope", async () => {
    const relayScope = {};
    const browser1 = {} as Browser;
    const browser2 = {} as Browser;
    markRelayBrowser(browser1, relayScope);
    markRelayBrowser(browser2, relayScope);

    const first = createMockContext(browser1);
    const second = createMockContext(browser2);
    const session2 = createMockSession();
    const page2 = second.createPage(session2);
    const dispose2 = await installNavigationAuthorityFence(page2, {}, () => {});

    await setFenceHttpCredentials(first.context, { username: "relay-user", password: "relay-pw" });
    expect(getFenceHttpCredentials(second.context)).toStrictEqual({
      username: "relay-user",
      password: "relay-pw",
    });
    expect(fetchEnableCalls(session2)).toStrictEqual([
      { patterns: documentPatterns },
      { patterns: documentPatterns, handleAuthRequests: true },
    ]);

    session2.emit("Fetch.authRequired", {
      requestId: "relay-req",
      frameId: "MAIN_FRAME",
      authChallenge: { source: "Server", origin: "https://relay.example" },
    });
    await vi.waitFor(() => {
      expect(authContinueCalls(session2)).toHaveLength(1);
    });
    expect(authContinueCalls(session2)[0]).toStrictEqual({
      requestId: "relay-req",
      authChallengeResponse: {
        response: "ProvideCredentials",
        username: "relay-user",
        password: "relay-pw",
      },
    });

    await setFenceHttpCredentials(first.context, null);
    expect(hasFenceHttpCredentials(second.context)).toBe(false);
    expect(fetchEnableCalls(session2).at(-1)).toStrictEqual({ patterns: documentPatterns });
    await expect(dispose2()).resolves.toBeUndefined();
  });

  it("serializes overlapping credential updates in FIFO order", async () => {
    const firstUpdateGate = Promise.withResolvers<void>();
    const { context, createPage } = createMockContext();
    const { session, fetchEnableCount } = createGatedFetchEnableSession(firstUpdateGate.promise, 2);
    const page = createPage(session);
    const dispose = await installNavigationAuthorityFence(page, {}, () => {});

    const firstSet = setFenceHttpCredentials(context, { username: "first", password: "1" });
    await vi.waitFor(() => {
      expect(fetchEnableCount()).toBe(2);
    });
    const secondSet = setFenceHttpCredentials(context, { username: "second", password: "2" });
    await Promise.resolve();
    expect(fetchEnableCount()).toBe(2);

    firstUpdateGate.resolve();
    await Promise.all([firstSet, secondSet]);
    expect(fetchEnableCount()).toBe(3);
    expect(getFenceHttpCredentials(context)).toStrictEqual({
      username: "second",
      password: "2",
    });
    await expect(dispose()).resolves.toBeUndefined();
  });
});
