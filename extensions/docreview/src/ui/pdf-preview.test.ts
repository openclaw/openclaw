import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { encodePng } from "clawpdf";
import { JSDOM } from "jsdom";
import type { ControlUiHost, ControlUiPage } from "openclaw/plugin-sdk/control-ui";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { afterEach, expect, it, vi } from "vitest";
import plugin from "../../browser/index.js";
import { registerDocReviewMethods } from "../rpc.js";
import { DocReviewService } from "../service.js";

// Production path: the native page, its client, the registered Gateway methods, the real
// store and PDFium. Only browser APIs JSDOM lacks (IntersectionObserver, blob URLs) are fakes.
type Respond = (ok: boolean, payload?: unknown, error?: { message?: string }) => void;
type Handler = (request: { params: unknown; respond: Respond }) => Promise<void> | void;

/** Synthetic PDF: text pages, then raster-only pages without a text layer, like a scan. */
async function pdf(texts: string[], scans = 0): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica);
  for (const [index, text] of texts.entries()) {
    // The second page shows a crop box that starts at (50, 100) rather than the origin.
    const [x, y] = index === 1 ? [50, 100] : [0, 0];
    const page = document.addPage([x + 300, y + 400]);
    page.setCropBox(x, y, 300, 400);
    page.drawText(text, { x: x + 30, y: y + 350, size: 12, font });
  }
  const rgba = new Uint8Array(32 * 32 * 4);
  for (let index = 0; index < rgba.length; index += 4) {
    rgba.set([90, 90, 90, 255], index);
  }
  const image = await document.embedPng(await encodePng(rgba, { width: 32, height: 32 }));
  for (let index = 0; index < scans; index += 1) {
    document.addPage([300, 400]).drawImage(image, { x: 20, y: 20, width: 260, height: 360 });
  }
  return document.save();
}

