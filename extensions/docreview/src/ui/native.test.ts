import { JSDOM } from "jsdom";
import type {
  ControlUiHost,
  ControlUiPage,
  ControlUiViewContext,
} from "openclaw/plugin-sdk/control-ui";
import { afterEach, expect, it, vi } from "vitest";
import plugin from "../../browser/index.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function mount(
  documentId = "one",
  canWrite = true,
  override?: (method: string, id: string) => Promise<unknown> | undefined,
) {
  const dom = new JSDOM('<button id="writeback">Host</button><main></main>');
  const container = dom.window.document.querySelector("main")!;
  const abort = new AbortController();
  const connection = { canWrite };
  const doc = (id: string) => ({ id, name: id + ".txt", format: "text" });
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    const id = String(params.documentId);
    const custom = override?.(method, id);
    if (custom) return custom;
    switch (method) {
      case "docreview.documents.list":
        return { documents: [doc("one"), doc("two")] };
      case "docreview.status":
        return { annotations: 2, openAnnotations: id === "one" ? 1 : 0 };
      case "docreview.review.snapshot":
        return {
          document: doc(id),
          revisionId: "rev1",
          annotations: [
            {
              id: "a1",
              tool: "comment",
              body: "Edit this",
              origin: "agent",
              triage: "pending",
              resolution: "open",
              anchor: { kind: "text-quote", range: { start: 0, end: 3 } },
            },
          ],
          revisions: [],
        };
      case "docreview.document.read":
        return { text: id + " line" };
      case "docreview.speech.mode.get":
        return { mode: "session" };
      case "docreview.document.ingest":
        return { document: doc("new"), revision: { id: "new-rev" } };
      case "docreview.writeback.copy":
        return { id: "rev2", appliedAnnotationIds: ["a1"], skipped: [] };
      case "docreview.export":
        return { content: "export", path: "review.json" };
      default:
        return {};
    }
  });
  const unregisterPage = vi.fn();
  const unregisterNavigation = vi.fn();
  const registerPage = vi.fn((_page: ControlUiPage) => unregisterPage);
  const registerNavigation = vi.fn(() => unregisterNavigation);
  const navigation = {
    openPage: vi.fn(),
    pageHref: vi.fn(({ params }) => "/app/openreview?p.documentId=" + params.documentId),
  };
  const unsubscribe = vi.fn();
  const subscribe = vi.fn((_run: () => void) => unsubscribe);
  const host = {
    connection,
    request,
    subscribe,
    navigation,
    ui: { registerPage, registerNavigation },
  } as unknown as ControlUiHost;
  const deactivate = plugin.activate(host);
  const page = registerPage.mock.calls[0]![0];
  const context = (id: string): ControlUiViewContext => ({
    props: id ? { documentId: id } : {},
    signal: abort.signal,
    host,
    presented: true,
    mountDefault: () => () => {},
  });
  const view = page.mount(container, context(documentId));
  const root = container.firstElementChild!.shadowRoot!;
  const query = <T extends HTMLElement = HTMLButtonElement>(selector: string) => {
    const node = root.querySelector<T>(selector);
    if (!node) throw new Error("Missing " + selector);
    return node;
  };
  const ready = () =>
    vi.waitFor(() => expect(query('[data-region="review"]').dataset.state).toBe("ready"));
  function dispose() {
    view?.dispose?.();
    if (typeof deactivate === "function") deactivate();
  }
  cleanups.push(() => {
    if (container.firstChild) dispose();
    dom.window.close();
  });
  return {
    dom,
    abort,
    request,
    container,
    root,
    query,
    ready,
    connection,
    subscribe,
    unsubscribe,
    navigation,
    page,
    registerNavigation,
    unregisterPage,
    unregisterNavigation,
    update: (id: string) => view?.update?.(context(id)),
    dispose,
  };
}

it("mounts the native page, joins the review RPCs and routes links and ingest via the host", async () => {
  const ui = mount();
  expect(plugin.id).toBe("docreview");
  expect(ui.page.id).toBe("docreview");
  expect(ui.registerNavigation).toHaveBeenCalledWith(
    expect.objectContaining({ page: { id: "docreview" } }),
  );
  await ui.ready();
  expect(ui.root.querySelector("iframe")).toBeNull();
  expect(ui.query(".doc-item").textContent).toContain("1 open");
  expect(ui.query('[data-id="two"]').textContent).toContain("2 remarks");
  expect(ui.query("#doc").textContent).toBe("one line");
  expect(ui.query("#speech").value).toBe("session");
  for (const method of ["status", "review.snapshot", "document.read", "speech.mode.get"]) {
    expect(ui.request).toHaveBeenCalledWith("docreview." + method, { documentId: "one" });
  }
  const link = ui.query('[data-id="two"]');
  expect(link.getAttribute("href")).toBe("/app/openreview?p.documentId=two");
  link.click();
  expect(ui.navigation.openPage).toHaveBeenCalledWith({
    id: "docreview",
    params: { documentId: "two" },
  });
  ui.update("two");
  await ui.ready();
  expect(ui.query("#doc").textContent).toBe("two line");
  ui.query("#ingest-path").value = " /files/new.txt ";
  ui.query("#ingest-submit").click();
  await vi.waitFor(() =>
    expect(ui.navigation.openPage).toHaveBeenCalledWith({
      id: "docreview",
      params: { documentId: "new" },
    }),
  );
  expect(ui.request).toHaveBeenCalledWith("docreview.document.ingest", { path: "/files/new.txt" });
  ui.update("");
  expect(ui.query('[data-region="review"]').dataset.state).toBe("empty");
  ui.dispose();
  expect(ui.container.childElementCount).toBe(0);
  expect(ui.unsubscribe).toHaveBeenCalledOnce();
  expect(ui.unregisterPage).toHaveBeenCalledOnce();
  expect(ui.unregisterNavigation).toHaveBeenCalledOnce();
});

