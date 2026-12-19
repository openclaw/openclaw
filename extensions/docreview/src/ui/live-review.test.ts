import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { JSDOM } from "jsdom";
import JSZip from "jszip";
import type { ControlUiHost, ControlUiPage } from "openclaw/plugin-sdk/control-ui";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { afterEach, expect, it, vi } from "vitest";
import plugin from "../../browser/index.js";
import { readDocxPart } from "../formats/docx.js";
import { registerDocReviewMethods } from "../rpc.js";
import { DocReviewService } from "../service.js";

// Production path: the native page, its client and recorder, the registered Gateway
// methods and the real store. Only the microphone and the Gateway STT relay are fakes.
const TEXT = "# Notes\n\nThe term ends. The term ends.\n";
const FIRST = { start: 9, end: 23 };
const SECOND = { start: 24, end: 38 };
const FRAME = 1024;
// 1.2 s of silence at 8 kHz closes a segment.
const PAUSE_FRAMES = 10;

type Respond = (ok: boolean, payload?: unknown, error?: { message?: string }) => void;
type Handler = (request: { params: unknown; respond: Respond }) => Promise<void> | void;
type AudioProcess = (event: { inputBuffer: { getChannelData: () => Float32Array } }) => void;

const W_DOCUMENT =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
  '<w:p><w:r><w:t xml:space="preserve">The term ends. The term ends.</w:t></w:r></w:p>' +
  "</w:body></w:document>";

