import { EventEmitter } from "node:events";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createSubsystemLogger } from "openclaw/plugin-sdk/logging-core";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import type { Browser, BrowserContext, CDPSession, Page } from "playwright-core";
import { resolveBrowserNavigationTimeoutMs } from "./act-policy.js";
import { isRetiredFetchInterceptionError } from "./cdp-fetch-interception.js";
import {
  assertBrowserNavigationAllowed,
  type BrowserNavigationPolicyOptions,
} from "./navigation-guard.js";
import * as httpAuth from "./pw-session-http-auth.js";
import { createStandingNavigationPolicy } from "./pw-session-navigation-standing.js";

type Command = Parameters<CDPSession["send"]>[0];
type CommandParameters = Parameters<CDPSession["send"]>[1];
type ProtocolMessage = {
  id?: number;
  method?: string;
  params?: object;
  error?: { message: string };
  result?: unknown;
};
type AttachedTarget = {
  sessionId: string;
  targetInfo: { type: string; targetId: string; url: string };
};

type NavigationTargetSession = {
  events: EventEmitter;
  parent?: NavigationTargetSession;
  frameId?: string;
  send: (method: Command, params?: CommandParameters) => Promise<unknown>;
};

type PendingCommand = {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
};

type PausedRequest = {
  requestId: string;
  networkId?: string;
  frameId?: string;
  resourceType: string;
  request: { url: string; headers: Record<string, string> };
};
type NetworkRequest = { requestId: string; type?: string; frameId?: string };
type TargetState = {
  documents: Map<string, string | undefined>;
  finishedDocuments: Set<string>;
  transferredFrames: Set<string>;
  removeListeners: () => void;
};

export type NavigationDocumentRoute = {
  continue: () => Promise<void>;
  fallback: () => Promise<void>;
  abort: () => Promise<void>;
  preserve: () => Promise<void>;
};
export type NavigationDocumentRequest = {
  url: () => string;
  isTopLevel: () => boolean;
};
export type NavigationAuthorityFenceDisposeOptions = {
  stopLoading?: boolean;
};

async function settleInterception(
  target: NavigationTargetSession,
  method: "Fetch.continueRequest" | "Fetch.failRequest",
  params: { requestId: string; errorReason?: "Failed" | "Aborted" | "BlockedByClient" },
): Promise<void> {
  try {
    await target.send(method, params);
  } catch (error) {
    if (!isRetiredFetchInterceptionError(error)) {
      throw error;
    }
  }
}

type NavigationDocumentHandler = (
  route: NavigationDocumentRoute,
  request: NavigationDocumentRequest,
) => Promise<void>;

type Invocation = {
  policy: BrowserNavigationPolicyOptions;
  handleDocument?: NavigationDocumentHandler;
  inFlight: Set<Promise<void>>;
  isOpen: () => boolean;
  fail: (error: unknown) => void;
  assertTargetCurrent: () => void;
};

const tabFences = new WeakMap<Page, ReturnType<typeof createTabFence>>();

type BackstopTab = {
  context: BrowserContext;
  getBrowserContextId: () => Promise<string | undefined>;
  hasFrame: (frameId: string) => boolean;
  owns: (frameId: string) => boolean;
  intercept: (event: PausedRequest) => void;
  attach: (session: CDPSession) => void;
};
type Backstop = {
  tabs: Set<BackstopTab>;
  handled: Set<string>;
  session?: CDPSession;
  stopped: boolean;
  ready: boolean;
  authEnabled: boolean;
  starting?: ReturnType<typeof createDeferred<void>>;
  startingWaiters: number;
  cleanup?: () => void;
};
const backstops = new WeakMap<Browser, Backstop>();
const MAX_HANDLED_KEYS = 256;
const BACKSTOP_START_TIMEOUT_MS = 2_000;
const log = createSubsystemLogger("browser").child("navigation");
let backstopIssueLogged = false;

const handledKey = (event: PausedRequest) => `${event.frameId ?? ""} ${event.request.url}`;

