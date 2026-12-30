import { afterEach, describe, expect, it, vi } from "vitest";
import { registerExtensionOriginBarrier } from "./extension-origin-barrier.js";
import { createRelayCommandHandler } from "./relay-command-handler.js";
import { createRelayDebugger } from "./relay-debugger.js";

const extension = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/";
function setup() {
  const tabs = [
    { id: 7, url: "https://example.com/one", pendingUrl: "" },
    { id: 8, url: "https://example.com/two", pendingUrl: "" },
  ];
  const native = new Set<number>();
  const listeners = new Set<
    (
      source: { tabId: number; sessionId?: string },
      method: string,
      params: Record<string, unknown>,
    ) => void
  >();
  const emit = (
    source: { tabId: number; sessionId?: string },
    method: string,
    params: Record<string, unknown>,
  ) => {
    for (const listener of listeners) {
      listener(source, method, params);
    }
  };
  const chromeMock = {
    runtime: { getURL: (path: string) => extension + path },
    tabs: { query: vi.fn(async () => tabs) },
    debugger: {
      onEvent: {
        addListener: (listener: Parameters<typeof listeners.add>[0]) => listeners.add(listener),
        removeListener: (listener: Parameters<typeof listeners.delete>[0]) =>
          listeners.delete(listener),
      },
      attach: vi.fn(async ({ tabId }: { tabId: number }) => {
        native.add(tabId);
      }),
      detach: vi.fn(async ({ targetId }: { targetId: string }) => {
        native.delete(Number(targetId.slice(7)));
      }),
      getTargets: vi.fn(async () =>
        [...native].map((tabId) => ({ id: `target-${tabId}`, tabId, attached: true })),
      ),
      sendCommand: vi.fn(
        async (
          { tabId }: { tabId: number; sessionId?: string },
          method: string,
          _params?: Record<string, unknown>,
        ): Promise<Record<string, unknown>> =>
          method === "Target.getTargetInfo"
            ? { targetInfo: { targetId: `target-${tabId}` } }
            : method === "Page.getFrameTree"
              ? { frameTree: { frame: { id: "root", url: tabs.find((t) => t.id === tabId)?.url } } }
              : {},
      ),
    },
  };
  vi.stubGlobal("chrome", chromeMock);
  const epoch = { revision: 1, groupRevision: 0, tabRevision: 0 };
  const policy = {
    capture: () => epoch,
    epochIsCurrent: () => true,
    retireTabDocument: vi.fn(),
    requireTab: vi.fn(async (id: number) => {
      const tab = tabs.find((t) => t.id === id)!;
      if (tab.pendingUrl.startsWith(extension)) {
        throw new Error("restricted");
      }
      return tab;
    }),
  };
  const debuggerOwner = createRelayDebugger({ policy, requireAutomationAllowed: async () => {} });
  const owner = debuggerOwner.createOwner(() => true);
  let listener: (event: unknown) => void;
  vi.stubGlobal("addEventListener", (_name: string, fn: typeof listener) => {
    listener = fn;
  });
  const fetchResource = vi.fn(async () => new Response("package resource"));
  vi.stubGlobal("fetch", fetchResource);
  registerExtensionOriginBarrier({ debuggerOwner });
  const request = (url: string, destination = "document", mode = "navigate") => {
    let response: Promise<Response> | undefined;
    listener({
      request: { url, destination, mode },
      respondWith: (value: Response | Promise<Response>) => {
        response = Promise.resolve(value);
      },
    });
    return response;
  };
  return { tabs, native, chromeMock, debuggerOwner, owner, request, fetchResource, policy, emit };
}
afterEach(() => vi.unstubAllGlobals());