async function wordDocument(): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.file(
    "_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  zip.file("word/document.xml", W_DOCUMENT);
  zip.file(
    "word/_rels/document.xml.rels",
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>',
  );
  return zip.generateAsync({ type: "uint8array" });
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

function installMicrophone(window: JSDOM["window"]) {
  const mic = {
    requests: 0,
    refuse: "",
    breakGraph: false,
    tracks: [] as (EventTarget & { stop: ReturnType<typeof vi.fn> })[],
    contexts: [] as { closed: boolean }[],
    process: null as AudioProcess | null,
  };
  const node = () => ({ connect: vi.fn(), disconnect: vi.fn() });
  class FakeAudioContext {
    readonly sampleRate: number;
    readonly destination = {};
    closed = false;
    constructor(options: { sampleRate: number }) {
      this.sampleRate = options.sampleRate;
      mic.contexts.push(this);
    }
    createMediaStreamSource = node;
    createGain = () => ({ ...node(), gain: { value: 1 } });
    createScriptProcessor() {
      if (mic.breakGraph) {
        mic.breakGraph = false;
        throw new Error("The audio graph could not be built.");
      }
      const processor = {
        ...node(),
        set onaudioprocess(run: AudioProcess | null) {
          mic.process = run;
        },
      };
      return processor;
    }
    resume = async () => {};
    close = async () => {
      this.closed = true;
    };
  }
  Object.assign(window, { AudioContext: FakeAudioContext });
  Object.defineProperty(window.navigator, "mediaDevices", {
    configurable: true,
    value: {
      async getUserMedia() {
        mic.requests += 1;
        if (mic.refuse) {
          throw Object.assign(new Error("denied"), { name: mic.refuse });
        }
        const track = Object.assign(new EventTarget(), { stop: vi.fn() });
        mic.tracks.push(track);
        return { getTracks: () => [track] };
      },
    },
  });
  const feed = (count: number, level: number) => {
    for (let index = 0; index < count; index += 1) {
      const samples = new Float32Array(FRAME).fill(level);
      mic.process?.({ inputBuffer: { getChannelData: () => samples } });
    }
  };
  return {
    mic,
    speak: (frames = 5) => feed(frames, 0.2),
    pause: () => feed(PAUSE_FRAMES, 0),
    released: () => mic.tracks.every((track) => track.stop.mock.calls.length > 0),
    /** The device went away: the browser ends the track without a stop() call. */
    endTrack: () => mic.tracks.at(-1)!.dispatchEvent(new Event("ended")),
  };
}

async function setup(options: { word?: boolean } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "docreview-live-"));
  const root = path.join(base, "root");
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, "notes.md"), TEXT);
  await fs.writeFile(path.join(root, "other.txt"), "Another document.\n");
  const service = new DocReviewService({ dataDir: path.join(base, "store"), fileRoots: [root] });
  await service.init();
  const documentId = (await service.ingestFromPath({ path: path.join(root, "notes.md") })).document
    .id;
  const otherId = (await service.ingestFromPath({ path: path.join(root, "other.txt") })).document
    .id;
  const wordId = options.word
    ? (await service.ingestBytes({ name: "terms.docx", bytes: await wordDocument() })).document.id
    : undefined;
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

  const listeners = new Set<(payload: unknown) => void>();
  const emit = (payload: Record<string, unknown>) => {
    for (const listener of listeners) {
      listener(payload);
    }
  };
  // The fake relay "hears" relay.heard[n] in session n and finalizes on close.
  const relay = {
    created: [] as string[],
    audio: new Map<string, number>(),
    heard: [] as string[],
    hold: new Set<number>(),
    held: new Map<string, () => void>(),
    // Sessions whose close request hits the client's local deadline (the relay still finishes).
    deadline: new Set<number>(),
    refuse: "",
  };
  const failing = new Set<string>();
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  // Captured agent requests, with the remarks that were stored when chat.send arrived.
  const chatSent: { params: Record<string, unknown>; annotations: unknown[] }[] = [];
  const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    calls.push({ method, params });
    const handler = handlers.get(method);
    if (failing.delete(method)) {
      throw new Error("The Gateway connection dropped.");
    }
    if (handler) {
      return await new Promise((resolve, reject) => {
        void handler({
          params,
          respond: (ok, payload, error) =>
            ok ? resolve(payload) : reject(new Error(error?.message ?? "refused")),
        });
      });
    }
    const id = String(params.sessionId);
    switch (method) {
      case "talk.session.create": {
        if (relay.refuse) {
          throw new Error(relay.refuse);
        }
        const created = "talk-" + relay.created.length;
        relay.created.push(created);
        return {
          sessionId: created,
          transcriptionSessionId: created,
          audio: { inputEncoding: "g711_ulaw", inputSampleRateHz: 8000 },
        };
      }
      case "chat.send":
        chatSent.push({ params, annotations: await service.listAnnotations(documentId) });
        return {};
      case "sessions.describe":
        return { session: null };
      case "talk.session.appendAudio":
        relay.audio.set(id, (relay.audio.get(id) ?? 0) + atob(String(params.audioBase64)).length);
        return {};
      case "talk.session.close": {
        const index = relay.created.indexOf(id);
        const finish = () => {
          emit({
            transcriptionSessionId: id,
            type: "transcript",
            final: true,
            text: relay.heard[index],
          });
          emit({ transcriptionSessionId: id, type: "close", reason: "completed" });
        };
        if (relay.hold.has(index)) {
          relay.held.set(id, finish);
        } else {
          queueMicrotask(finish);
        }
        if (relay.deadline.has(index)) {
          throw Object.assign(new Error("gateway request timed out: talk.session.close"), {
            code: "CLIENT_TIMEOUT",
          });
        }
        return {};
      }
      default:
        throw new Error("unexpected " + method);
    }
  });

  const dom = new JSDOM("<main></main>", { url: "http://127.0.0.1/" });
  const microphone = installMicrophone(dom.window);
  const registerPage = vi.fn((_page: ControlUiPage) => () => {});
  const openSession = vi.fn();
  const host = {
    signal: new AbortController().signal,
    connection: { canWrite: true },
    dock: { openSession },
    sessions: { create: vi.fn(async () => "agent:main:new") },
    request,
    onEvent: (event: string, listener: (payload: unknown) => void) => {
      if (event === "talk.event") {
        listeners.add(listener);
      }
      return () => listeners.delete(listener);
    },
    subscribe: () => () => {},
    navigation: { openPage: vi.fn(), pageHref: () => "#" },
    ui: { registerPage, registerNavigation: () => () => {} },
  } as unknown as ControlUiHost;
  void plugin.activate(host);
  const page = registerPage.mock.calls[0]![0];
  const container = dom.window.document.querySelector("main")!;
  let view: ReturnType<ControlUiPage["mount"]>;
  let range: Range | null = null;
  const mount = (id: string) => {
    view = page.mount(container, {
      props: { documentId: id },
      signal: new AbortController().signal,
      host,
      presented: true,
      mountDefault: () => () => {},
    });
    const shadow = container.firstElementChild!.shadowRoot!;
    Object.defineProperty(shadow, "getSelection", {
      value: () => (range ? { rangeCount: 1, getRangeAt: () => range } : { rangeCount: 0 }),
    });
  };
  mount(wordId ?? documentId);
  const shadow = () => container.firstElementChild!.shadowRoot!;
  const query = (selector: string) => {
    const node = shadow().querySelector<HTMLElement>(selector);
    if (!node) {
      throw new Error("Missing " + selector);
    }
    return node;
  };
  const dispose = () => view?.dispose?.();
  cleanups.push(async () => {
    dispose();
    dom.window.close();
    await fs.rm(base, { recursive: true, force: true });
  });

  /** Selects text by its offsets in the document text, like a drag in the pane. */
  function select(target: { start: number; end: number } | null) {
    const doc = query("#doc");
    range = null;
    if (target) {
      const walker = dom.window.document.createTreeWalker(doc, dom.window.NodeFilter.SHOW_TEXT);
      const selected = dom.window.document.createRange();
      let offset = 0;
      let started = false;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const length = node.textContent!.length;
        if (!started && target.start <= offset + length) {
          selected.setStart(node, target.start - offset);
          started = true;
        }
        if (started && target.end <= offset + length) {
          selected.setEnd(node, target.end - offset);
          break;
        }
        offset += length;
      }
      range = selected;
    }
    doc.dispatchEvent(new dom.window.Event("pointerup"));
  }

  return {
    ...microphone,
    service,
    base,
    documentId: wordId ?? documentId,
    otherId,
    failNext: (method: string) => failing.add(method),
    relay,
    chatSent,
    openSession,
    emit,
    query,
    select,
    mount,
    dispose,
    update: (id: string) =>
      view?.update?.({
        props: { documentId: id },
        signal: new AbortController().signal,
        host,
        presented: true,
        mountDefault: () => () => {},
      }),
    click: (selector: string) => query(selector).click(),
    ready: () =>
      vi.waitFor(() => expect(query('[data-region="review"]').dataset.state).toBe("ready")),
    state: () => query('[data-slot="live-state"]').textContent,
    dictated: () =>
      calls
        .filter((call) => call.method === "docreview.annotations.dictate")
        .map((call) => call.params),
    cards: () =>
      [...shadow().querySelectorAll(".remark")].map((card) => [
        card.querySelector(".remark-tool")!.textContent,
        card.querySelector(".remark-body")!.textContent,
      ]),
    quotes: () => [...shadow().querySelectorAll(".remark-quote")].map((line) => line.textContent),
    /** Text offset of a rendered mark inside the document pane. */
    markOffset(annotationId: string) {
      const mark = query(`mark[data-annotation-id="${annotationId}"]`);
      const before = dom.window.document.createRange();
      before.selectNodeContents(query("#doc"));
      before.setEndBefore(mark);
      return before.toString().length;
    },
  };
}