const docPattern = { urlPattern: "*", resourceType: "Document", requestStage: "Request" } as const;
const docFetchEnable = (auth: boolean) => ({
  patterns: [docPattern],
  ...(auth ? { handleAuthRequests: true as const } : {}),
});
async function readTargetContextId(session: CDPSession, targetId?: string) {
  const res = await session
    .send("Target.getTargetInfo", targetId ? { targetId } : undefined)
    .catch(() => undefined);
  const id = res?.targetInfo?.browserContextId;
  return typeof id === "string" && id ? id : undefined;
}
async function resolveBackstopContext(session: CDPSession, tabs: BackstopTab[], frameId: string) {
  const targetBcId = await readTargetContextId(session, frameId);
  if (!targetBcId) {
    return undefined;
  }
  const bcIds = await Promise.all(tabs.map((tab) => tab.getBrowserContextId()));
  const matched = new Set<BrowserContext>();
  for (const [i, tab] of tabs.entries()) {
    const allowedBc = httpAuth.getAllowedBrowserContextId(tab.context);
    if ((!allowedBc || allowedBc === targetBcId) && bcIds[i] === targetBcId) {
      matched.add(tab.context);
    }
  }
  return matched.size === 1 ? matched.values().next().value : undefined;
}
const backstopHasCredentials = (bs: Backstop) =>
  [...bs.tabs].some((tab) => httpAuth.hasFenceHttpCredentials(tab.context));
function backstopAuthContext(bs: Backstop, frameId?: string) {
  const tabs = frameId ? [...bs.tabs] : [];
  const known = frameId ? tabs.find((tab) => tab.hasFrame(frameId)) : undefined;
  return known
    ? known.context
    : frameId && !bs.stopped && bs.session && backstopHasCredentials(bs)
      ? resolveBackstopContext(bs.session, tabs, frameId)
      : undefined;
}

function reportBackstopIssue(error: unknown) {
  if (backstopIssueLogged) {
    return;
  }
  backstopIssueLogged = true;
  if (String(error).includes("wasn't found")) {
    log.debug("Browser-level document interception is unavailable; tab interception applies.");
  } else {
    log.warn(
      `Browser-level document interception failed; tab interception applies: ${String(error)}`,
    );
  }
}

function teardownBackstop(backstop: Backstop) {
  backstop.stopped = true;
  backstop.ready = false;
  backstop.cleanup?.();
  backstop.cleanup = undefined;
  backstop.starting?.resolve();
  backstop.starting = undefined;
}
function stopBackstop(backstop: Backstop, error: unknown) {
  if (backstop.stopped) {
    return;
  }
  teardownBackstop(backstop);
  void backstop.session?.detach().catch(() => {});
  reportBackstopIssue(error);
}
async function syncBackstopAuth(browser: Browser): Promise<void> {
  let backstop = backstops.get(browser);
  while (backstop && !backstop.stopped && !backstop.ready && backstop.starting) {
    backstop.startingWaiters += 1;
    try {
      await backstop.starting.promise;
    } finally {
      backstop.startingWaiters -= 1;
    }
    backstop = backstops.get(browser);
  }
  if (!backstop || backstop.stopped || !backstop.ready || !backstop.session) {
    return;
  }
  const active = backstop;
  await httpAuth.enqueue(active, async () => {
    const desired = backstopHasCredentials(active);
    if (!active.stopped && active.ready && active.session && active.authEnabled !== desired) {
      await active.session.send("Fetch.enable", docFetchEnable(desired));
      if (!active.stopped) {
        active.authEnabled = desired;
      }
    }
  });
}

