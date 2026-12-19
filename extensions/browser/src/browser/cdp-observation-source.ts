import { AsyncLocalStorage } from "node:async_hooks";
import { asOptionalRecord, readStringField } from "openclaw/plugin-sdk/string-coerce-runtime";
import { MAX_NETWORK_REQUESTS, type BrowserObservationSource } from "./pw-session-contracts.js";

type ObservationKind = "console" | "error" | "dialog" | "request" | "response";
type ObservationContext = {
  kind: ObservationKind;
  source?: BrowserObservationSource;
  responseSource?: BrowserObservationSource;
  /** Current origins of a dialog's frame and each ancestor up to the top frame, when all are known. */
  frameOrigins?: readonly string[];
};
const observationContext = new AsyncLocalStorage<ObservationContext | undefined>();

export function runWithBrowserObservationSource<T>(
  context: ObservationContext | undefined,
  run: () => T,
): T {
  return observationContext.run(context, run);
}

export function currentBrowserObservationSource(kind: ObservationKind) {
  const context = observationContext.getStore();
  return context?.kind === kind
    ? context.source
    : kind === "response"
      ? context?.responseSource
      : undefined;
}

export function currentBrowserDialogFrameOrigins(): readonly string[] | undefined {
  const context = observationContext.getStore();
  return context?.kind === "dialog" ? context.frameOrigins : undefined;
}

function networkOrigin(url: string | undefined): string | undefined {
  const parsed = url ? URL.parse(url) : null;
  return parsed?.protocol === "http:" || parsed?.protocol === "https:" ? parsed.origin : undefined;
}

function withOrigin(
  source: BrowserObservationSource | undefined,
  origin: string | undefined,
): BrowserObservationSource | undefined {
  return source && origin && !source.includes(origin) ? [...source, origin] : source;
}

type FrameSource = {
  parentId?: string;
  loaderId?: string;
  origin?: string;
  source?: BrowserObservationSource;
};
type PageSources = {
  targetId: string;
  mainFrameId: string;
  source?: BrowserObservationSource;
  frames: Map<string, FrameSource>;
  loaders: Map<string, BrowserObservationSource | undefined>;
  requests: Map<string, BrowserObservationSource | undefined>;
};
type SessionSources = {
  page: PageSources;
  parent?: string;
  worker: boolean;
  workerSource?: BrowserObservationSource;
  contexts: Map<number, BrowserObservationSource | undefined>;
};

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_NETWORK_REQUESTS) {
    const oldest = map.keys().next();
    if (!oldest.done) {
      map.delete(oldest.value);
    }
  }
}

function frameOriginChain(page: PageSources, frameId: string | undefined): string[] | undefined {
  const origins: string[] = [];
  for (let id = frameId; id && origins.length <= page.frames.size;) {
    const frame = page.frames.get(id);
    if (!frame?.origin) {
      return undefined;
    }
    origins.push(frame.origin);
    if (!frame.parentId) {
      return id === page.mainFrameId ? origins : undefined;
    }
    id = frame.parentId;
  }
  return undefined;
}