async function annotationAt(ui: Awaited<ReturnType<typeof setup>>, start: number) {
  const annotations = await ui.service.listAnnotations(ui.documentId);
  return annotations.find(
    (entry) => entry.anchor.kind === "text-quote" && entry.anchor.range?.start === start,
  );
}

it("binds live speech to the target of its capture time and saves it in spoken order", async () => {
  const ui = await setup();
  await ui.ready();
  // A loaded review never opens the microphone by itself.
  expect(ui.mic.requests).toBe(0);
  ui.click("#live-toggle");
  await vi.waitFor(() => expect(ui.state()).toBe("Listening"));
  expect(ui.query('[data-slot="live-target-label"]').textContent).toBe("To general notes");

  ui.relay.heard.push("Overall the tone is fine.");
  ui.speak();
  await vi.waitFor(() => expect(ui.relay.audio.get("talk-0")).toBeGreaterThan(0));
  ui.emit({ transcriptionSessionId: "talk-0", type: "partial", text: "Overall the" });
  expect(ui.query('[data-slot="live-interim"]').textContent).toBe("Overall the");
  // The pause closes the segment, so its text lands while recording goes on.
  ui.pause();
  await vi.waitFor(() =>
    expect(ui.cards()).toEqual([["General note", "Overall the tone is fine."]]),
  );
  expect(ui.mic.tracks[0]!.stop).not.toHaveBeenCalled();

  // The second of two identical sentences is marked at once and becomes the target.
  ui.select(SECOND);
  await vi.waitFor(async () => expect(await annotationAt(ui, SECOND.start)).toBeDefined());
  const second = (await annotationAt(ui, SECOND.start))!;
  expect(second).toMatchObject({ tool: "highlight", via: "session-audio", body: "" });
  await vi.waitFor(() =>
    expect(ui.query("mark[data-target]").dataset.annotationId).toBe(second.id),
  );
  expect(ui.markOffset(second.id)).toBe(SECOND.start);

  // Its provider finishes late; the next passage is selected while it is still working.
  ui.relay.heard.push("Second sentence is redundant.", "First sentence stays.");
  ui.relay.hold.add(1);
  ui.speak();
  await vi.waitFor(() => expect(ui.relay.audio.get("talk-1")).toBeGreaterThan(0));
  ui.emit({ transcriptionSessionId: "talk-1", type: "partial", text: "Second sentence" });
  expect(ui.query(`mark[data-annotation-id="${second.id}"]`).dataset.live).toBe("Second sentence");
  ui.select(FIRST);
  await vi.waitFor(async () => expect(await annotationAt(ui, FIRST.start)).toBeDefined());
  const first = (await annotationAt(ui, FIRST.start))!;
  ui.speak();
  await vi.waitFor(() => expect(ui.relay.created).toHaveLength(3));
  ui.pause();
  // The first passage's final is in and shown at its quote, but it waits for the slower one.
  await vi.waitFor(() =>
    expect(ui.query(`mark[data-annotation-id="${first.id}"]`).dataset.live).toBe(
      "First sentence stays.",
    ),
  );
  expect(ui.dictated()).toHaveLength(1);
  // The late result arrives while another passage is the target; it keeps its own.
  ui.relay.held.get("talk-1")!();
  await vi.waitFor(() => expect(ui.dictated()).toHaveLength(3));
  expect(ui.dictated().map((call) => call.annotationId ?? "general")).toEqual([
    "general",
    second.id,
    first.id,
  ]);
  await vi.waitFor(async () =>
    expect((await annotationAt(ui, FIRST.start))?.body).toBe("First sentence stays."),
  );
  expect((await annotationAt(ui, SECOND.start))?.body).toBe("Second sentence is redundant.");
  expect(await annotationAt(ui, FIRST.start)).toMatchObject({ tool: "comment" });
  // The cards say which of the identical sentences each remark belongs to.
  expect(ui.quotes()).toEqual([
    "\u201cThe term ends.\u201d (2 of 2)",
    "\u201cThe term ends.\u201d (1 of 2)",
  ]);
  ui.click("#live-toggle");
  expect(ui.released()).toBe(true);
  expect(ui.mic.contexts.every((context) => context.closed)).toBe(true);
  await vi.waitFor(() => expect(ui.state()).toBe("Microphone off"));
  expect(ui.query(`mark[data-annotation-id="${first.id}"]`).className).toBe("mark mark-comment");
});