async function startBackstop(browser: Browser, backstop: Backstop) {
  backstop.starting = createDeferred<void>();
  const timer = setTimeout(() => {
    stopBackstop(backstop, new Error("Browser-level document interception did not start in time"));
  }, BACKSTOP_START_TIMEOUT_MS);
  try {
    let session: CDPSession;
    try {
      session = await browser.newBrowserCDPSession();
    } catch (error) {
      if (!backstop.stopped) {
        backstops.delete(browser);
      }
      stopBackstop(backstop, error);
      return;
    }
    if (backstop.stopped) {
      void session.detach().catch(() => {});
      return;
    }
    backstop.session = session;
    const onClose = () => {
      if (!backstop.stopped) {
        if (backstop.ready && backstops.get(browser) === backstop) {
          backstops.delete(browser);
        }
        teardownBackstop(backstop);
      }
    };
    const stopAuth = httpAuth.answer((f) => backstopAuthContext(backstop, f), {
      events: session,
      send: session.send.bind(session),
    });
    session.on("close", onClose);
    backstop.cleanup = () => {
      stopAuth();
      session.off("close", onClose);
    };
    session.on("Fetch.requestPaused", (event: PausedRequest) => {
      try {
        const frameId = event.frameId;
        const tab =
          !backstop.handled.delete(handledKey(event)) && frameId
            ? [...backstop.tabs].find((candidate) => candidate.owns(frameId))
            : undefined;
        if (tab) {
          tab.intercept(event);
          return;
        }
      } catch (error) {
        reportBackstopIssue(error);
      }
      void session
        .send("Fetch.continueRequest", { requestId: event.requestId })
        .catch((error: unknown) => {
          if (!isRetiredFetchInterceptionError(error)) {
            reportBackstopIssue(error);
          }
        });
    });
    for (const tab of backstop.tabs) {
      tab.attach(session);
    }
    let handleAuthRequests = backstop.startingWaiters === 0 && backstopHasCredentials(backstop);
    let authEnableFallback = false;
    try {
      await session.send("Fetch.enable", docFetchEnable(handleAuthRequests));
    } catch (error) {
      if (!handleAuthRequests || backstop.stopped) {
        throw error;
      }
      authEnableFallback = true;
      handleAuthRequests = false;
      await session.send("Fetch.enable", docFetchEnable(false));
    }
    if (backstop.stopped) {
      return;
    }
    backstop.authEnabled = handleAuthRequests;
    backstop.ready = true;
    if (
      !authEnableFallback &&
      backstop.startingWaiters === 0 &&
      backstop.authEnabled !== backstopHasCredentials(backstop)
    ) {
      void syncBackstopAuth(browser).catch(() => {});
    }
  } catch (error) {
    stopBackstop(backstop, error);
  } finally {
    clearTimeout(timer);
    backstop.starting?.resolve();
    backstop.starting = undefined;
  }
}

function joinBackstop(browser: Browser, tab: BackstopTab) {
  let backstop = backstops.get(browser);
  if (!backstop) {
    backstop = {
      tabs: new Set(),
      handled: new Set(),
      stopped: false,
      ready: false,
      authEnabled: false,
      startingWaiters: 0,
    };
    backstops.set(browser, backstop);
    void startBackstop(browser, backstop);
  }
  const joined = backstop;
  joined.tabs.add(tab);
  if (joined.session && !joined.stopped) {
    tab.attach(joined.session);
  }
  return {
    handled: joined.handled,
    leave: () => {
      joined.tabs.delete(tab);
      if (joined.tabs.size === 0 && !joined.stopped) {
        teardownBackstop(joined);
        if (backstops.get(browser) === joined) {
          backstops.delete(browser);
        }
        void joined.session?.detach().catch(() => {});
      } else if (joined.ready && !joined.stopped) {
        void syncBackstopAuth(browser).catch(() => {});
      }
    },
  };
}

