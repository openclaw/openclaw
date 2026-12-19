import { describe, expect, it } from "vitest";
import {
  createCdpObservationSources,
  currentBrowserObservationSource,
  runWithBrowserObservationSource,
} from "./cdp-observation-source.js";

const denied = "http://127.0.0.1:8080";
const allowed = "https://93.184.215.14";

function fixture() {
  const sources = createCdpObservationSources();
  const event = (method: string, params: Record<string, unknown>, sessionId = "page-session") =>
    sources.receive({ method, params, sessionId });
  const attach = (id: string, type: string, info: Record<string, unknown> = {}, parent?: string) =>
    event(
      "Target.attachedToTarget",
      {
        sessionId: id,
        targetInfo: { targetId: id === "page-session" ? "page" : id, type, ...info },
      },
      parent,
    );
  const frame = (id: string, loaderId: string, url: string, parentId?: string) =>
    event("Page.frameNavigated", { frame: { id, loaderId, url, parentId } });
  const context = (id: number, frameId: string, origin: string, sessionId?: string) =>
    event(
      "Runtime.executionContextCreated",
      { context: { id, origin, auxData: { frameId } } },
      sessionId,
    );
  const request = (requestId: string, loaderId: string, sessionId?: string, extra = {}) =>
    event(
      "Network.requestWillBeSent",
      {
        requestId,
        loaderId,
        frameId: "page",
        type: "Fetch",
        documentURL: "about:blank",
        request: { url: `${denied}/api`, method: "GET" },
        ...extra,
      },
      sessionId,
    );
  attach("page-session", "page", { url: `${denied}/document` });
  return { sources, event, attach, frame, context, request };
}

