import { EventEmitter } from "node:events";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createSubsystemLogger } from "openclaw/plugin-sdk/logging-core";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import type { Browser, CDPSession, Page } from "playwright-core";
import { resolveBrowserNavigationTimeoutMs } from "./act-policy.js";
import { isRetiredFetchInterceptionError } from "./cdp-fetch-interception.js";
import {
  assertBrowserNavigationAllowed,
  type BrowserNavigationPolicyOptions,
} from "./navigation-guard.js";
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

// Per-target interception cannot see every iframe document: a sandboxed srcdoc frame can
// navigate before its own target is attached. One browser-level session catches such requests
// and hands them to the owning tab fence, which decides and settles them exactly like requests
// from its own targets. Requests the tab fence already continued pass straight through; main
// frames and frames outside fenced tabs are never decided here. The session is released when
// the last fenced tab retires, and the next fenced tab starts a fresh one.
type BackstopTab = {
  owns: (frameId: string) => boolean;
  intercept: (event: PausedRequest) => void;
};
type Backstop = {
  tabs: Set<BackstopTab>;
  handled: Set<string>;
  send: NavigationTargetSession["send"];
  released: boolean;
  release: () => void;
};
const backstops = new WeakMap<Browser, Promise<Backstop | undefined>>();
const MAX_HANDLED_KEYS = 256;
const log = createSubsystemLogger("browser").child("navigation");
let backstopIssueLogged = false;

const handledKey = (event: PausedRequest) => `${event.frameId ?? ""} ${event.request.url}`;

function reportBackstopIssue(error: unknown) {
  if (backstopIssueLogged) {
    return;
  }
  backstopIssueLogged = true;
  // Browsers reached through the extension relay expose no browser-level Fetch domain.
  if (String(error).includes("wasn't found")) {
    log.debug("Browser-level document interception is unavailable; tab interception applies.");
  } else {
    log.warn(
      `Browser-level document interception failed; tab interception applies: ${String(error)}`,
    );
  }
}

// The backstop is optional and shared by every tab on the Browser, so its startup must never
// make a tab action slower than tab interception alone: startup gets a short fixed deadline
// (Fetch.enable normally answers in milliseconds), and a tab waits for it at most half of its
// caller's timeout. On expiry the session is detached and the connection keeps tab interception
// only, so later tabs do not wait again; a new connection tries again. Only an error while
// creating the browser-level session is retried by the next fenced tab.
const BACKSTOP_START_TIMEOUT_MS = 2_000;
type BackstopAttempt = { expired: boolean; retry: boolean; session?: CDPSession };

function startBackstop(browser: Browser): Promise<Backstop | undefined> {
  const attempt: BackstopAttempt = { expired: false, retry: false };
  const started: Promise<Backstop | undefined> = raceWithTimeout(
    openBackstop(browser, attempt),
    BACKSTOP_START_TIMEOUT_MS,
    () => {
      attempt.expired = true;
      void attempt.session?.detach().catch(() => {});
      reportBackstopIssue(new Error("Browser-level document interception did not start in time"));
      return undefined;
    },
  ).then((backstop) => {
    if (!backstop && attempt.retry && backstops.get(browser) === started) {
      backstops.delete(browser);
    }
    return backstop;
  });
  return started;
}

async function openBackstop(
  browser: Browser,
  attempt: BackstopAttempt,
): Promise<Backstop | undefined> {
  let session: CDPSession;
  try {
    session = await browser.newBrowserCDPSession();
  } catch (error) {
    attempt.retry = true;
    reportBackstopIssue(error);
    return undefined;
  }
  if (attempt.expired) {
    void session.detach().catch(() => {});
    return undefined;
  }
  attempt.session = session;
  const backstop: Backstop = {
    tabs: new Set(),
    handled: new Set(),
    send: session.send.bind(session),
    released: false,
    release: () => {
      backstop.released = true;
      backstops.delete(browser);
      void session.detach().catch(() => {});
    },
  };
  const route = (event: PausedRequest) => {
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
  };
  try {
    session.on("Fetch.requestPaused", route);
    await session.send("Fetch.enable", {
      patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }],
    });
    return attempt.expired ? undefined : backstop;
  } catch (error) {
    void session.detach().catch(() => {});
    reportBackstopIssue(error);
    return undefined;
  }
}