it("mark & speak opens the microphone on a selection, saves after a pause and stays armed", async () => {
  const ui = await setup();
  await ui.ready();
  ui.click("#mark-toggle");
  expect(ui.query("#mark-toggle").getAttribute("aria-pressed")).toBe("true");
  expect(ui.state()).toBe("Armed: select text, then speak");
  expect(ui.mic.requests).toBe(0);

  ui.relay.heard.push("Cut this.", "Keep this one.");
  for (const [index, passage] of [FIRST, SECOND].entries()) {
    ui.select(passage);
    await vi.waitFor(() => expect(ui.state()).toBe("Listening"));
    expect(ui.mic.requests).toBe(index + 1);
    ui.speak();
    ui.pause();
    await vi.waitFor(() => expect(ui.state()).toBe("Armed: select text, then speak"));
    expect(ui.released()).toBe(true);
  }
  // A saved remark enables Einarbeiten while Mark & speak stays armed.
  expect((ui.query("#revise") as HTMLButtonElement).disabled).toBe(false);
  expect(await annotationAt(ui, FIRST.start)).toMatchObject({
    body: "Cut this.",
    via: "dictation",
  });
  expect(await annotationAt(ui, SECOND.start)).toMatchObject({
    body: "Keep this one.",
    via: "dictation",
  });
  ui.click("#mark-toggle");
  expect(ui.state()).toBe("Microphone off");
});

