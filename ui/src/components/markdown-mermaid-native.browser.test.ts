import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, assert, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { NativeMermaidWindow } from "../../../packages/mermaid-renderer/src/native.ts";
import peleScriptUrl from "../../../packages/mermaid-renderer/src/pele-script-url.ts";
import "../../../packages/mermaid-renderer/src/native.ts";
import { createDeferred } from "../../../test/helpers/promise.ts";
import { parsePassiveSvg, theme } from "./markdown-mermaid.test-support.ts";

declare const window: NativeMermaidWindow;

type NativeReply = {
  id: string;
  success: boolean;
  svg?: string;
  widthCssPx?: number;
  heightCssPx?: number;
  error?: string;
  retryable?: boolean;
};

let replies: NativeReply[];
let diagram: HTMLElement;

const render = (id: string, source: string, widthCssPx = 320) =>
  window.renderMermaid({ id, source, widthCssPx, theme });
function expectFailure(index: number, id: string, retryable: boolean, error?: string) {
  expect(replies[index]).toMatchObject({
    id,
    success: false,
    retryable,
    ...(error ? { error } : {}),
  });
  expect(diagram.querySelector("img")).toBeNull();
}
async function expectRecovery(source: string, index: number) {
  await render("recovered", source);
  expect(replies[index]).toMatchObject({ id: "recovered", success: true, widthCssPx: 320 });
  expect(diagram.querySelector("img")?.complete).toBe(true);
}

beforeAll(async () => {
  const response = await fetch(peleScriptUrl);
  expect(response.ok).toBe(true);
  await response.arrayBuffer();
});

beforeEach(() => {
  replies = [];
  diagram = document.createElement("div");
  diagram.id = "diagram";
  document.body.append(diagram);
  window.ChatMermaidBridge = {
    postMessage(message) {
      replies.push(JSON.parse(message) as NativeReply);
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  window.dispatchEvent(new PageTransitionEvent("pagehide"));
  delete window.ChatMermaidBridge;
  diagram.remove();
});

it("delivers ordered passive images at the requested viewport width", async () => {
  await Promise.all([
    render("first", "flowchart LR\nA[First] --> B[Diagram]", 512),
    render("second", "sequenceDiagram\nAlice->>Bob: Ready", 384),
  ]);
  for (const reply of replies) {
    expect(reply.success, reply.error).toBe(true);
    expect(reply.heightCssPx).toBeGreaterThan(0);
    parsePassiveSvg(reply.svg!);
  }
  expect(replies.map((reply) => [reply.id, reply.widthCssPx])).toEqual([
    ["first", 512],
    ["second", 384],
  ]);
  const image = diagram.querySelector("img")!;
  expect(image).toMatchObject({ complete: true, width: 384 });
  expect(image.naturalWidth).toBeGreaterThan(0);
  const frame = document.querySelector<HTMLIFrameElement>("iframe[sandbox='allow-scripts']")!;
  expect(frame.contentDocument).toBeNull();
});

it("keeps a small diagram at layout scale within the iPad physical bitmap cap", async () => {
  await render("ipad", "flowchart TD\nDraft --> Review\nReview --> Ship", 694);
  const reply = replies[0];
  assert.isDefined(reply);
  expect(reply.success, reply.error).toBe(true);
  const root = new DOMParser().parseFromString(reply.svg!, "image/svg+xml").querySelector("svg")!;
  const image = diagram.querySelector("img")!;
  expect(image.height).toBe(Math.ceil(root.viewBox.baseVal.height));
  expect(image.width * image.height * 2 ** 2).toBeLessThanOrEqual(4_194_304);
  expect(image.style.objectFit).toBe("contain");
});

it("keeps syntax and raster-limit failures permanent and renders the next request", async () => {
  const source = "flowchart TB\nA[One] --> B[Two] --> C[Three] --> D[Four] --> E[Five] --> F[Six]";
  await render("oversized", source, 8_192);
  expect(replies).toEqual([
    {
      id: "oversized",
      success: false,
      error: "Diagram image is too large.",
      retryable: false,
      tooLarge: true,
    },
  ]);
  expectFailure(0, "oversized", false);
  await render("invalid", "flowchart LR\nA -->");
  expectFailure(1, "invalid", false);
  expect(replies[1]).not.toHaveProperty("tooLarge");
  await expectRecovery(source, 2);
});

it.each([
  ["edge", `flowchart TD${"\nR-->N".repeat(201)}`],
  ["output", `sequenceDiagram${"\nA->>B:x".repeat(2_400)}`],
  ["source", `flowchart TD\nA[${"x".repeat(20_000)}]`],
])("reports a diagram over the %s limit as too large", async (id, source) => {
  await render(id, source);
  expectFailure(0, id, false);
  expect(replies[0]).toHaveProperty("tooLarge", true);
  await expectRecovery("flowchart LR\nA --> B", 1);
});

it.each(["engine load", "engine render", "image decode"])(
  "reports %s timeouts as retryable and recovers on the next request",
  async (boundary) => {
    const source = "flowchart LR\nA[Waiting] --> B[Ready]";
    const deadline = boundary === "image decode" ? 5_000 : 15_000;
    const stalled = createDeferred();
    const decoding = createDeferred();
    if (boundary === "engine load") {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "srcdoc")!;
      vi.spyOn(HTMLIFrameElement.prototype, "srcdoc", "set").mockImplementation(function (
        this: HTMLIFrameElement,
      ) {
        descriptor.set!.call(this, "<!doctype html><html></html>");
        stalled.resolve();
      });
    } else if (boundary === "engine render") {
      // oxlint-disable-next-line typescript/unbound-method -- Reflect.apply preserves each port's receiver.
      const postMessage = MessagePort.prototype.postMessage;
      vi.spyOn(MessagePort.prototype, "postMessage").mockImplementation(function (
        this: MessagePort,
        ...args
      ) {
        if (asRecord(args[0]).source !== source) {
          return Reflect.apply(postMessage, this, args);
        }
        stalled.resolve();
      });
    } else {
      vi.spyOn(HTMLImageElement.prototype, "decode").mockImplementationOnce(() => {
        stalled.resolve();
        return decoding.promise;
      });
    }

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const schedule = vi.spyOn(window, "setTimeout");
    let settled = false;
    let pending: Promise<void> | undefined;
    try {
      pending = render("timeout", source).finally(() => {
        settled = true;
      });
      await stalled.promise;
      expect(schedule).toHaveBeenLastCalledWith(expect.any(Function), deadline);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(settled).toBe(false);
      expect(replies).toEqual([]);
      expect(diagram.querySelector("img")).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      await pending;
      expectFailure(0, "timeout", true);
    } finally {
      try {
        decoding.resolve();
        if (pending && !settled) {
          window.dispatchEvent(new PageTransitionEvent("pagehide"));
          await pending;
        }
      } finally {
        vi.restoreAllMocks();
        vi.useRealTimers();
      }
    }
    await expectRecovery(source, 1);
  },
  30_000,
);

it.each([
  ["decode", new DOMException("Image decoder unavailable", "EncodingError"), undefined],
  ["unicode-error", new Error(`${"x".repeat(999)}🤖`), "x".repeat(999)],
] as const)(
  "reports %s failures as retryable with safe error text, then recovers",
  async (id, error, text) => {
    vi.spyOn(HTMLImageElement.prototype, "decode").mockRejectedValueOnce(error);
    const source = "flowchart LR\nA --> B";
    await render(id, source);
    expectFailure(0, id, true, text);
    await expectRecovery(source, 1);
  },
);
