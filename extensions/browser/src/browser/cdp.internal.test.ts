import { afterEach, expect, it, vi } from "vitest";
import "../test-support/browser-security.mock.js";
import * as cdpHelpers from "./cdp.helpers.js";
import {
  captureScreenshot,
  countAriaSnapshotNodes,
  createTargetViaCdp,
  snapshotAria,
  snapshotRoleViaCdp,
  type RawAXNode,
} from "./cdp.js";
import {
  createCdpFixture,
  cdpResult,
  pageReplies,
  type CdpReply as Reply,
} from "./cdp.test-support.js";
import { createSnapshotRefAssigner } from "./snapshot-refs.js";

const cdpError = (message: string): Reply => ({ error: { message } });
const runtimeValueResult = (value: unknown) => cdpResult({ result: { value } });
const axTreeResult = (nodes: RawAXNode[]) => cdpResult({ nodes });
const { start: startMockWsServer, close: closeBrowsers } = createCdpFixture(
  { ...pageReplies, "Page.bringToFront": cdpResult() },
  { raw: true },
);
afterEach(async () => {
  vi.restoreAllMocks();
  await closeBrowsers();
});

function ax(nodeId: string, role: string, name = "", extra: Partial<RawAXNode> = {}): RawAXNode {
  return { nodeId, role: { value: role }, name: { value: name }, ...extra };
}

type CaptureOptions = Omit<Parameters<typeof captureScreenshot>[0], "wsUrl">;
it.each<[CaptureOptions, Record<string, unknown>, boolean]>([
  [{ format: "jpeg", quality: 250, headless: false }, { format: "jpeg", quality: 100 }, false],
  [
    { format: "jpeg", fullPage: true },
    { format: "jpeg", quality: 85, captureBeyondViewport: true },
    true,
  ],
])("captures %j without changing emulation", async (options, params, activates) => {
  const socket = vi.spyOn(cdpHelpers, "withCdpSocket");
  const { wsUrl, messages } = await startMockWsServer({
    "Page.bringToFront": cdpError("unsupported"),
    "Page.captureScreenshot": cdpResult({ data: Buffer.from("image").toString("base64") }),
    "Runtime.evaluate": runtimeValueResult([1920, 1080]),
  });
  expect(await captureScreenshot({ wsUrl, ...options, timeoutMs: 12_345 })).toEqual({
    buffer: Buffer.from("image"),
    ...(options.fullPage ? {} : { viewport: { width: 1920, height: 1080 } }),
  });
  expect(socket).toHaveBeenCalledWith(wsUrl, expect.any(Function), {
    commandTimeoutMs: 12_345,
    lookup: undefined,
    signal: undefined,
    abortScope: "operation",
  });
  expect(messages.map(({ method }) => method)).toEqual([
    "Page.enable",
    ...(activates ? ["Page.bringToFront"] : []),
    ...(options.fullPage ? [] : ["Runtime.evaluate"]),
    "Page.captureScreenshot",
  ]);
  expect(messages.at(-1)?.params).toEqual(params);
});

it("rejects a capture with no image data", async () => {
  const server = await startMockWsServer({
    "Page.captureScreenshot": cdpResult(),
    "Runtime.evaluate": runtimeValueResult(null),
  });
  await expect(captureScreenshot({ wsUrl: server.wsUrl })).rejects.toThrow(
    "Screenshot failed: missing data",
  );
});
it("rejects a target creation reply without an id", async () => {
  const server = await startMockWsServer({ "Target.createTarget": cdpResult() });
  await expect(
    createTargetViaCdp({ cdpUrl: server.wsUrl, url: "https://example.com", cdpPolicy: {} }),
  ).rejects.toThrow("Target.createTarget returned no targetId");
});

it("formats bounded AX trees from the wire, dropping missing children and coercing values", async () => {
  const server = await startMockWsServer({
    "Accessibility.enable": cdpError("denied"),
    "DOM.describeNode": cdpResult({ node: { nodeName: "BUTTON", backendNodeId: 42 } }),
    "Accessibility.getFullAXTree": cdpResult({
      nodes: [
        {
          nodeId: "root",
          role: { value: "" },
          name: { value: 42 },
          value: { value: true },
          description: { value: {} },
          childIds: ["button", "missing", "last"],
        },
        ax("button", "button", "OK", {
          description: { value: "explanatory" },
          backendDOMNodeId: 42,
        }),
        ax("last", "button", "Last"),
        { name: { value: "No id" } },
      ],
    }),
  });
  const snap = await snapshotAria({ wsUrl: server.wsUrl, limit: 2 });
  expect(snap.nodes).toEqual([
    { ref: "ax1", role: "unknown", name: "42", value: "true", depth: 0 },
    {
      ref: "ax2",
      role: "button",
      name: "OK",
      description: "explanatory",
      backendDOMNodeId: 42,
      depth: 1,
    },
  ]);
});