it("enables Einarbeiten during live speech and saves the open segment before sending the agent", async () => {
  const ui = await setup();
  await ui.ready();
  expect((ui.query("#revise") as HTMLButtonElement).disabled).toBe(true);
  ui.click("#live-toggle");
  await vi.waitFor(() => expect(ui.state()).toBe("Listening"));

  ui.relay.heard.push("Overall the tone is fine.");
  ui.speak();
  await vi.waitFor(() => expect(ui.relay.audio.get("talk-0")).toBeGreaterThan(0));
  ui.pause();
  await vi.waitFor(() =>
    expect(ui.cards()).toEqual([["General note", "Overall the tone is fine."]]),
  );
  // Still listening: the first saved remark is enough, no reload.
  expect(ui.state()).toBe("Listening");
  expect((ui.query("#revise") as HTMLButtonElement).disabled).toBe(false);
  expect(ui.query("#revise").title).not.toContain("Stop speech");

  ui.select(FIRST);
  await vi.waitFor(async () => expect(await annotationAt(ui, FIRST.start)).toBeDefined());
  ui.relay.heard.push("The second sentence should change.");
  ui.speak();
  await vi.waitFor(() => expect(ui.relay.created).toHaveLength(2));
  expect(ui.dictated()).toHaveLength(1);

  // The microphone is still open with an unfinished segment when Einarbeiten is clicked.
  ui.click("#revise");
  await vi.waitFor(() => expect(ui.chatSent).toHaveLength(1));
  expect(ui.released()).toBe(true);
  expect(ui.state()).toBe("Microphone off");
  expect((await annotationAt(ui, FIRST.start))?.body).toBe("The second sentence should change.");
  const sent = chatSentOf(ui);
  const bodies = sent.map((entry) => (entry as { body?: string }).body);
  expect(bodies).toContain("Overall the tone is fine.");
  expect(bodies).toContain("The second sentence should change.");
  // The open segment was stored before the agent request left.
  expect(
    ui.dictated().filter((call) => call.text === "The second sentence should change."),
  ).toHaveLength(1);
  expect(ui.openSession).toHaveBeenCalledOnce();
  expect(ui.chatSent[0]!.params.message).toEqual(expect.stringContaining("docreview_revise"));
});

function chatSentOf(ui: Awaited<ReturnType<typeof setup>>) {
  return ui.chatSent[0]!.annotations as { body?: string }[];
}

it("does not start Einarbeiten when speech could not be saved and keeps the retry visible", async () => {
  const ui = await setup();
  await ui.ready();
  ui.click("#live-toggle");
  await vi.waitFor(() => expect(ui.state()).toBe("Listening"));
  ui.relay.heard.push("This first remark saves.");
  ui.speak();
  await vi.waitFor(() => expect(ui.relay.audio.get("talk-0")).toBeGreaterThan(0));
  ui.pause();
  await vi.waitFor(() => expect(ui.cards()).toHaveLength(1));

  ui.select(FIRST);
  await vi.waitFor(async () => expect(await annotationAt(ui, FIRST.start)).toBeDefined());
  ui.relay.heard.push("This one fails to save.");
  ui.speak();
  await vi.waitFor(() => expect(ui.relay.created).toHaveLength(2));
  ui.failNext("docreview.annotations.dictate");
  ui.click("#revise");
  await vi.waitFor(() =>
    expect(ui.query('[data-slot="writeback-error"]').textContent).toContain("could not be saved"),
  );
  expect(ui.chatSent).toHaveLength(0);
  expect(ui.query("#live-retry").hidden).toBe(false);
});

it("names a blocked microphone and a refused transcription session and releases the microphone", async () => {
  const ui = await setup();
  await ui.ready();
  ui.mic.refuse = "NotAllowedError";
  ui.click("#live-toggle");
  await vi.waitFor(() =>
    expect(ui.query('[data-slot="live-error"] .error-text').textContent).toBe(
      "Microphone access is blocked. Allow the microphone for this page, then start again.",
    ),
  );
  expect(ui.query("#live-toggle").getAttribute("aria-pressed")).toBe("false");

  ui.mic.refuse = "";
  ui.relay.refuse =
    "No configured audio transcription provider is available; check tools.media.models";
  ui.click("#live-toggle");
  await vi.waitFor(() => expect(ui.state()).toBe("Listening"));
  expect(ui.query('[data-slot="live-error"]').hidden).toBe(true);
  ui.speak();
  await vi.waitFor(() =>
    expect(ui.query('[data-slot="live-error"] .error-text').textContent).toBe(
      "Transcription failed: No configured audio transcription provider is available; check tools.media.models",
    ),
  );
  expect(ui.released()).toBe(true);
  expect(ui.state()).toBe("Microphone off");
  expect(ui.dictated()).toEqual([]);
});