it("disables all writes, including export and dynamic triage, on a read-only connection", async () => {
  const ui = mount("one", false);
  await ui.ready();
  ui.request.mockClear();
  for (const selector of [
    "#ingest-path",
    "#ingest-submit",
    "#annotate",
    "[data-tool]",
    "[data-triage]",
    "#speech",
    "#writeback",
    "[data-decision]",
    "#verdict-record",
    "[data-export]",
  ]) {
    expect(ui.query(selector).disabled, selector).toBe(true);
    ui.query(selector).click();
  }
  ui.query("#speech").dispatchEvent(new ui.dom.window.Event("change"));
  expect(ui.request).not.toHaveBeenCalled();
  expect(ui.dom.window.document.querySelector("button")!.disabled).toBe(false);
  ui.connection.canWrite = true;
  ui.subscribe.mock.calls[0]![0]();
  expect(ui.query("[data-export]").disabled).toBe(false);
});

it("sends editor actions to their scoped RPCs and surfaces Gateway errors", async () => {
  const ui = mount("one", true, (method) =>
    method === "docreview.export" ? Promise.reject(new Error("Export denied")) : undefined,
  );
  await ui.ready();
  ui.query("#speech").value = "dictation";
  ui.query("#speech").dispatchEvent(new ui.dom.window.Event("change"));
  expect(ui.request).toHaveBeenCalledWith("docreview.speech.mode.set", {
    documentId: "one",
    mode: "dictation",
  });
  await vi.waitFor(() => expect(ui.query("#speech").disabled).toBe(false));
  const range = ui.dom.window.document.createRange();
  range.selectNodeContents(ui.query("#doc mark"));
  Object.defineProperty(ui.root, "getSelection", {
    value: () => ({ rangeCount: 1, getRangeAt: () => range }),
  });
  ui.query("#doc").dispatchEvent(new ui.dom.window.Event("pointerup"));
  ui.query('[data-tool="comment"]').click();
  ui.query("#remark").value = "Change";
  ui.query("#replacement").value = "new";
  ui.query("#annotate").click();
  expect(ui.request).toHaveBeenCalledWith("docreview.annotations.create", {
    documentId: "one",
    origin: "human",
    via: "ui",
    tool: "comment",
    body: "Change",
    quote: "one",
    range: { start: 0, end: 3 },
    proposal: { replacement: "new" },
  });
  await vi.waitFor(() => expect(ui.query("#remark").value).toBe(""));
  await ui.ready();
  ui.query('[data-triage="edited"]').click();
  ui.query(".edit-form textarea").value = "Better";
  ui.query('.edit-form button[type="submit"]').click();
  await vi.waitFor(() =>
    expect(ui.request).toHaveBeenCalledWith("docreview.annotations.triage", {
      annotationId: "a1",
      state: "edited",
      body: "Better",
      origin: "human",
    }),
  );
  await ui.ready();
  ui.query('[data-decision="accept"]').click();
  ui.query("#verdict-ack").click();
  ui.query("#verdict-note").value = "Approved";
  ui.query("#verdict-record").click();
  await vi.waitFor(() =>
    expect(ui.request).toHaveBeenCalledWith("docreview.verdict.record", {
      documentId: "one",
      decision: "accept",
      acknowledgedOpenAnnotations: true,
      note: "Approved",
    }),
  );
  await ui.ready();
  ui.query("#writeback").click();
  await vi.waitFor(() =>
    expect(ui.query('[data-slot="revision-note"]').textContent).toContain("rev2"),
  );
  expect(ui.request).toHaveBeenCalledWith("docreview.writeback.copy", { documentId: "one" });
  ui.query('[data-export="json"]').click();
  await vi.waitFor(() =>
    expect(ui.query('[data-slot="writeback-error"]').textContent).toContain("Export denied"),
  );
  expect(ui.request).toHaveBeenCalledWith("docreview.export", {
    documentId: "one",
    format: "json",
  });
});

it("ignores late responses after selecting another document or aborting the view", async () => {
  const first = Promise.withResolvers<{ text: string }>();
  const last = Promise.withResolvers<{ text: string }>();
  const ui = mount("one", true, (method, id) =>
    method === "docreview.document.read"
      ? id === "one"
        ? first.promise
        : id === "last"
          ? last.promise
          : undefined
      : undefined,
  );
  ui.update("two");
  await ui.ready();
  first.resolve({ text: "obsolete" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(ui.query("#doc").textContent).toBe("two line");
  ui.update("last");
  ui.abort.abort();
  last.resolve({ text: "aborted" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(ui.query("#doc").textContent).toBe("");
});

it("limits status fan-out and stops starting batches on disposal", async () => {
  const pending = Promise.withResolvers<unknown>();
  const ui = mount("", true, (method) => {
    if (method === "docreview.documents.list")
      return Promise.resolve({
        documents: Array.from({ length: 10 }, (_, id) => ({ id: String(id) })),
      });
    if (method === "docreview.status") return pending.promise;
    return undefined;
  });
  const statusCalls = () =>
    ui.request.mock.calls.filter(([method]) => method === "docreview.status");
  await vi.waitFor(() => expect(statusCalls()).toHaveLength(4));
  ui.dispose();
  pending.resolve({ annotations: 0, openAnnotations: 0 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(statusCalls()).toHaveLength(4);
});