function createTabFence(page: Page, session: CDPSession) {
  const context = page.context();
  const browser = context.browser?.() ?? null;
  let mainFrameId: string | undefined;
  const states = new Map<NavigationTargetSession, TargetState>();
  const invocations = new Set<Invocation>();
  let released: Promise<unknown> = Promise.resolve();
  let stateChanged = createDeferred<void>();
  const standing = createStandingNavigationPolicy();
  const notify = () => {
    stateChanged.resolve();
    stateChanged = createDeferred<void>();
  };
  const fail = (error: unknown) => {
    for (const invocation of invocations) {
      invocation.fail(error);
    }
  };
  const continueRequest = (target: NavigationTargetSession, event: PausedRequest) => {
    if (backstop && backstopTarget && target !== backstopTarget) {
      backstop.handled.add(handledKey(event));
      for (const key of backstop.handled) {
        if (backstop.handled.size <= MAX_HANDLED_KEYS) {
          break;
        }
        backstop.handled.delete(key);
      }
    }
    return settleInterception(target, "Fetch.continueRequest", { requestId: event.requestId });
  };
  const enforceStanding = async (target: NavigationTargetSession, event: PausedRequest) => {
    const errorReason = await standing.denial({
      url: event.request.url,
      headers: event.request.headers,
      frameId: event.frameId ?? (target.parent ? target.frameId : mainFrameId),
      mainFrameId,
    });
    const settled = errorReason
      ? settleInterception(target, "Fetch.failRequest", { requestId: event.requestId, errorReason })
      : continueRequest(target, event);
    await settled.catch(() => {});
  };
  const interceptDocuments = (target: NavigationTargetSession) =>
    target.send("Fetch.enable", docFetchEnable(httpAuth.hasFenceHttpCredentials(context)));
  let claimStarts = new Map<NavigationTargetSession, Promise<unknown>>();
  const start = (target: NavigationTargetSession) => {
    const starting =
      claimStarts.get(target) ??
      target.send("Network.enable").catch((error: unknown) => {
        if (states.has(target)) {
          throw error;
        }
      });
    claimStarts.set(target, starting);
    return starting;
  };
  const initialize = async (target: NavigationTargetSession) => {
    const documents = new Map<string, string | undefined>();
    const finishedDocuments = new Set<string>();
    const transferredFrames = new Set<string>();
    const started = (event: NetworkRequest) => {
      if (
        invocations.size > 0 &&
        event.type === "Document" &&
        !finishedDocuments.has(event.requestId) &&
        !(event.frameId && transferredFrames.has(event.frameId))
      ) {
        documents.set(event.requestId, event.frameId);
        notify();
      }
    };
    const finished = (event: { requestId: string }) => {
      if (documents.delete(event.requestId)) {
        finishedDocuments.add(event.requestId);
        notify();
      }
    };
    const committed = (event: { frame: { id: string } }) => {
      for (const [requestId, frameId] of documents) {
        if (frameId === event.frame.id) {
          documents.delete(requestId);
          finishedDocuments.add(requestId);
        }
      }
      notify();
    };
    const handle = async (event: PausedRequest, claims: Invocation[]): Promise<void> => {
      const [invocation, ...later] = claims;
      if (!invocation) {
        await continueRequest(target, event);
        return;
      }
      const { policy, handleDocument } = invocation;
      try {
        if (invocation.isOpen()) {
          if (handleDocument) {
            const isTopLevel = !target.parent && (!event.frameId || event.frameId === mainFrameId);
            const finishInterceptedDocument = () => {
              const interceptedFrameId =
                event.frameId ?? (target.parent ? target.frameId : mainFrameId);
              const requestIds = new Set(
                [event.networkId, event.requestId].filter((requestId): requestId is string =>
                  Boolean(requestId),
                ),
              );
              for (const [requestId, frameId] of documents) {
                if (
                  requestIds.has(requestId) ||
                  (interceptedFrameId && frameId === interceptedFrameId)
                ) {
                  documents.delete(requestId);
                  finishedDocuments.add(requestId);
                }
              }
              for (const requestId of requestIds) {
                finishedDocuments.add(requestId);
              }
              notify();
            };
            const resume = async () => {
              invocation.assertTargetCurrent();
              await handle(event, later);
            };
            await handleDocument(
              {
                continue: resume,
                fallback: resume,
                abort: async () => {
                  await settleInterception(target, "Fetch.failRequest", {
                    requestId: event.requestId,
                    errorReason: "Failed",
                  });
                  finishInterceptedDocument();
                },
                preserve: async () => {
                  await settleInterception(target, "Fetch.failRequest", {
                    requestId: event.requestId,
                    errorReason: "Aborted",
                  });
                  finishInterceptedDocument();
                },
              },
              {
                url: () => event.request.url,
                isTopLevel: () => isTopLevel,
              },
            );
            return;
          }
          if (event.resourceType === "Document") {
            await assertBrowserNavigationAllowed({ url: event.request.url, ...policy });
          }
          if (!states.has(target)) {
            return;
          }
          if (invocation.isOpen()) {
            policy.assertNavigationCurrent?.();
            await handle(event, later);
            return;
          }
        }
      } catch (error) {
        if (!states.has(target)) {
          return;
        }
        invocation.fail(error);
      }
      if (!states.has(target)) {
        return;
      }
      await settleInterception(target, "Fetch.failRequest", {
        requestId: event.requestId,
        errorReason: "Aborted",
      }).catch((error: unknown) => {
        if (states.has(target)) {
          invocation.fail(error);
        }
      });
    };
    const listener = (event: PausedRequest) => {
      if (event.networkId) {
        started({ requestId: event.networkId, type: event.resourceType, frameId: event.frameId });
      }
      const claims = [...invocations];
      const operation = (
        claims.length > 0 ? handle(event, claims) : enforceStanding(target, event)
      ).catch(() => {});
      for (const invocation of claims) {
        invocation.inFlight.add(operation);
      }
      void operation.then(() => {
        for (const invocation of claims) {
          invocation.inFlight.delete(operation);
        }
        notify();
      });
    };
    const unobserveFrames = standing.observe(target.events);
    const stopAuth = target === backstopTarget ? undefined : httpAuth.answer(() => context, target);
    const state: TargetState = {
      documents,
      finishedDocuments,
      transferredFrames,
      removeListeners: () => {
        target.events.off("Fetch.requestPaused", listener);
        target.events.off("Network.requestWillBeSent", started);
        target.events.off("Network.loadingFinished", finished);
        target.events.off("Network.loadingFailed", finished);
        target.events.off("Page.frameNavigated", committed);
        stopAuth?.();
        unobserveFrames();
      },
    };
    states.set(target, state);
    target.events.on("Fetch.requestPaused", listener);
    target.events.on("Network.requestWillBeSent", started);
    target.events.on("Network.loadingFinished", finished);
    target.events.on("Network.loadingFailed", finished);
    target.events.on("Page.frameNavigated", committed);
    if (target.parent && target.frameId) {
      const parent = states.get(target.parent);
      parent?.transferredFrames.add(target.frameId);
      for (const [requestId, frameId] of parent?.documents ?? []) {
        if (frameId === target.frameId) {
          parent?.documents.delete(requestId);
          parent?.finishedDocuments.add(requestId);
        }
      }
    }
    notify();
    if (target === backstopTarget) {
      return;
    }
    await target.send("Page.enable");
    if (invocations.size > 0) {
      await start(target);
    }
    await interceptDocuments(target);
  };
  const detachedTarget = (target: NavigationTargetSession) => {
    states.get(target)?.removeListeners();
    states.delete(target);
    if (target.parent && target.frameId) {
      states.get(target.parent)?.transferredFrames.delete(target.frameId);
    } else if (!page.isClosed()) {
      retire();
      fail(new Error("Browser navigation authority target detached"));
    }
    notify();
  };
  const initialization = new Set<Promise<void>>();
  const removers = new Set<() => void>();
  const rootEvents = new EventEmitter();
  const rootTarget: NavigationTargetSession = {
    events: rootEvents,
    send: session.send.bind(session),
  };
  let backstopTarget: NavigationTargetSession | undefined;
  removers.add(
    httpAuth.onChange(context, async () => {
      const updates = [
        ...[...states.keys()]
          .filter((t) => t !== backstopTarget)
          .map((t) =>
            interceptDocuments(t).catch((e: unknown) => {
              if (t.parent ? states.has(t) : !page.isClosed()) {
                throw e;
              }
            }),
          ),
        ...(browser ? [syncBackstopAuth(browser)] : []),
      ];
      httpAuth.throwIfRejected(
        await Promise.allSettled(updates),
        "Failed to update browser navigation auth interception",
      );
    }),
  );
  for (const method of [
    "Network.requestWillBeSent",
    "Network.loadingFinished",
    "Network.loadingFailed",
    "Fetch.requestPaused",
    "Fetch.authRequired",
    "Page.frameAttached",
    "Page.frameNavigated",
    "Page.frameRequestedNavigation",
    "Page.frameDetached",
    "Target.attachedToTarget",
    "Target.receivedMessageFromTarget",
    "Target.detachedFromTarget",
  ] as const) {
    const forward = (params: object) => rootEvents.emit(method, params);
    session.on(method, forward);
    removers.add(() => session.off(method, forward));
  }
  const rootClosed = () => {
    rootEvents.emit("navigationDetached");
    detachedTarget(rootTarget);
  };
  session.on("close", rootClosed);
  removers.add(() => session.off("close", rootClosed));

  const prepare = async (target: NavigationTargetSession, child = false) => {
    const children = new Map<
      string,
      { target: NavigationTargetSession; reject: (error: unknown) => void }
    >();
    const attached = (event: AttachedTarget) => {
      const events = new EventEmitter();
      const pending = new Map<number, PendingCommand>();
      let nextId = 0;
      let detached = false;
      const reject = (error: unknown) => {
        if (detached) {
          return;
        }
        detached = true;
        for (const callback of pending.values()) {
          callback.reject(error);
        }
        pending.clear();
        events.emit("navigationDetached");
        detachedTarget(attachedSession);
      };
      events.on("protocol", (message: ProtocolMessage) => {
        if (message.id === undefined) {
          return;
        }
        const callback = pending.get(message.id);
        if (!callback) {
          return;
        }
        pending.delete(message.id);
        if (message.error) {
          callback.reject(new Error(message.error.message));
        } else {
          callback.resolve(message.result);
        }
      });
      const attachedSession: NavigationTargetSession = {
        events,
        parent: target,
        frameId: event.targetInfo.targetId,
        send: (method, params) => {
          if (detached) {
            return Promise.reject(new Error("Navigation frame target detached"));
          }
          const id = ++nextId;
          const result = new Promise<unknown>((resolve, rejectCommand) => {
            pending.set(id, { resolve, reject: rejectCommand });
          });
          void target
            .send("Target.sendMessageToTarget", {
              sessionId: event.sessionId,
              message: JSON.stringify({ id, method, params }),
            })
            .catch((error: unknown) => {
              pending.get(id)?.reject(error);
              pending.delete(id);
            });
          return result;
        },
      };
      children.set(event.sessionId, { target: attachedSession, reject });
      standing.frameCommitted(event.targetInfo.targetId, event.targetInfo.url);
      const operation = prepare(attachedSession, true).catch((error: unknown) => {
        if (!detached) {
          fail(error);
        }
      });
      initialization.add(operation);
      notify();
      void operation.then(() => {
        initialization.delete(operation);
        notify();
      });
    };
    const received = (event: { sessionId: string; message: string }) => {
      const childSession = children.get(event.sessionId);
      if (!childSession) {
        return;
      }
      try {
        const decoded: unknown = JSON.parse(event.message);
        if (!isRecord(decoded)) {
          throw new Error("Invalid navigation target protocol message");
        }
        const message: ProtocolMessage = {
          id: typeof decoded.id === "number" ? decoded.id : undefined,
          method: typeof decoded.method === "string" ? decoded.method : undefined,
          params: isRecord(decoded.params) ? decoded.params : undefined,
          result: decoded.result,
          error: isRecord(decoded.error)
            ? {
                message:
                  typeof decoded.error.message === "string"
                    ? decoded.error.message
                    : "Navigation target command failed",
              }
            : undefined,
        };
        childSession.target.events.emit("protocol", message);
        if (message.method) {
          childSession.target.events.emit(message.method, message.params);
        }
      } catch (error) {
        fail(error);
      }
    };
    const detached = (event: { sessionId: string }) => {
      const childSession = children.get(event.sessionId);
      if (!childSession) {
        return;
      }
      children.delete(event.sessionId);
      childSession.reject(new Error("Navigation frame target detached"));
    };
    const closeChildren = () => {
      removers.delete(remove);
      for (const childSession of children.values()) {
        childSession.reject(new Error("Navigation frame ancestor detached"));
      }
      children.clear();
    };
    target.events.on("navigationDetached", closeChildren);
    target.events.on("Target.attachedToTarget", attached);
    target.events.on("Target.receivedMessageFromTarget", received);
    target.events.on("Target.detachedFromTarget", detached);
    const remove = () => {
      target.events.off("navigationDetached", closeChildren);
      target.events.off("Target.attachedToTarget", attached);
      target.events.off("Target.receivedMessageFromTarget", received);
      target.events.off("Target.detachedFromTarget", detached);
      for (const childSession of children.values()) {
        childSession.reject(new Error("Navigation authority fence ended"));
      }
    };
    removers.add(remove);
    await initialize(target);
    await target.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: false,
      filter: [{ type: "iframe" }, { exclude: true }],
    });
    if (child) {
      await target.send("Runtime.runIfWaitingForDebugger");
    }
  };
  const ready = (async () => {
    const tree = await session.send("Page.getFrameTree");
    mainFrameId = tree.frameTree.frame.id;
    standing.seed(tree.frameTree);
    await prepare(rootTarget);
    if (browser && backstops.get(browser)?.ready) {
      await syncBackstopAuth(browser).catch(() => {});
    }
  })();
  const closed = () => {
    for (const state of states.values()) {
      state.documents.clear();
    }
    retire();
    notify();
  };
  page.on("close", closed);
  let browserContextId: Promise<string | undefined> | undefined;
  const backstopTab: BackstopTab = {
    context,
    getBrowserContextId: () => (browserContextId ??= readTargetContextId(session)),
    hasFrame: (frameId) => standing.hasFrame(frameId),
    owns: (frameId) => frameId !== mainFrameId && standing.hasFrame(frameId),
    intercept: ({ requestId, frameId, resourceType, request }) => {
      backstopTarget?.events.emit("Fetch.requestPaused", {
        requestId,
        frameId,
        resourceType,
        request,
      } satisfies PausedRequest);
    },
    attach: (browserSession) => {
      backstopTarget = {
        events: new EventEmitter(),
        parent: rootTarget,
        send: browserSession.send.bind(browserSession),
      };
      void initialize(backstopTarget);
    },
  };
  const backstop = browser ? joinBackstop(browser, backstopTab) : undefined;
  const retire = () => {
    backstop?.leave();
    tabFences.delete(page);
    for (const state of states.values()) {
      state.removeListeners();
    }
    for (const remove of removers) {
      remove();
    }
    removers.clear();
    states.clear();
    page.off("close", closed);
    void session.detach().catch(() => {});
  };
  ready.catch(retire);
  return {
    session,
    states,
    initialization,
    invocations,
    standing,
    ready,
    notify,
    changed: () => stateChanged.promise,
    untilReleased: async () => {
      await raceWithTimeout(released, resolveBrowserNavigationTimeoutMs(), () => {
        throw new Error("Browser navigation interception was not released in time");
      });
    },
    claim: () =>
      Promise.all([...states.keys()].filter((target) => target !== backstopTarget).map(start)),
    release: () => {
      claimStarts = new Map();
      released = Promise.allSettled(
        [...states.keys()]
          .filter((target) => target !== backstopTarget)
          .map((target) => target.send("Network.disable")),
      ).then(() => {
        for (const state of states.values()) {
          state.documents.clear();
          state.finishedDocuments.clear();
        }
      });
      return released;
    },
  };
}