it("keeps late speech with its own document and releases the microphone on navigation", async () => {
  const ui = await setup();
  await ui.ready();
  ui.click("#live-toggle");
  await vi.waitFor(() => expect(ui.state()).toBe("Listening"));
  ui.relay.heard.push("About the notes.", "About the other file.");
  ui.relay.hold.add(0);
  ui.speak();
  await vi.waitFor(() => expect(ui.relay.created).toHaveLength(1));
  ui.update(ui.otherId);
  expect(ui.released()).toBe(true);
  expect(ui.state()).toBe("Saving what you said\u2026");
  await ui.ready();
  ui.relay.held.get("talk-0")?.();
  await vi.waitFor(async () =>
    expect((await ui.service.listAnnotations(ui.documentId)).map((entry) => entry.body)).toEqual([
      "About the notes.",
    ]),
  );
  expect(ui.cards()).toEqual([]);

  // Closing the page mid-sentence still saves what was captured.
  ui.click("#live-toggle");
  await vi.waitFor(() => expect(ui.state()).toBe("Listening"));
  ui.speak();
  await vi.waitFor(() => expect(ui.relay.created).toHaveLength(2));
  ui.dispose();
  expect(ui.released()).toBe(true);
  await vi.waitFor(async () =>
    expect((await ui.service.listAnnotations(ui.otherId)).map((entry) => entry.body)).toEqual([
      "About the other file.",
    ]),
  );
});

it("keeps an open edit while speech arrives and never reopens the microphone after a reload", async () => {
  const ui = await setup();
  await ui.ready();
  ui.select(FIRST);
  ui.click("#live-toggle");
  await vi.waitFor(() => expect(ui.state()).toBe("Listening"));
  ui.relay.heard.push("Shorten this.", "And cite the clause.");
  ui.speak();
  ui.pause();
  await vi.waitFor(() => expect(ui.cards()).toEqual([["Comment", "Shorten this."]]));

  ui.click('[data-triage="edited"]');
  const editor = ui.query(".edit-form textarea") as HTMLTextAreaElement;
  editor.value = "Shorten this sentence.";
  ui.speak();
  ui.pause();
  await vi.waitFor(() => expect(ui.dictated()).toHaveLength(2));
  await vi.waitFor(async () =>
    expect((await annotationAt(ui, FIRST.start))?.body).toBe("Shorten this. And cite the clause."),
  );
  // The open form was kept, with the user's unsaved text.
  expect(ui.query(".edit-form textarea") as HTMLTextAreaElement).toBe(editor);
  expect(editor.value).toBe("Shorten this sentence.");
  ui.click("#live-toggle");
  ui.click('.edit-form button[type="submit"]');
  await vi.waitFor(() =>
    expect(ui.cards()).toEqual([["Comment", "Shorten this sentence. And cite the clause."]]),
  );

  const requests = ui.mic.requests;
  ui.dispose();
  ui.mount(ui.documentId);
  await ui.ready();
  expect(ui.cards()).toEqual([["Comment", "Shorten this sentence. And cite the clause."]]);
  expect(ui.query("#live-toggle").getAttribute("aria-pressed")).toBe("false");
  expect(ui.state()).toBe("Microphone off");
  expect(ui.mic.requests).toBe(requests);
});

it("holds a remark's later speech behind a failed save so a retry keeps the spoken order", async () => {
  const ui = await setup();
  await ui.ready();
  ui.select(FIRST);
  ui.click("#live-toggle");
  await vi.waitFor(async () => expect(await annotationAt(ui, FIRST.start)).toBeDefined());
  const mark = (await annotationAt(ui, FIRST.start))!;
  ui.relay.heard.push("First thought.", "Second thought.");
  ui.failNext("docreview.annotations.dictate");
  ui.speak();
  ui.pause();
  await vi.waitFor(() =>
    expect(ui.query('[data-slot="live-error"] .error-text').textContent).toBe(
      "Couldn't save what you said: The Gateway connection dropped.",
    ),
  );
  ui.speak();
  ui.pause();
  // The later segment is final and shown at its quote, but it is not sent ahead of the first.
  await vi.waitFor(() =>
    expect(ui.query(`mark[data-annotation-id="${mark.id}"]`).dataset.live).toBe("Second thought."),
  );
  expect(ui.dictated()).toHaveLength(1);
  ui.click("#live-toggle");
  ui.click("#live-retry");
  await vi.waitFor(async () =>
    expect((await annotationAt(ui, FIRST.start))?.body).toBe("First thought. Second thought."),
  );
  expect(ui.query("#live-retry").hidden).toBe(true);
  expect(ui.query('[data-slot="live-error"]').hidden).toBe(true);
});