export function createCdpObservationSources() {
  const pages = new Map<string, PageSources>();
  const sessions = new Map<string, SessionSources>();
  const detach = (id: string) => {
    const session = sessions.get(id);
    if (!session) {
      return;
    }
    sessions.delete(id);
    if (!session.parent) {
      pages.delete(session.page.targetId);
    }
    for (const [childId, child] of sessions) {
      if (child.parent === id) {
        detach(childId);
      }
    }
  };
  const recordFrame = (session: SessionSources, frame: Record<string, unknown>) => {
    const id = readStringField(frame, "id");
    if (!id) {
      return;
    }
    const page = session.page;
    const parentId = readStringField(frame, "parentId");
    const loaderId = readStringField(frame, "loaderId");
    const origin =
      networkOrigin(readStringField(frame, "securityOrigin")) ??
      networkOrigin(readStringField(frame, "url"));
    const main = !session.parent && !parentId;
    const previous = page.frames.get(id);
    const inherited = parentId ? page.frames.get(parentId)?.source : session.workerSource;
    const opaqueMainSource = !previous
      ? page.source
      : loaderId && previous.loaderId === loaderId
        ? previous.source
        : undefined;
    const source =
      loaderId && page.loaders.has(loaderId)
        ? withOrigin(page.loaders.get(loaderId), origin)
        : main
          ? origin
            ? [origin]
            : opaqueMainSource
          : origin
            ? withOrigin(page.source, origin)
            : inherited;
    if (main) {
      page.mainFrameId = id;
      page.source = source;
    }
    page.frames.set(id, { parentId, loaderId, origin, source });
    if (loaderId) {
      remember(page.loaders, loaderId, source);
    }
  };
  const recordFrameTree = (session: SessionSources, tree: Record<string, unknown>) => {
    const frame = asOptionalRecord(tree.frame);
    if (frame) {
      recordFrame(session, frame);
    }
    if (Array.isArray(tree.childFrames)) {
      for (const child of tree.childFrames) {
        const childTree = asOptionalRecord(child);
        if (childTree) {
          recordFrameTree(session, childTree);
        }
      }
    }
  };
  return {
    receive(message: Record<string, unknown>): ObservationContext | undefined {
      const method = readStringField(message, "method");
      const params = asOptionalRecord(message.params);
      const sessionId = readStringField(message, "sessionId");
      if (method === "Target.attachedToTarget" && params) {
        const id = readStringField(params, "sessionId");
        const info = asOptionalRecord(params.targetInfo);
        const targetId = readStringField(info, "targetId");
        if (!id || !targetId) {
          return undefined;
        }
        if (info?.type === "page" && !pages.has(targetId)) {
          const url = readStringField(info, "url");
          const origin = networkOrigin(url);
          const openerId = readStringField(info, "openerId");
          const openerFrameId = readStringField(info, "openerFrameId");
          const opener = openerId ? pages.get(openerId) : undefined;
          const source = origin
            ? [origin]
            : openerId
              ? openerFrameId
                ? opener?.frames.get(openerFrameId)?.source
                : undefined
              : url === "about:blank"
                ? ["about:blank"]
                : undefined;
          const page: PageSources = {
            targetId,
            mainFrameId: targetId,
            source,
            frames: new Map(),
            loaders: new Map(),
            requests: new Map(),
          };
          pages.set(targetId, page);
          sessions.set(id, { page, worker: false, contexts: new Map() });
        } else if ((info?.type === "iframe" || info?.type === "worker") && sessionId) {
          const parent = sessions.get(sessionId);
          if (parent) {
            const frameId = readStringField(info, "parentFrameId");
            sessions.set(id, {
              page: parent.page,
              parent: sessionId,
              worker: info.type === "worker",
              workerSource: parent.worker
                ? parent.workerSource
                : frameId
                  ? parent.page.frames.get(frameId)?.source
                  : undefined,
              contexts: new Map(),
            });
          }
        }
        return undefined;
      }
      if (method === "Target.detachedFromTarget" && params) {
        const id = readStringField(params, "sessionId");
        if (id) {
          detach(id);
        }
        return undefined;
      }
      const session = sessionId ? sessions.get(sessionId) : undefined;
      if (!session) {
        return undefined;
      }
      const page = session.page;
      const frameTree = asOptionalRecord(asOptionalRecord(message.result)?.frameTree);
      if (frameTree) {
        recordFrameTree(session, frameTree);
      }
      if (!params) {
        return undefined;
      }
      if (method === "Page.frameNavigated") {
        const frame = asOptionalRecord(params.frame);
        if (frame) {
          recordFrame(session, frame);
        }
      } else if (method === "Page.frameDetached") {
        const id = readStringField(params, "frameId");
        if (id) {
          if (id === page.mainFrameId) {
            page.source = undefined;
          }
          const remove = (frameId: string) => {
            page.frames.delete(frameId);
            for (const [childId, child] of page.frames) {
              if (child.parentId === frameId) {
                remove(childId);
              }
            }
          };
          remove(id);
        }
      } else if (method === "Runtime.executionContextCreated") {
        const context = asOptionalRecord(params.context);
        const id = context?.id;
        if (typeof id === "number") {
          const frameId = readStringField(asOptionalRecord(context?.auxData), "frameId");
          const origin = networkOrigin(readStringField(context, "origin"));
          const source = withOrigin(
            session.worker
              ? session.workerSource
              : frameId === page.mainFrameId
                ? page.source
                : frameId
                  ? page.frames.get(frameId)?.source
                  : undefined,
            origin,
          );
          session.contexts.set(id, source);
        }
      } else if (method === "Runtime.executionContextDestroyed") {
        if (typeof params.executionContextId === "number") {
          session.contexts.delete(params.executionContextId);
        }
      } else if (method === "Runtime.executionContextsCleared") {
        session.contexts.clear();
      } else if (method === "Runtime.consoleAPICalled") {
        return {
          kind: "console",
          source:
            typeof params.executionContextId === "number"
              ? session.contexts.get(params.executionContextId)
              : undefined,
        };
      } else if (method === "Runtime.exceptionThrown") {
        const id = asOptionalRecord(params.exceptionDetails)?.executionContextId;
        return {
          kind: "error",
          source: typeof id === "number" ? session.contexts.get(id) : undefined,
        };
      } else if (method === "Page.javascriptDialogOpening") {
        const frameId = readStringField(params, "frameId");
        const source = frameId ? page.frames.get(frameId)?.source : undefined;
        const frameOrigins = session.parent ? undefined : frameOriginChain(page, frameId);
        return {
          kind: "dialog",
          source: withOrigin(source, networkOrigin(readStringField(params, "url"))),
          ...(frameOrigins ? { frameOrigins } : {}),
        };
      } else if (method === "Network.requestWillBeSent") {
        const loaderId = readStringField(params, "loaderId");
        const frameId = readStringField(params, "frameId");
        const requestId = readStringField(params, "requestId");
        const requestKey = requestId ? `${sessionId}:${requestId}` : undefined;
        const responseSource =
          params.redirectResponse && requestKey ? page.requests.get(requestKey) : undefined;
        let source: BrowserObservationSource | undefined;
        if (params.type === "Document") {
          const origin = networkOrigin(readStringField(asOptionalRecord(params.request), "url"));
          source = origin
            ? frameId === page.mainFrameId
              ? [origin]
              : withOrigin(page.source, origin)
            : undefined;
          if (params.redirectResponse) {
            source = requestKey ? withOrigin(page.requests.get(requestKey), origin) : undefined;
          }
          if (loaderId) {
            remember(page.loaders, loaderId, source);
          }
        } else if (session.worker) {
          source = session.workerSource;
        } else if (loaderId) {
          source = page.loaders.get(loaderId);
        }
        if (requestKey) {
          const previous = page.requests.get(requestKey);
          const logSource = page.requests.has(requestKey)
            ? previous && source
              ? [...new Set([...previous, ...source])]
              : undefined
            : source;
          remember(page.requests, requestKey, logSource);
        }
        return { kind: "request", source, ...(params.redirectResponse ? { responseSource } : {}) };
      } else if (method === "Network.responseReceived") {
        const requestId = readStringField(params, "requestId");
        return {
          kind: "response",
          source: requestId ? page.requests.get(`${sessionId}:${requestId}`) : undefined,
        };
      } else if (method === "Log.entryAdded") {
        const requestId = readStringField(asOptionalRecord(params.entry), "networkRequestId");
        return {
          kind: "console",
          source: requestId ? page.requests.get(`${sessionId}:${requestId}`) : undefined,
        };
      }
      return undefined;
    },
    clear(): void {
      sessions.clear();
      pages.clear();
    },
  };
}