describe("extension-origin resource boundary", () => {
  it.each([
    { url: extension + "options.html", securityOrigin: "" },
    { url: "about:blank", securityOrigin: extension.slice(0, -1) },
  ])(
    "refuses an attachment to a privileged child left open by an earlier version: %j",
    async (frame) => {
      const h = setup();
      const send = h.chromeMock.debugger.sendCommand.getMockImplementation()!;
      h.chromeMock.debugger.sendCommand.mockImplementation(async (target, method) =>
        method === "Page.getFrameTree"
          ? {
              frameTree: {
                frame: { id: "root", url: "https://example.com/one" },
                childFrames: [{ frame: { id: "child", ...frame } }],
              },
            }
          : send(target, method),
      );
      await expect(h.owner.attach(7, () => {})).rejects.toThrow(/^Cannot attach to this target\.$/);
      expect(h.native.has(7)).toBe(false);
      expect(() => h.owner.capture(7)).toThrow();
    },
  );
  it.each([
    { url: extension + "options.html", securityOrigin: "" },
    { url: "about:blank", securityOrigin: extension.slice(0, -1) },
    { url: "https://frames.example/", securityOrigin: "https://frames.example" },
  ])(
    "inspects out-of-process children and releases discovery before handoff: %j",
    async (frame) => {
      const h = setup();
      const original = h.chromeMock.debugger.sendCommand.getMockImplementation()!;
      let discovery = false;
      h.chromeMock.debugger.sendCommand.mockImplementation(async (target, method, params) => {
        if (method === "Target.setAutoAttach") {
          if (!target.sessionId) {
            discovery = params?.autoAttach === true;
            if (discovery) {
              h.emit(target, "Target.attachedToTarget", {
                sessionId: "child",
                targetInfo: { type: "iframe" },
              });
            }
          } else if (target.sessionId === "child" && params?.autoAttach === true) {
            h.emit(target, "Target.attachedToTarget", {
              sessionId: "grandchild",
              targetInfo: { type: "iframe" },
            });
          }
          return {};
        }
        if (method === "Page.getFrameTree" && target.sessionId === "child") {
          return { frameTree: { frame: { id: "child", url: "https://parent.example/" } } };
        }
        if (method === "Page.getFrameTree" && target.sessionId === "grandchild") {
          return { frameTree: { frame: { id: "grandchild", ...frame } } };
        }
        return original(target, method, params);
      });
      if (frame.url.startsWith("https:")) {
        await h.owner.attach(7, () => {});
        expect(() => h.owner.capture(7)()).not.toThrow();
      } else {
        await expect(h.owner.attach(7, () => {})).rejects.toThrow(
          /^Cannot attach to this target\.$/,
        );
        expect(h.native.has(7)).toBe(false);
      }
      expect(discovery).toBe(false);
    },
  );
  it("waits for the navigating native attachment and preserves another allowed tab", async () => {
    const h = setup();
    await h.owner.attach(7, () => {});
    await h.owner.attach(8, () => {});
    h.tabs[0]!.pendingUrl = extension + "manifest.json";
    let finish!: () => void;
    h.chromeMock.debugger.detach.mockImplementationOnce(
      async () =>
        await new Promise<void>((r) => {
          finish = r;
        }),
    );
    const response = h.request(extension + "manifest.json")!;
    await vi.waitFor(() => expect(h.chromeMock.debugger.detach).toHaveBeenCalled());
    expect(h.fetchResource).not.toHaveBeenCalled();
    expect(() => h.owner.capture(7)).toThrow();
    expect(() => h.owner.capture(8)()).not.toThrow();
    finish();
    expect(await (await response).text()).toBe("package resource");
    expect(h.chromeMock.debugger.detach).toHaveBeenCalledExactlyOnceWith({ targetId: "target-7" });
  });
  it("refuses own-origin frames while leaving ordinary navigation and package subresources alone", async () => {
    const h = setup();
    expect((await h.request(extension + "options.html", "iframe"))?.type).toBe("error");
    expect(h.request("https://example.com/frame", "iframe")).toBeUndefined();
    expect(h.request(extension + "options.js", "script", "same-origin")).toBeUndefined();
    expect(
      h.request("chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba/options.html"),
    ).toBeUndefined();
    expect(h.fetchResource).not.toHaveBeenCalled();
    expect(h.chromeMock.debugger.detach).not.toHaveBeenCalled();
  });
  it("closes inherited native custody and refuses to serve after failed cleanup", async () => {
    const h = setup();
    h.native.add(7);
    h.tabs[0]!.pendingUrl = extension + "popup.html";
    h.chromeMock.debugger.detach.mockRejectedValueOnce(new Error("native detach failed"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await h.request(extension + "popup.html"))?.type).toBe("error");
    expect(h.fetchResource).not.toHaveBeenCalled();
    expect(h.debuggerOwner.attachments.get(7)?.closed).not.toBe(true);
    expect(await (await h.request(extension + "popup.html"))!.text()).toBe("package resource");
    expect(h.native.has(7)).toBe(false);
    vi.restoreAllMocks();
  });
  it("protects the barrier through the real command dispatcher", async () => {
    const h = setup();
    await h.owner.attach(7, () => {});
    h.chromeMock.debugger.sendCommand.mockClear();
    const send = vi.fn();
    const handler = createRelayCommandHandler({
      send,
      isCurrent: () => true,
      captureDebugger: h.owner.capture,
      captureAccess: h.policy.capture,
      requireAccessibleTab: h.policy.requireTab,
      requireInputReceipt: h.policy.requireTab,
      requireNavigatedTab: h.policy.requireTab,
      attachDebugger: h.owner.attach,
      detachDebugger: h.owner.detach,
      createTab: vi.fn(),
      focusWindowForTab: vi.fn(),
      scheduleTabsSync: vi.fn(),
      navigateTab: vi.fn(),
    });
    for (const [method, params] of [
      ["Page.navigate", { url: extension + "options.html" }],
      ["Page.navigate", { url: extension + "options.html", frameId: "object-child" }],
      ["Network.setBypassServiceWorker", { bypass: true }],
      ["Target.sendMessageToTarget", { message: "{}" }],
      ["Storage.clearDataForOrigin", { origin: extension, storageTypes: "service_workers" }],
      [
        "Storage.clearDataForOrigin",
        { origin: `blob:${extension}not-an-existing-blob`, storageTypes: "service_workers" },
      ],
      [
        "Storage.clearDataForOrigin",
        { origin: `filesystem:${extension}temporary/probe`, storageTypes: "all" },
      ],
      [
        "Storage.clearDataForStorageKey",
        { storageKey: extension + "^0https://example.com", storageTypes: "all" },
      ],
    ] as const) {
      await handler({ type: "cdp", seq: 1, tabId: 7, method, params });
      expect(send.mock.lastCall?.[0].type).toBe("error");
    }
    expect(h.chromeMock.debugger.sendCommand).not.toHaveBeenCalled();
    await handler({
      type: "cdp",
      seq: 2,
      tabId: 7,
      method: "Network.setBypassServiceWorker",
      params: { bypass: false },
    });
    await handler({
      type: "cdp",
      seq: 3,
      tabId: 7,
      method: "Storage.clearDataForOrigin",
      params: { origin: "https://example.com", storageTypes: "service_workers" },
    });
    await handler({
      type: "cdp",
      seq: 4,
      tabId: 7,
      method: "Storage.clearDataForOrigin",
      params: { origin: "blob:https://example.com/probe", storageTypes: "service_workers" },
    });
    expect(send.mock.calls.slice(-3).map(([frame]) => frame.type)).toEqual([
      "result",
      "result",
      "result",
    ]);
    const navigation = { url: "https://example.com/next", frameId: "object-child" };
    await handler({
      type: "cdp",
      seq: 5,
      tabId: 7,
      method: "Page.navigate",
      params: navigation,
    });
    expect(send.mock.lastCall?.[0].type).toBe("result");
    expect(h.chromeMock.debugger.sendCommand).toHaveBeenLastCalledWith(
      { tabId: 7 },
      "Page.navigate",
      navigation,
    );
  });
});