it("keeps the spoken order when the same passage is selected again after a failed save", async () => {
  const ui = await setup();
  await ui.ready();
  ui.select(FIRST);
  ui.click("#live-toggle");
  await vi.waitFor(async () => expect(await annotationAt(ui, FIRST.start)).toBeDefined());
  const mark = (await annotationAt(ui, FIRST.start))!;
  ui.relay.heard.push("First thought.", "Second thought.", "Overall fine.");
  ui.failNext("docreview.annotations.dictate");
  ui.speak();
  ui.pause();
  await vi.waitFor(() => expect(ui.query("#live-retry").hidden).toBe(false));
  ui.click("#live-general");
  expect(ui.query('[data-slot="live-target-label"]').textContent).toBe("To general notes");
  ui.select(FIRST);
  await vi.waitFor(() => expect(ui.query("mark[data-target]").dataset.annotationId).toBe(mark.id));
  ui.speak();
  ui.pause();
  // Another place is not held behind the failed remark; its save also shows the earlier one went through.
  ui.click("#live-general");
  ui.speak();
  ui.pause();
  await vi.waitFor(() => expect(ui.cards()).toContainEqual(["General note", "Overall fine."]));
  expect(ui.dictated().map((call) => call.text)).toEqual(["First thought.", "Overall fine."]);
  expect(ui.query(`mark[data-annotation-id="${mark.id}"]`).dataset.live).toBe("Second thought.");
  ui.click("#live-toggle");
  ui.click("#live-retry");
  await vi.waitFor(async () =>
    expect((await annotationAt(ui, FIRST.start))?.body).toBe("First thought. Second thought."),
  );
  expect(ui.dictated().filter((call) => call.annotationId === mark.id)).toMatchObject([
    { text: "First thought.", via: "session-audio" },
    { text: "First thought.", via: "session-audio" },
    { text: "Second thought.", via: "session-audio" },
  ]);
  await vi.waitFor(() =>
    expect(ui.query(`mark[data-annotation-id="${mark.id}"]`).dataset.live).toBeUndefined(),
  );
  expect(ui.query("#live-retry").hidden).toBe(true);
});

it("releases the microphone on a failed audio graph or an ended device, but not for an earlier recording's late failure", async () => {
  const ui = await setup();
  await ui.ready();
  const error = () => ui.query('[data-slot="live-error"] .error-text').textContent;
  ui.mic.breakGraph = true;
  ui.click("#live-toggle");
  await vi.waitFor(() => expect(error()).toBe("The audio graph could not be built."));
  expect(ui.released()).toBe(true);
  expect(ui.query("#live-toggle").getAttribute("aria-pressed")).toBe("false");

  ui.click("#live-toggle");
  await vi.waitFor(() => expect(ui.state()).toBe("Listening"));
  ui.endTrack();
  await vi.waitFor(() =>
    expect(error()).toBe("The microphone stopped. Start again when it's available."),
  );
  expect(ui.state()).toBe("Microphone off");
  expect(ui.query("#live-toggle").getAttribute("aria-pressed")).toBe("false");

  ui.click("#live-toggle");
  await vi.waitFor(() => expect(ui.state()).toBe("Listening"));
  ui.relay.hold.add(0);
  ui.speak();
  await vi.waitFor(() => expect(ui.relay.created).toHaveLength(1));
  ui.click("#live-toggle");
  ui.click("#live-toggle");
  await vi.waitFor(() => expect(ui.state()).toBe("Listening"));
  // The first recording's provider fails while the second one is running.
  ui.emit({ transcriptionSessionId: "talk-0", type: "error", message: "provider dropped" });
  await vi.waitFor(() => expect(error()).toBe("Transcription failed: provider dropped"));
  expect(ui.state()).toBe("Listening");
  expect(ui.query("#live-toggle").getAttribute("aria-pressed")).toBe("true");
  expect(ui.mic.tracks.at(-1)!.stop).not.toHaveBeenCalled();
  ui.click("#live-toggle");
  expect(ui.released()).toBe(true);
});