/** Pixels of an 8-bit RGBA PNG, the format the page renderer writes. */
function pngPixels(png: Uint8Array) {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const width = view.getUint32(16);
  expect([png[24], png[25]]).toEqual([8, 6]);
  const data: Uint8Array[] = [];
  for (let at = 8; at < png.length; at += 12 + view.getUint32(at)) {
    if (Buffer.from(png.subarray(at + 4, at + 8)).toString("latin1") === "IDAT") {
      data.push(png.subarray(at + 8, at + 8 + view.getUint32(at)));
    }
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * 4;
  const pixels = new Uint8Array((raw.length / (stride + 1)) * stride);
  for (let row = 0; row * (stride + 1) < raw.length; row += 1) {
    const filter = raw[row * (stride + 1)];
    for (let index = 0; index < stride; index += 1) {
      const left = index >= 4 ? pixels[row * stride + index - 4]! : 0;
      const up = row > 0 ? pixels[(row - 1) * stride + index]! : 0;
      const corner = row > 0 && index >= 4 ? pixels[(row - 1) * stride + index - 4]! : 0;
      const guess = left + up - corner;
      const [toLeft, toUp, toCorner] = [left, up, corner].map((value) => Math.abs(guess - value));
      const paeth =
        toLeft! <= toUp! && toLeft! <= toCorner! ? left : toUp! <= toCorner! ? up : corner;
      const predictor = [0, left, up, (left + up) >> 1, paeth][filter!]!;
      pixels[row * stride + index] = (raw[row * (stride + 1) + 1 + index]! + predictor) & 255;
    }
  }
  return (x: number, y: number) => [
    ...pixels.subarray((y * width + x) * 4, (y * width + x) * 4 + 3),
  ];
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

async function setup(
  seed?: (
    service: DocReviewService,
    ids: Record<"contract" | "scan" | "damaged", string>,
  ) => Promise<void>,
) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "docreview-pdf-"));
  const service = new DocReviewService({ dataDir: path.join(base, "store"), fileRoots: [base] });
  await service.init();
  const ingest = async (name: string, bytes: Uint8Array) =>
    (await service.ingestBytes({ name, bytes })).document.id;
  const ids = {
    contract: await ingest(
      "contract.pdf",
      await pdf(["Page one says the term ends in May.", "Page two names the parties."], 1),
    ),
    scan: await ingest("scan.pdf", await pdf([], 2)),
    damaged: await ingest("damaged.pdf", new TextEncoder().encode("%PDF-1.7\nnot a pdf body\n")),
  };
  await seed?.(service, ids);
  const handlers = new Map<string, Handler>();
  registerDocReviewMethods(
    createTestPluginApi({
      id: "docreview",
      registerGatewayMethod: (method, handler) => {
        handlers.set(method, handler as unknown as Handler);
      },
    }),
    () => service,
  );
  const held = new Map<string, PromiseWithResolvers<void>>();
  let settled = 0;
  const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    try {
      await held.get(method + ":" + String(params.documentId))?.promise;
      const handler = handlers.get(method);
      if (!handler) {
        throw new Error("unexpected " + method);
      }
      return await new Promise((resolve, reject) => {
        void handler({
          params,
          respond: (ok, payload, error) =>
            ok ? resolve(payload) : reject(new Error(error?.message ?? "refused")),
        });
      });
    } finally {
      settled += method === "docreview.document.page" ? 1 : 0;
    }
  });

  const dom = new JSDOM("<main></main>", { url: "http://127.0.0.1/" });
  const blobs = new Map<string, Blob>();
  const revoked = new Set<string>();
  Object.assign(dom.window.URL, {
    createObjectURL: (blob: Blob) => {
      const url = "blob:http://127.0.0.1/" + blobs.size;
      blobs.set(url, blob);
      return url;
    },
    revokeObjectURL: (url: string) => revoked.add(url),
  });
  // A box has a width only once neither it nor a parent is hidden, as in a browser.
  Object.defineProperty(dom.window.HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return this.closest("[hidden]") ? 0 : 450;
    },
  });
  // Every observed page counts as scrolled into view.
  Object.assign(dom.window, {
    IntersectionObserver: class {
      constructor(private readonly run: IntersectionObserverCallback) {}
      observe(target: Element) {
        queueMicrotask(() =>
          this.run(
            [{ target, isIntersecting: true } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          ),
        );
      }
      unobserve() {}
      disconnect() {}
    },
  });
  const registerPage = vi.fn((_page: ControlUiPage) => () => {});
  const connection = { canWrite: true };
  const subscribers: (() => void)[] = [];
  const host = {
    signal: new AbortController().signal,
    connection,
    request,
    onEvent: () => () => {},
    subscribe: (run: () => void) => {
      subscribers.push(run);
      return () => {};
    },
    navigation: { openPage: vi.fn(), pageHref: () => "#" },
    ui: { registerPage, registerNavigation: () => () => {} },
  } as unknown as ControlUiHost;
  void plugin.activate(host);
  const page = registerPage.mock.calls[0]![0];
  const container = dom.window.document.querySelector("main")!;
  const context = (documentId: string) => ({
    props: { documentId },
    signal: new AbortController().signal,
    host,
    presented: true,
    mountDefault: () => () => {},
  });
  let range: Range | null = null;
  const view = page.mount(container, context(ids.contract));
  const shadow = container.firstElementChild!.shadowRoot!;
  Object.defineProperty(shadow, "getSelection", {
    value: () => (range ? { rangeCount: 1, getRangeAt: () => range } : { rangeCount: 0 }),
  });
  // Panes, marks, fields and buttons all answer through the button shape the checks read.
  const query = (selector: string) => {
    const node = shadow.querySelector<HTMLButtonElement>(selector);
    if (!node) {
      throw new Error("Missing " + selector);
    }
    return node;
  };
  cleanups.push(async () => {
    view?.dispose?.();
    dom.window.close();
    await fs.rm(base, { recursive: true, force: true });
  });
  const pageCalls = () =>
    request.mock.calls
      .filter(([method]) => method === "docreview.document.page")
      .map(([, params]) => params as { documentId: string; page: number; width: number });
  return {
    service,
    ids,
    dom,
    query,
    blobs,
    revoked,
    held,
    pageCalls,
    settledPages: () => settled,
    shadow,
    setWritable(value: boolean) {
      connection.canWrite = value;
      for (const run of subscribers) {
        run();
      }
    },
    update: (documentId: string) => view?.update?.(context(documentId)),
    ready: () =>
      vi.waitFor(() => expect(query('[data-region="review"]').dataset.state).toBe("ready")),
    /** Selects the given passage of the text view, like a drag in the pane. */
    select(quote: string) {
      const doc = query("#doc");
      const node = doc.firstChild!;
      const start = node.textContent!.indexOf(quote);
      range = dom.window.document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + quote.length);
      doc.dispatchEvent(new dom.window.Event("pointerup"));
    },
  };
}

const images = (ui: Awaited<ReturnType<typeof setup>>) =>
  [...ui.shadow.querySelectorAll<HTMLImageElement>(".pdf-page img")].map((image) => image.src);