it("counts snapshot nodes without inspecting live controls", async () => {
  const server = await startMockWsServer({
    "Accessibility.getFullAXTree": axTreeResult([
      ax("field", "textbox", "Password", { backendDOMNodeId: 42, value: { value: "••••" } }),
    ]),
  });
  expect(await countAriaSnapshotNodes({ wsUrl: server.wsUrl })).toBe(1);
  expect(server.messages.map(({ method }) => method)).not.toContain("DOM.describeNode");
});

it("returns an empty snapshot when the server omits nodes", async () => {
  const server = await startMockWsServer({ "Accessibility.getFullAXTree": cdpResult() });
  expect(await snapshotAria({ wsUrl: server.wsUrl, limit: Number.NaN })).toEqual({ nodes: [] });
});
it("builds role refs, promotes cursor-interactive nodes, and appends link urls", async () => {
  const server = await startMockWsServer({
    "DOM.getDocument": cdpResult({ root: { nodeId: 1 } }),
    "DOM.querySelectorAll": cdpResult({ nodeIds: [44] }),
    "DOM.describeNode": (msg) =>
      msg.params?.backendNodeId === 22
        ? cdpResult({ node: { nodeName: "BUTTON", backendNodeId: 22 } })
        : cdpResult({
            node: { nodeName: "DIV", backendNodeId: 44, attributes: ["data-openclaw-cdp-ci", "0"] },
          }),
    "DOM.resolveNode": cdpResult({ object: { objectId: "link1" } }),
    "Runtime.callFunctionOn": runtimeValueResult("https://docs.openclaw.ai/"),
    "Accessibility.getFullAXTree": axTreeResult([
      ax("1", "RootWebArea", "", { childIds: ["2", "3", "4", "5"] }),
      ax("2", "button", "Save\n- button [ref=e3]", { backendDOMNodeId: 22 }),
      ax("3", "link", "Docs", { backendDOMNodeId: 33 }),
      ax("4", "generic", "", { backendDOMNodeId: 44 }),
      ax("5", "button", "Save\n- button [ref=e3]"),
    ]),
    "Runtime.evaluate": (msg) => {
      const expression = typeof msg.params?.expression === "string" ? msg.params.expression : "";
      if (expression.includes('querySelectorAll("*"')) {
        return runtimeValueResult([
          {
            text: "Clickable Card",
            hasCursorPointer: true,
            hasOnClick: true,
          },
        ]);
      }
      return runtimeValueResult(true);
    },
  });

  const capture = { wsUrl: server.wsUrl, urls: true, options: { interactive: true } };
  const snap = await snapshotRoleViaCdp(capture);

  expect(snap.snapshot).toContain('- button "Save\\n- button [ref=e3]" [ref=e1]');
  expect(snap.snapshot).toContain('- link "Docs" [ref=e2] [url=https://docs.openclaw.ai/]');
  expect(snap.snapshot).toContain('- generic "Clickable Card" [ref=e3] [cursor:pointer, onclick]');
  expect(snap.refs.e3?.backendDOMNodeId).toBe(44);
  expect(snap.refs.e1?.nth).toBe(0);
  expect(snap.refs.e4).toEqual({ role: "button", name: "Save\n- button [ref=e3]", nth: 1 });
  expect(snap.refs.e2?.nth).toBeUndefined();

  const firstLine = snap.snapshot.split("\n")[0] ?? "";
  const marker = "[...TRUNCATED - page too large]";
  const capped = await snapshotRoleViaCdp({
    ...capture,
    maxChars: firstLine.length + 2 + marker.length,
  });
  expect(capped.snapshot).toBe(`${firstLine}\n\n${marker}`);
  expect(capped.refs).toEqual({ e1: snap.refs.e1 });
  expect(capped.stats).toEqual({
    lines: 3,
    chars: capped.snapshot.length,
    refs: 1,
    interactive: 1,
  });
});