it("keeps speech whose close outlives the request deadline and never saves an unconfirmed partial", async () => {
  const ui = await setup();
  await ui.ready();
  ui.click("#live-toggle");
  await vi.waitFor(() => expect(ui.state()).toBe("Listening"));
  // The client's request deadline passes, but the relay still finalizes and closes.
  ui.relay.heard.push("Slow but complete.");
  ui.relay.hold.add(0);
  ui.relay.deadline.add(0);
  ui.speak();
  ui.pause();
  await vi.waitFor(() => expect(ui.relay.held.has("talk-0")).toBe(true));
  ui.relay.held.get("talk-0")!();
  await vi.waitFor(() => expect(ui.cards()).toEqual([["General note", "Slow but complete."]]));

  // The relay never confirms the end: the partial stays unsaved and is named.
  ui.relay.hold.add(1);
  ui.speak();
  await vi.waitFor(() => expect(ui.relay.audio.get("talk-1")).toBeGreaterThan(0));
  ui.emit({ transcriptionSessionId: "talk-1", type: "partial", text: "Half a sent" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    ui.click("#live-toggle");
    await vi.waitFor(() => expect(ui.relay.held.has("talk-1")).toBe(true));
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    await vi.advanceTimersByTimeAsync(20_000);
  } finally {
    vi.useRealTimers();
  }
  await vi.waitFor(() =>
    expect(ui.query('[data-slot="live-error"] .error-text').textContent).toBe(
      "The Gateway didn't finish transcribing in time. It wasn't saved: “Half a sent”",
    ),
  );
  expect(ui.dictated()).toHaveLength(1);
  expect(ui.query('[data-slot="live-interim"]').textContent).toBe("");
  expect(ui.state()).toBe("Microphone off");
});

it("keeps a spoken remark on the second of two identical Word sentences through write-back", async () => {
  const ui = await setup({ word: true });
  await ui.ready();
  const quote = "The term ends.";
  const second = ui.query("#doc").textContent!.lastIndexOf(quote);
  ui.click("#mark-toggle");
  ui.select({ start: second, end: second + quote.length });
  await vi.waitFor(() => expect(ui.state()).toBe("Listening"));
  ui.relay.heard.push("Drop the repeat.");
  ui.speak();
  ui.pause();
  await vi.waitFor(() => expect(ui.state()).toBe("Armed: select text, then speak"));
  const [remark] = await ui.service.listAnnotations(ui.documentId);
  expect(remark).toMatchObject({
    tool: "comment",
    body: "Drop the repeat.",
    anchor: { kind: "office-range", part: "word/document.xml", start: second, quote },
  });
  expect(ui.markOffset(remark!.id)).toBe(second);
  expect(ui.quotes()).toEqual(["“The term ends.” (2 of 2)"]);

  expect(remark!.triage).toBe("accepted");
  const revision = await ui.service.prepareRevision({ documentId: ui.documentId });
  expect(revision.appliedAnnotationIds).toEqual([remark!.id]);
  const written = await fs.readFile(
    path.join(
      ui.base,
      "store/documents",
      ui.documentId,
      "revisions",
      revision.id,
      "payload/terms.docx",
    ),
  );
  const xml = await readDocxPart(new Uint8Array(written), "word/document.xml");
  const before = xml.slice(0, xml.indexOf("<w:commentRangeStart")).replace(/<[^>]+>/gu, "");
  expect(before).toBe("The term ends. ");
  // Offsets that do not hold the quoted Word text are refused, not misplaced.
  await expect(
    ui.service.createAnnotation({
      documentId: ui.documentId,
      tool: "highlight",
      part: "word/document.xml",
      start: second - 1,
      end: second - 1 + quote.length,
      quote,
    }),
  ).rejects.toThrow(/not at that place in the current Word text/);
});

it("keeps an open edit and its unsaved text when another remark is triaged", async () => {
  const ui = await setup();
  const remark = (range: { start: number; end: number }, body: string) =>
    ui.service.createAnnotation({
      documentId: ui.documentId,
      tool: "comment",
      body,
      origin: "agent",
      quote: "The term ends.",
      range,
    });
  const first = await remark(FIRST, "Remark A");
  const second = await remark(SECOND, "Remark B");
  ui.dispose();
  ui.mount(ui.documentId);
  await ui.ready();
  const card = (id: string) => `.remark[data-annotation-id="${id}"]`;
  ui.click(`${card(first.id)} [data-triage="edited"]`);
  const editor = ui.query(`${card(first.id)} .edit-form textarea`) as HTMLTextAreaElement;
  editor.value = "Remark A, not saved yet";
  ui.click(`${card(second.id)} [data-triage="accepted"]`);
  await vi.waitFor(() =>
    expect(
      ui.query(`${card(second.id)} [data-triage="accepted"]`).getAttribute("aria-pressed"),
    ).toBe("true"),
  );
  expect(ui.query(`${card(first.id)} .edit-form textarea`)).toBe(editor);
  expect(editor.value).toBe("Remark A, not saved yet");
  ui.click(`${card(first.id)} .edit-form button[type="submit"]`);
  await vi.waitFor(() =>
    expect(ui.query(`${card(first.id)} .remark-body`).textContent).toBe("Remark A, not saved yet"),
  );
  expect(ui.query(`${card(first.id)} .edit-form`).hidden).toBe(true);
});