function createTabFence(page: Page, session: CDPSession, backstop: Backstop | undefined) {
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
  // The browser-level session pauses a request again after this fence continues it; the marker
  // lets that second pause pass without a second decision.
  const continueRequest = (target: NavigationTargetSession, event: PausedRequest) => {
    if (backstop && target !== backstopTarget) {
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
    target.send("Fetch.enable", {
      patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }],
    });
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
        unobserveFrames();
      },
    };
    states.set(target, state);
    target.events.on("Fetch.requestPaused", listener);
    target.events.on("Network.requestWillBeSent", started);
    target.events.on("Network.loadingFinished", finished);
    target.events.on("Network.loadingFailed", finished);
    target.events.on("Page.frameNavigated", committed);
    const unobserveFrames = standing.observe(target.events);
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
  // Settles browser-level requests through the same handling as this tab's own targets. It has
  // no CDP domains of its own, so it never joins Network claims.
  const backstopTarget: NavigationTargetSession | undefined = backstop && {
    events: new EventEmitter(),
    parent: rootTarget,
    send: backstop.send,
  };
  for (const method of [
    "Network.requestWillBeSent",
    "Network.loadingFinished",
    "Network.loadingFailed",
    "Fetch.requestPaused",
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
  })();
  const closed = () => {
    for (const state of states.values()) {
      state.documents.clear();
    }
    retire();
    notify();
  };
  page.on("close", closed);
  const backstopTab: BackstopTab = {
    owns: (frameId) => frameId !== mainFrameId && standing.hasFrame(frameId),
    // Without Network events on this target, a network id would leave a document that never
    // finishes and stall cleanup; settlement is tracked through the invocation instead.
    intercept: ({ requestId, frameId, resourceType, request }) => {
      backstopTarget?.events.emit("Fetch.requestPaused", {
        requestId,
        frameId,
        resourceType,
        request,
      } satisfies PausedRequest);
    },
  };
  if (backstopTarget) {
    void initialize(backstopTarget);
    backstop?.tabs.add(backstopTab);
  }
  const retire = () => {
    backstop?.tabs.delete(backstopTab);
    if (backstop?.tabs.size === 0 && !backstop.released) {
      backstop.release();
    }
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
  callerTimeoutMs?: number,
): Promise<(options?: NavigationAuthorityFenceDisposeOptions) => Promise<unknown>> {
  const assertCurrent = policy.assertNavigationCurrent ?? (() => {});
  let tab = tabFences.get(page);
  if (!tab) {
    // Attach to the page first: a page that closes during setup must not leave a browser-level
    // session behind with no tab to release it.
    const session = await page.context().newCDPSession(page);
    const browser = page.context().browser();
    let backstop = browser ? backstops.get(browser) : undefined;
    if (browser && !backstop) {
      backstop = startBackstop(browser);
      backstops.set(browser, backstop);
    }
    const waitMs = Math.min(BACKSTOP_START_TIMEOUT_MS, (callerTimeoutMs ?? Infinity) / 2);
    const starting = backstop;
    const started =
      starting &&
      (await raceWithTimeout(starting, waitMs, () => {
        // A startup that finishes after this tab stopped waiting must not stay with no tab.
        void starting.then((late) => {
          if (late && late.tabs.size === 0 && !late.released) {
            late.release();
          }
        });
        return undefined;
      }));
    tab = tabFences.get(page);
    if (tab) {
      void session.detach().catch(() => {});
    } else {
      // A tab that starts while the last other fenced tab retires keeps only tab interception.
      tab = createTabFence(page, session, started?.released ? undefined : started);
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