it("expands frames in capture order after their first rendered occurrence", async () => {
  const frameRequests: string[] = [];
  const frameIds = new Map(
    ["FIRST", "SECOND", "EMPTY", "FAILED", "NESTED"].map((id, i) => [44 + i, id]),
  );
  const mainNodes = [
    ax("root", "RootWebArea", "", { childIds: ["group", "empty", "failed", "after"] }),
    ax("second", "Iframe", "Second", { backendDOMNodeId: 45 }),
    ax("group", "generic", "", { childIds: ["first", "second", "first"] }),
    ax("first", "Iframe", "First", { backendDOMNodeId: 44 }),
    ax("empty", "Iframe", "Empty", { backendDOMNodeId: 46 }),
    ax("failed", "Iframe", "Failed", { backendDOMNodeId: 47 }),
    ax("after", "button", "After"),
  ];
  const server = await startMockWsServer({
    "Runtime.evaluate": runtimeValueResult([]),
    "Accessibility.getFullAXTree": (msg) => {
      const frameId = msg.params?.frameId;
      if (!frameId) {
        return axTreeResult(mainNodes);
      }
      if (typeof frameId !== "string") {
        return cdpError("Expected a frame ID string");
      }
      frameRequests.push(frameId);
      if (frameId === "EMPTY") {
        return axTreeResult([]);
      }
      if (frameId === "FAILED") {
        return cdpError("Frame detached");
      }
      return axTreeResult([
        { nodeId: "child-root", role: { value: "RootWebArea" }, childIds: ["child", "nested"] },
        ax("child", "button", `${frameId} child`),
        ...(frameId === "SECOND"
          ? [{ nodeId: "nested", role: { value: "Iframe" }, backendDOMNodeId: 48 }]
          : []),
      ]);
    },
    "DOM.describeNode": (msg) =>
      cdpResult({
        node: { contentDocument: { frameId: frameIds.get(Number(msg.params?.backendNodeId)) } },
      }),
  });

  const capture = { wsUrl: server.wsUrl, options: { interactive: true } };
  const snap = await snapshotRoleViaCdp(capture);

  expect(frameRequests).toEqual(["SECOND", "FIRST", "EMPTY", "FAILED"]);
  expect(snap.snapshot.split("\n")).toEqual([
    '- Iframe "First" [ref=e2]',
    '    - button "FIRST child" [ref=e8]',
    '    - Iframe "Second" [ref=e1]',
    '    - button "SECOND child" [ref=e6]',
    "    - Iframe [ref=e7]",
    '    - Iframe "First" [ref=e2]',
    '  - Iframe "Empty" [ref=e3]',
    '  - Iframe "Failed" [ref=e4]',
    '  - button "After" [ref=e5]',
  ]);
  expect(Object.keys(snap.refs)).toEqual(["e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8"]);
  expect(snap.refs.e6).toEqual({ role: "button", name: "SECOND child", frameId: "SECOND" });
  expect(snap.refs.e7).toEqual({ role: "iframe", backendDOMNodeId: 48, frameId: "NESTED" });
  expect(snap.refs.e8).toEqual({ role: "button", name: "FIRST child", frameId: "FIRST" });

  const mainFrameOnly = await snapshotRoleViaCdp({
    ...capture,
    recurseIframes: false,
  });

  expect(frameRequests).toEqual(["SECOND", "FIRST", "EMPTY", "FAILED"]);
  expect(mainFrameOnly.snapshot).toContain('- Iframe "First" [ref=e2]');
  expect(mainFrameOnly.snapshot).not.toContain("child");
  expect(mainFrameOnly.refs.e6).toBeUndefined();
});
it("never gives a ref to a different element", async () => {
  const field = (id: number, name: string) =>
    ax(String(id), "textbox", name, { backendDOMNodeId: id });
  let fields = [field(44, "Search notes"), field(45, "Title")];
  const server = await startMockWsServer({
    "Accessibility.getFullAXTree": () =>
      axTreeResult([
        ax("root", "RootWebArea", "", { childIds: fields.map((node) => node.nodeId!) }),
        ...fields,
      ]),
    "Runtime.evaluate": runtimeValueResult([]),
  });
  const capture = async (documentIdentity: string) => {
    const { refs } = await snapshotRoleViaCdp({
      wsUrl: server.wsUrl,
      assignRef: createSnapshotRefAssigner(documentIdentity),
    });
    return Object.fromEntries(Object.entries(refs).map(([ref, { name }]) => [name, ref]));
  };

  const before = await capture("first");
  fields = [field(46, "Message"), field(44, "Search notes"), field(45, "Subject")];
  const after = await capture("first");
  const otherDocument = await capture("second");

  expect(after["Search notes"]).toBe(before["Search notes"]);
  const refs = [before["Search notes"], before.Title, after.Message, after.Subject];
  expect(new Set([...refs, ...Object.values(otherDocument)]).size).toBe(7);
});