export async function installNavigationAuthorityFence(
  page: Page,
  policy: BrowserNavigationPolicyOptions,
  onError: (error: unknown) => void,
  handleDocument?: NavigationDocumentHandler,
): Promise<(options?: NavigationAuthorityFenceDisposeOptions) => Promise<unknown>> {
  const assertCurrent = policy.assertNavigationCurrent ?? (() => {});
  let tab = tabFences.get(page);
  if (!tab) {
    const session = await page.context().newCDPSession(page);
    tab = tabFences.get(page);
    if (tab) {
      void session.detach().catch(() => {});
    } else {
      tab = createTabFence(page, session);
      tabFences.set(page, tab);
    }
  }
  const { session, states, initialization, invocations, notify } = tab;
  const inFlight = new Set<Promise<void>>();
  let closing = false;
  let failed = false;
  const fail = (error: unknown) => {
    failed = true;
    onError(error);
    notify();
  };
  const assertTargetCurrent = () => {
    assertCurrent();
    if (closing || failed) {
      throw new Error("Browser navigation authority fence is no longer admitting targets");
    }
  };
  const invocation: Invocation = {
    policy,
    handleDocument,
    inFlight,
    isOpen: () => !closing && !failed,
    fail,
    assertTargetCurrent,
  };
  invocations.add(invocation);
  tab.standing.set(policy);
  const dispose = async (options: NavigationAuthorityFenceDisposeOptions = {}) => {
    const deadline = createDeferred<never>();
    const timer = setTimeout(() => {
      deadline.reject(new Error("Browser navigation did not settle before authority cleanup"));
    }, resolveBrowserNavigationTimeoutMs());
    const bounded = <T>(operation: Promise<T>) => Promise.race([operation, deadline.promise]);
    const checkCurrent = () => {
      try {
        assertCurrent();
      } catch (error) {
        fail(error);
      }
    };
    const stopLoading = async () => {
      if (!page.isClosed()) {
        await bounded(session.send("Page.stopLoading"));
        for (const state of states.values()) {
          state.documents.clear();
        }
        notify();
      }
    };
    const drain = async () => {
      while (!page.isClosed() && (inFlight.size > 0 || initialization.size > 0)) {
        await bounded(Promise.allSettled([...inFlight, ...initialization]));
      }
    };
    try {
      checkCurrent();
      await bounded(session.send("Runtime.evaluate", { expression: "void 0" }));
      let loadingSettled = false;
      for (;;) {
        const changed = tab.changed();
        if (!loadingSettled && options.stopLoading) {
          await stopLoading();
          loadingSettled = true;
        }
        const activeDocuments = [...states.values()].some((state) => state.documents.size > 0);
        if (
          failed ||
          page.isClosed() ||
          (!activeDocuments && inFlight.size === 0 && initialization.size === 0)
        ) {
          break;
        }
        await bounded(changed);
      }
      closing = true;
      checkCurrent();
      if (failed) {
        await stopLoading();
      }
      await drain();
      checkCurrent();
      if (failed) {
        await stopLoading();
        await drain();
      }
      invocations.delete(invocation);
      notify();
      if (invocations.size === 0) {
        await bounded(tab.release());
      }
      return undefined;
    } catch (error) {
      closing = true;
      if (page.isClosed()) {
        invocations.delete(invocation);
        notify();
        return undefined;
      }
      fail(error);
      for (const state of states.values()) {
        state.documents.clear();
      }
      notify();
      return error;
    } finally {
      clearTimeout(timer);
    }
  };
  let started = false;
  try {
    await tab.ready;
    await tab.untilReleased();
    started = true;
    await tab.claim();
    while (initialization.size > 0) {
      await Promise.all(initialization);
    }
    assertTargetCurrent();
  } catch (error) {
    fail(error);
    if (started) {
      await dispose();
    } else {
      invocations.delete(invocation);
      notify();
    }
    throw error;
  }
  return dispose;
}