describe("retained browser observation sources", () => {
  it("attributes late responses and redirect responses to their producing request", () => {
    const { event, frame, request } = fixture();
    frame("page", "old", `${denied}/document`);
    request("late", "old");
    frame("page", "new", `${allowed}/next`);
    const late = event("Network.responseReceived", { requestId: "late" });
    expect(
      runWithBrowserObservationSource(late, () => currentBrowserObservationSource("response")),
    ).toEqual([denied]);
    request("redirect", "first", undefined, {
      type: "Document",
      request: { url: `${denied}/first` },
    });
    const next = request("redirect", "second", undefined, {
      type: "Document",
      request: { url: `${allowed}/next` },
      redirectResponse: { status: 302 },
    });
    expect(
      runWithBrowserObservationSource(next, () => currentBrowserObservationSource("response")),
    ).toEqual([denied]);
    expect(event("Network.responseReceived", { requestId: "redirect" })?.source).toEqual([
      denied,
      allowed,
    ]);
    expect(event("Network.responseReceived", { requestId: "missing" })?.source).toBeUndefined();
  });
  it("keeps old document, opaque descendant, worker, and dialog sources across navigation", () => {
    const { event, attach, frame, context, request } = fixture();
    frame("page", "old", `${denied}/document`);
    frame("blank", "blank-loader", "about:blank", "page");
    context(1, "page", denied);
    context(2, "blank", "null");
    attach(
      "worker",
      "worker",
      { url: "data:text/javascript,", parentFrameId: "blank" },
      "page-session",
    );
    context(3, "blank", "null", "worker");
    const dialog = event("Page.javascriptDialogOpening", { frameId: "blank", url: "about:blank" });
    frame("page", "new", `${allowed}/next`);
    context(4, "page", allowed);

    expect(event("Runtime.consoleAPICalled", { executionContextId: 1 })?.source).toEqual([denied]);
    expect(
      event("Runtime.exceptionThrown", { exceptionDetails: { executionContextId: 2 } })?.source,
    ).toEqual([denied]);
    expect(event("Runtime.consoleAPICalled", { executionContextId: 3 }, "worker")?.source).toEqual([
      denied,
    ]);
    expect(request("late", "old")?.source).toEqual([denied]);
    expect(request("opaque", "blank-loader")?.source).toEqual([denied]);
    expect(request("worker-request", "", "worker")?.source).toEqual([denied]);
    expect(dialog?.source).toEqual([denied]);
    expect(event("Runtime.consoleAPICalled", { executionContextId: 4 })?.source).toEqual([allowed]);
    expect(request("new", "new")?.source).toEqual([allowed]);
    expect(request("unattributed", "missing")?.source).toBeUndefined();
    event("Runtime.executionContextDestroyed", { executionContextId: 1 });
    expect(event("Runtime.consoleAPICalled", { executionContextId: 1 })?.source).toBeUndefined();
  });

  it("seeds attached frames, binds contexts to their session, and bounds retired loaders", () => {
    const { sources, event, attach, frame, context, request } = fixture();
    sources.receive({
      sessionId: "page-session",
      id: 1,
      result: {
        frameTree: {
          frame: { id: "page", loaderId: "initial", url: `${allowed}/main` },
          childFrames: [
            {
              frame: {
                id: "child",
                parentId: "page",
                loaderId: "child-loader",
                url: `${denied}/frame`,
              },
            },
          ],
        },
      },
    });
    context(5, "child", denied);
    frame("opaque-child", "opaque-child-loader", "about:srcdoc", "child");
    context(6, "opaque-child", "null");
    attach("iframe", "iframe", { parentFrameId: "page" }, "page-session");
    context(5, "child", denied, "iframe");
    expect(request("attached", "child-loader")?.source).toEqual([allowed, denied]);
    expect(request("opaque-attached", "opaque-child-loader")?.source).toEqual([allowed, denied]);
    expect(event("Runtime.consoleAPICalled", { executionContextId: 6 })?.source).toEqual([
      allowed,
      denied,
    ]);
    event("Runtime.executionContextsCleared", {}, "iframe");
    expect(
      event("Runtime.consoleAPICalled", { executionContextId: 5 }, "iframe")?.source,
    ).toBeUndefined();
    expect(event("Runtime.consoleAPICalled", { executionContextId: 5 })?.source).toEqual([
      allowed,
      denied,
    ]);
    for (let i = 0; i < 500; i++) {
      frame("page", `next-${i}`, `${allowed}/${i}`);
    }
    expect(request("evicted", "initial")?.source).toBeUndefined();
    expect(request("recent", "next-499")?.source).toEqual([allowed]);
    event("Target.detachedFromTarget", { sessionId: "page-session" });
    expect(request("detached", "next-499")).toBeUndefined();
  });

  it("keeps every redirect source on request-associated browser diagnostics", () => {
    const { event, frame, context, request } = fixture();
    request("redirect", "first", undefined, {
      type: "Document",
      request: { url: `${denied}/first`, method: "GET" },
    });
    request("redirect", "second", undefined, {
      type: "Document",
      request: { url: `${allowed}/next`, method: "GET" },
      redirectResponse: { status: 302 },
    });
    const chain = [denied, allowed];
    expect(event("Log.entryAdded", { entry: { networkRequestId: "redirect" } })?.source).toEqual(
      chain,
    );
    frame("page", "second", `${allowed}/next`);
    context(7, "page", allowed);
    expect(event("Runtime.consoleAPICalled", { executionContextId: 7 })?.source).toEqual(chain);
    const pageDialog = event("Page.javascriptDialogOpening", {
      frameId: "page",
      url: `${allowed}/next`,
    });
    expect(pageDialog?.source).toEqual(chain);
    expect(pageDialog?.frameOrigins).toEqual([allowed]);
    expect(request("subresource", "second")?.source).toEqual(chain);
    expect(
      event("Page.javascriptDialogOpening", { url: `${allowed}/next` })?.source,
    ).toBeUndefined();
    expect(
      request("opaque-document", "opaque", undefined, {
        frameId: "unknown-child",
        type: "Document",
        request: { url: "about:blank" },
      })?.source,
    ).toBeUndefined();
    frame("page", "fresh", `${allowed}/fresh`);
    context(8, "page", allowed);
    expect(event("Runtime.consoleAPICalled", { executionContextId: 8 })?.source).toEqual([allowed]);
  });

  it("names the emitting frame and its ancestors on dialogs", () => {
    const { event, frame } = fixture();
    frame("page", "top", `${allowed}/page`);
    frame("child", "child-doc", `${denied}/ad`, "page");
    frame("blank", "blank-doc", "about:blank", "page");
    const dialog = (frameId: string) =>
      event("Page.javascriptDialogOpening", { frameId, url: "about:blank" })?.frameOrigins;
    expect(dialog("page")).toEqual([allowed]);
    expect(dialog("child")).toEqual([denied, allowed]);
    expect(dialog("blank")).toBeUndefined();
    expect(dialog("unknown")).toBeUndefined();
  });

  it("inherits an opaque popup from its actual opener frame", () => {
    const { event, attach, frame, context } = fixture();
    frame("page", "main", `${allowed}/main`);
    frame("denied-frame", "child", `${denied}/frame`, "page");
    attach("popup", "page", {
      url: "about:blank",
      openerId: "page",
      openerFrameId: "denied-frame",
    });
    event("Page.frameNavigated", { frame: { id: "popup", url: "about:blank" } }, "popup");
    context(1, "popup", "://", "popup");
    expect(event("Runtime.consoleAPICalled", { executionContextId: 1 }, "popup")?.source).toEqual([
      allowed,
      denied,
    ]);
    attach("unknown-opener", "page", { url: "about:blank", openerId: "page" });
    context(1, "unknown-opener", "://", "unknown-opener");
    expect(
      event("Runtime.consoleAPICalled", { executionContextId: 1 }, "unknown-opener")?.source,
    ).toBeUndefined();
    context(2, "unobserved-frame", "null");
    expect(event("Runtime.consoleAPICalled", { executionContextId: 2 })?.source).toBeUndefined();

    event(
      "Page.frameNavigated",
      { frame: { id: "popup", loaderId: "allowed-visit", url: `${allowed}/intermediate` } },
      "popup",
    );
    context(3, "popup", allowed, "popup");
    expect(event("Runtime.consoleAPICalled", { executionContextId: 3 }, "popup")?.source).toEqual([
      allowed,
    ]);
    event(
      "Page.frameNavigated",
      { frame: { id: "popup", loaderId: "opaque-reset", url: "about:blank" } },
      "popup",
    );
    context(4, "popup", "://", "popup");
    expect(
      event("Runtime.consoleAPICalled", { executionContextId: 4 }, "popup")?.source,
    ).toBeUndefined();
    expect(
      event("Page.javascriptDialogOpening", { url: "about:blank" }, "popup")?.source,
    ).toBeUndefined();
  });
});