it("hard-bounds CDP role rendering above a requested depth", async () => {
  const nodes = Array.from({ length: 1_000 }, (_, index) =>
    ax(String(index), index === 0 ? "RootWebArea" : "generic", `n${index}`, {
      childIds: index + 1 < 1_000 ? [String(index + 1)] : [],
    }),
  );
  const server = await startMockWsServer({
    "Accessibility.getFullAXTree": axTreeResult(nodes),
    "Runtime.evaluate": cdpError("unavailable"),
  });
  const snap = await snapshotRoleViaCdp({ wsUrl: server.wsUrl, options: { maxDepth: 50_000 } });
  expect(snap.snapshot).toContain("[...TRUNCATED - accessibility tree too deep]");
  expect(snap.snapshot.split("\n").filter((line) => line.trimStart().startsWith("-"))).toHaveLength(
    101,
  );
  expect(snap.truncated).toBe(true);
});

it("does not count ignored nodes or unnamed generic wrappers toward page depth", async () => {
  const wrappers = Array.from({ length: 8 }, (_, index) =>
    ax(`w${index}`, "generic", "", { childIds: [index < 7 ? `w${index + 1}` : "button"] }),
  );
  const server = await startMockWsServer({
    "Accessibility.getFullAXTree": axTreeResult([
      ax("root", "RootWebArea", "Deep page", { childIds: ["ignored"] }),
      ax("ignored", "none", "", { ignored: true, childIds: ["w0"] }),
      ...wrappers,
      ax("button", "button", "Deep"),
    ]),
    "Runtime.evaluate": cdpError("unavailable"),
  });
  const efficient = await snapshotRoleViaCdp({
    wsUrl: server.wsUrl,
    options: { interactive: true, compact: true, maxDepth: 1 },
  });
  expect(efficient.snapshot).toBe('- button "Deep" [ref=e1]');

  const full = await snapshotRoleViaCdp({ wsUrl: server.wsUrl, options: { maxDepth: 1 } });
  expect(full.snapshot.split("\n")).toHaveLength(11);
  expect(full.snapshot.split("\n").at(-2)).toBe(`${"  ".repeat(9)}- generic`);
});

it("refuses the capture before reading any frame when a child frame is denied", async () => {
  const frameRequests: unknown[] = [];
  const server = await startMockWsServer({
    "Page.getFrameTree": cdpResult({
      frameTree: {
        frame: { id: "MAIN", url: "http://localhost/" },
        childFrames: [
          { frame: { id: "A", url: "about:blank" } },
          {
            frame: { id: "B", url: "http://localhost/ad" },
            childFrames: [{ frame: { id: "C", url: "http://127.0.0.1:9/secret" } }],
          },
        ],
      },
    }),
    "Accessibility.getFullAXTree": (msg) => {
      frameRequests.push(msg.params?.frameId);
      return axTreeResult([ax("root", "RootWebArea", "", { childIds: [] })]);
    },
  });
  const seen: string[][] = [];
  const denied = new Error("denied frame");
  await expect(
    snapshotRoleViaCdp({
      wsUrl: server.wsUrl,
      assertFramesAllowed: async (urls) => {
        seen.push(urls.toSorted());
        throw denied;
      },
    }),
  ).rejects.toBe(denied);
  expect(seen).toEqual([["about:blank", "http://127.0.0.1:9/secret", "http://localhost/ad"]]);
  expect(frameRequests).toEqual([]);

  await expect(
    snapshotRoleViaCdp({
      wsUrl: server.wsUrl,
      recurseIframes: false,
      assertFramesAllowed: async () => {
        throw denied;
      },
    }),
  ).resolves.toMatchObject({ snapshot: "- RootWebArea" });
});

it("places child frame content after the real iframe ref, not ref-looking page text", async () => {
  const name = "Literal [ref=e2]\t\b";
  const server = await startMockWsServer({
    "Accessibility.getFullAXTree": (msg) =>
      axTreeResult(
        msg.params?.frameId
          ? [ax("child", "button", "Frame button")]
          : [
              ax("root", "RootWebArea", "", { childIds: ["button", "frame"] }),
              ax("button", "button", name),
              ax("frame", "Iframe", "", { backendDOMNodeId: 42 }),
            ],
      ),
    "Runtime.evaluate": runtimeValueResult([]),
    "DOM.describeNode": cdpResult({ node: { frameId: "child-frame" } }),
  });
  const result = await snapshotRoleViaCdp({ wsUrl: server.wsUrl });
  const lines = result.snapshot.split("\n");
  expect(lines).toContain(`  - button ${JSON.stringify(name)} [ref=e1]`);
  expect(lines.findIndex((line) => line.includes('"Frame button"'))).toBeGreaterThan(
    lines.findIndex((line) => line.includes("- Iframe [ref=e2]")),
  );
  expect(result.refs.e3).toMatchObject({ name: "Frame button", frameId: "child-frame" });
});