it("renders every page of a stored PDF, a scanned page included, and remarks on its text", async () => {
  // An agent pre-annotation with a page rectangle, in PDF points from the bottom left.
  let agentId = "";
  const ui = await setup(async (service, ids) => {
    agentId = (
      await service.createAnnotation({
        documentId: ids.contract,
        tool: "highlight",
        page: 2,
        rect: { x: 80, y: 400, width: 150, height: 40 },
        origin: "agent",
      })
    ).id;
  });
  await ui.ready();
  expect(ui.query('[data-slot="no-text"]').hidden).toBe(true);
  expect(ui.query("#doc").hidden).toBe(true);
  expect(ui.query("#pages").hidden).toBe(false);
  await vi.waitFor(() => expect(images(ui)).toHaveLength(3));
  // Pages are requested at the width they are shown at (450 px, rounded up to 200s).
  expect(ui.pageCalls()).toEqual(
    [1, 2, 3].map((page) => ({ documentId: ui.ids.contract, page, width: 600 })),
  );
  // The scanned third page is rendered like the others: its gray raster on white paper
  // (the image covers the page from 20 to 280 by 20 to 380 points).
  const scanned = ui.blobs.get(images(ui)[2]!)!;
  expect(scanned.type).toBe("image/png");
  const pixel = pngPixels(new Uint8Array(await scanned.arrayBuffer()));
  expect(pixel(300, 400)).toEqual([90, 90, 90]);
  expect(pixel(4, 4)).toEqual([255, 255, 255]);
  // Pages keep their PDF shape before and after the image arrives.
  expect(ui.query('.pdf-page[data-page="1"]').style.aspectRatio).toBe("300 / 400");
  // The rectangle sits where it is in the crop box, not where it would be from the origin.
  const mark = ui.query('.pdf-page[data-page="2"] mark.pdf-rect');
  expect(mark.dataset.annotationId).toBe(agentId);
  expect([mark.style.left, mark.style.top, mark.style.width, mark.style.height]).toEqual([
    "10%",
    "15%",
    "50%",
    "10%",
  ]);
  expect(ui.query(".remark-quote").textContent).toBe("Area on page 2");

  ui.query('[data-view="text"]').click();
  expect(ui.query("#pages").hidden).toBe(true);
  expect(ui.query("#doc").textContent).toContain("Page one says the term ends in May.");
  ui.select("the term ends in May");
  ui.query('[data-tool="comment"]').click();
  ui.query("#remark").value = "Which year?";
  ui.query("#annotate").click();
  await vi.waitFor(async () => {
    const annotations = await ui.service.listAnnotations(ui.ids.contract);
    expect(annotations.map((entry) => entry.anchor)).toContainEqual(
      expect.objectContaining({ kind: "text-quote", quote: "the term ends in May" }),
    );
  });
  await vi.waitFor(() => expect(ui.query("#doc mark").textContent).toBe("the term ends in May"));

  // Back to the pages: the rendered images stay, nothing is fetched again.
  ui.query('[data-view="pages"]').click();
  expect(images(ui)).toHaveLength(3);
  expect(ui.pageCalls()).toHaveLength(3);
});

it("shows a scanned PDF's pages and says it has no text to select", async () => {
  const ui = await setup();
  ui.update(ui.ids.scan);
  await ui.ready();
  await vi.waitFor(() => expect(images(ui)).toHaveLength(2));
  const text = ui.query('[data-view="text"]');
  expect(text.disabled).toBe(true);
  expect(text.title).toContain("no selectable text");
  ui.query("#annotate").click();
  expect(ui.query('[data-slot="annotate-error"]').textContent).toContain("no selectable text");
  // A read-only connection can still switch between pages and text.
  ui.setWritable(false);
  expect(ui.query('[data-view="pages"]').disabled).toBe(false);
  expect(ui.query("#annotate").disabled).toBe(true);
});

it("keeps a PDF it cannot read reviewable and names why its pages are missing", async () => {
  const ui = await setup(async (service, ids) => {
    await service.createAnnotation({
      documentId: ids.damaged,
      tool: "comment",
      body: "Check the signature",
      page: 1,
      rect: { x: 10, y: 10, width: 40, height: 20 },
    });
  });
  ui.update(ui.ids.damaged);
  await ui.ready();
  expect(ui.query("#pages").textContent).toContain("can't be shown");
  expect(ui.query("#pages").textContent).toContain("not a readable PDF");
  // A rectangle that can't be drawn stays in the list and says so.
  expect(ui.query('[data-region="remarks"]').dataset.state).toBe("ready");
  expect(ui.query(".remark-quote").textContent).toBe(
    "Area on page 1 (can't be drawn on the page view)",
  );
  expect(ui.query('[data-region="verdict"]').dataset.state).toBe("ready");
  expect(ui.pageCalls()).toHaveLength(0);
});

it("never shows an earlier document's page after switching", async () => {
  const ui = await setup();
  const late = Promise.withResolvers<void>();
  ui.held.set("docreview.document.page:" + ui.ids.contract, late);
  await ui.ready();
  await vi.waitFor(() => expect(ui.pageCalls().length).toBeGreaterThan(0));
  ui.update(ui.ids.scan);
  await ui.ready();
  await vi.waitFor(() => expect(images(ui)).toHaveLength(2));
  late.resolve();
  await vi.waitFor(() => expect(ui.settledPages()).toBe(ui.pageCalls().length));
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  expect(images(ui)).toHaveLength(2);
  expect(ui.shadow.querySelectorAll(".pdf-page")).toHaveLength(2);
  expect(ui.blobs.size).toBe(2);
});
