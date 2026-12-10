import { createContext, Script } from "node:vm";
import type {
  MeetingTranscriptLine as CaptionLine,
  MeetingTranscriptSnapshot,
} from "openclaw/plugin-sdk/meeting-runtime";
import { assert, expect } from "vitest";
import { meetTranscriptScript } from "./google-meet-caption-scripts.js";
import { meetStatusScript } from "./google-meet-page-scripts.js";

const MEETING_URL = "https://meet.google.com/abc-defg-hij";
type Transcript = Required<MeetingTranscriptSnapshot> & { sessionMatched: boolean };

export class CaptionNode {
  children: CaptionNode[] = [];
  disabled = false;
  click = () => {};

  constructor(
    public textContent: string,
    private attributes: Record<string, string> = {},
    public parentElement: CaptionNode | null = null,
  ) {}

  get innerText() {
    return this.renderedText();
  }

  renderedText(): string {
    return this.children.length > 0
      ? this.children.map((child) => child.renderedText()).join("\n")
      : this.textContent;
  }

  append(...nodes: CaptionNode[]) {
    for (const node of nodes) {
      node.parentElement = this;
      this.children.push(node);
    }
    return this;
  }

  querySelectorAll(selector: string): CaptionNode[] {
    expect(selector).toBe('[aria-hidden="true"]');
    return this.children.flatMap((child) => [
      ...(child.getAttribute("aria-hidden") === "true" ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }

  getAttribute = (name: string) => this.attributes[name] ?? null;

  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }

  closest(selector: string): CaptionNode | null {
    if (selector !== "[data-is-self]") {
      return null;
    }
    return this.getAttribute("data-is-self") !== null
      ? this
      : (this.parentElement?.closest(selector) ?? null);
  }
}

export function captionBlock(speaker: string, text: string, icon?: string) {
  const header = new CaptionNode("").append(
    ...(icon ? [new CaptionNode("").append(new CaptionNode(icon, { "aria-hidden": "true" }))] : []),
    new CaptionNode(speaker),
  );
  return new CaptionNode("").append(header, new CaptionNode(text));
}

export function captionRegion(...blocks: CaptionNode[]) {
  return new CaptionNode("", { role: "region", "aria-label": "Captions" }).append(
    ...blocks,
    new CaptionNode("").append(new CaptionNode("")),
  );
}

export function createCaptionPage(initialRows: CaptionNode[], initialControls: CaptionNode[] = []) {
  let rows = initialRows;
  let controls = initialControls;
  let now = 1_000;
  let nextTimer = 0;
  let nextEpoch = 0;
  const timers = new Map<number, { callback: () => void; delay: number }>();
  const observers = new Map<() => void, { attributes?: boolean; attributeFilter?: string[] }>();
  const windowState: Record<string, unknown> = {};
  const leaveButton = new CaptionNode("", { "aria-label": "Leave call" });
  const context = createContext({
    Date: Object.assign(class extends Date {}, { now: () => now }),
    URL,
    crypto: { randomUUID: () => `epoch-${++nextEpoch}` },
    document: {
      body: { innerText: "Meeting in progress" },
      title: "Meet",
      querySelector: (selector: string) =>
        selector.includes("aria-live") ? (rows[0] ?? null) : null,
      querySelectorAll: (selector: string) =>
        selector === "button"
          ? [leaveButton, ...controls]
          : selector.includes("aria-live")
            ? rows
            : [],
    },
    location: { href: MEETING_URL, hostname: "meet.google.com" },
    MutationObserver: class {
      constructor(private callback: () => void) {}

      observe = (_target: unknown, options: { attributes?: boolean; attributeFilter?: string[] }) =>
        observers.set(this.callback, options);
      disconnect = () => observers.delete(this.callback);
    },
    setTimeout: (callback: () => void, delay: number) => {
      timers.set(++nextTimer, { callback, delay });
      return nextTimer;
    },
    clearTimeout: (id: number) => timers.delete(id),
    window: windowState,
  });
  const run = (script: string) =>
    (new Script(`(${script})`).runInContext(context) as () => unknown)();
  return {
    async poll(sessionId = "session-1", { readOnly = true } = {}) {
      return JSON.parse(
        (await run(
          meetStatusScript({
            allowMicrophone: false,
            autoJoin: false,
            captionSessionId: sessionId,
            captureCaptions: true,
            guestName: "Meeting Assistant",
            readOnly,
          }),
        )) as string,
      ) as { captioning: boolean; captionsEnabledAttempted: boolean; notes: string[] };
    },
    setControls(nextControls: CaptionNode[]) {
      controls = nextControls;
    },
    read: (finalize = false, sessionId = "session-1") =>
      JSON.parse(
        run(meetTranscriptScript(MEETING_URL, sessionId, finalize)) as string,
      ) as Transcript,
    show(nextRows: CaptionNode[]) {
      rows = nextRows;
      observers.forEach((_options, notify) => notify());
    },
    markSelf(row: CaptionNode, marker: string) {
      row.setAttribute("data-is-self", marker);
      for (const [notify, options] of observers) {
        if (options.attributes && options.attributeFilter?.includes("data-is-self")) {
          notify();
        }
      }
    },
    advance: (milliseconds: number) => (now += milliseconds),
    settle() {
      expect(timers.size).toBeGreaterThan(0);
      // Callbacks may schedule another timer; settle only the current snapshot.
      for (const [id, timer] of Array.from(timers)) {
        timers.delete(id);
        now += timer.delay;
        timer.callback();
      }
    },
    reload() {
      timers.clear();
      observers.clear();
      delete windowState["__openclawMeetCaptions"];
    },
  };
}

export function onlyLine(lines: CaptionLine[]): CaptionLine {
  const line = lines[0];
  assert(lines.length === 1 && line, "Expected one captured caption");
  return line;
}

export function onlySourcedLine(lines: CaptionLine[]) {
  const line = onlyLine(lines);
  assert(line.source, "Expected caption source identity");
  return { ...line, source: line.source };
}
