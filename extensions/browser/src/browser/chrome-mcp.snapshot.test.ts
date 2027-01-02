import { describe, expect, it } from "vitest";
import {
  buildAiSnapshotFromChromeMcpSnapshot,
  flattenChromeMcpSnapshotToAriaResult,
} from "./chrome-mcp.snapshot.js";
import type { ChromeMcpSnapshotNode } from "./chrome-mcp.snapshot.js";
import { finalizeRoleSnapshot } from "./pw-role-snapshot.js";
import { SensitiveSnapshotValues } from "./sensitive-field-values.js";
import { appendSnapshotUrls } from "./snapshot-urls.js";

const snapshot = {
  id: "root",
  role: "document",
  name: "Example",
  children: [
    {
      id: "btn-1",
      role: "button",
      name: "Continue",
    },
    {
      id: "txt-1",
      role: "textbox",
      name: "Email",
      value: "peter@example.com",
    },
  ],
};

const chromiumTest = it.runIf(process.env.OPENCLAW_BROWSER_SNAPSHOT_E2E === "1");
chromiumTest("keeps clickable divs with non-ARIA Chromium roles", async () => {
  const { snapshotRoleViaCdpSession } = await import("./cdp-role-snapshot.js");
  const { withMcpBrowser } = await import("./chrome-mcp.chromium.test-support.js");
  await withMcpBrowser(async ({ page, context }) => {
    await page.setContent(
      '<div role="colorwell" onclick="">Paint</div><div role="disclosuretriangle" onclick="">Expand</div>',
    );
    const session = await context.newCDPSession(page);
    const send = session.send.bind(session);
    const { refs } = await snapshotRoleViaCdpSession({ send, options: { interactive: true } });
    expect(Object.values(refs).map((ref) => ref.name)).toEqual(["Paint", "Expand"]);
  });
});

describe("chrome MCP snapshot conversion", () => {
  it.each(["DisclosureTriangle", "ColorWell"])("keeps interactive %s refs", (role) => {
    const root = { id: "control", role };
    const options = { interactive: true };
    const result = buildAiSnapshotFromChromeMcpSnapshot({ root, options });
    expect(result.snapshot).toBe(`- ${role.toLowerCase()} [ref=control]`);
    expect(result.refs.control?.role).toBe(role.toLowerCase());
  });

  it.each(
    ["value", "description"].flatMap((field) =>
      ["text [ref=actual]", 'text "[ref=actual]"', "text [[ref=actual]]"].flatMap((text) =>
        [false, true].flatMap((clipped) =>
          [false, true].map((known) => ({ field, text, clipped, known })),
        ),
      ),
    ),
  )(
    "keeps page refs inert: $field=$text, clipped=$clipped, known=$known",
    ({ field, text, clipped, known }) => {
      const name = `Hidden ${"x".repeat(100)}`;
      const firstLine = `- generic ${field}=${JSON.stringify(text)}`;
      const childLine = `  - button ${JSON.stringify(name)} [ref=actual]`;
      const marker = "[...TRUNCATED - page too large]";
      const built = buildAiSnapshotFromChromeMcpSnapshot({
        root: {
          id: "generic-root",
          role: "generic",
          [field]: text,
          children: [{ id: "actual", role: "button", name }],
        },
      });
      expect(built.snapshot).toBe(`${firstLine}\n${childLine}`);
      const result = finalizeRoleSnapshot({
        ...built,
        maxChars: clipped ? firstLine.length + 8 + 2 + marker.length : undefined,
        delta: { mode: "aria", previousKeys: new Set(known ? ["actual"] : []) },
      });
      const expected = clipped
        ? `${firstLine}\n\n${marker}`
        : known
          ? `${firstLine}\n${childLine}`
          : `${firstLine}\n${childLine} [new]\n1 new element(s) since last snapshot`;
      expect(result.snapshot).toBe(expected);
      expect(result.truncated).toBe(clipped || undefined);
      expect(result.refs).toEqual(clipped ? {} : { actual: { role: "button", name } });
      expect(result.newElements).toBe(clipped || known ? 0 : 1);
      expect(result.stats).toEqual({
        lines: expected.split("\n").length,
        chars: expected.length,
        refs: clipped ? 0 : 1,
        interactive: clipped ? 0 : 1,
      });
    },
  );

  it("flattens structured snapshots into aria-style nodes", () => {
    const result = flattenChromeMcpSnapshotToAriaResult(snapshot, 10);
    expect(result).toEqual({
      nodes: [
        {
          ref: "root",
          role: "document",
          name: "Example",
          value: undefined,
          description: undefined,
          depth: 0,
        },
        {
          ref: "btn-1",
          role: "button",
          name: "Continue",
          value: undefined,
          description: undefined,
          depth: 1,
        },
        {
          ref: "txt-1",
          role: "textbox",
          name: "Email",
          value: "peter@example.com",
          description: undefined,
          depth: 1,
        },
      ],
    });
  });

  it("applies the final cap after URL expansion", () => {
    const built = buildAiSnapshotFromChromeMcpSnapshot({ root: snapshot });
    const result = finalizeRoleSnapshot({
      snapshot: appendSnapshotUrls(
        built.snapshot,
        [{ text: "Docs", url: "https://docs.openclaw.ai/" }],
        new SensitiveSnapshotValues(),
      ),
      refs: built.refs,
      maxChars: built.snapshot.length,
    });

    expect(result.truncated).toBe(true);
    expect(result.snapshot.length).toBeLessThanOrEqual(built.snapshot.length);
    expect(result.snapshot).not.toContain("https://docs.openclaw.ai/");
    expect(result.stats).toEqual({
      lines: result.snapshot.split("\n").length,
      chars: result.snapshot.length,
      refs: Object.keys(result.refs).length,
      interactive: Object.keys(result.refs).length,
    });
  });

  it("preserves control-character names through the shared ref finalizer", () => {
    const name = 'Save\t"quoted"\b\u0001\u2028\u2029: [ref=other]';
    const built = buildAiSnapshotFromChromeMcpSnapshot({
      root: { id: "actual", role: "button", name },
    });
    expect(built.snapshot).toBe(`- button ${JSON.stringify(name)} [ref=actual]`);
    expect(finalizeRoleSnapshot(built).refs).toEqual({ actual: { role: "button", name } });
  });

  it("escapes line breaks before page text can impersonate snapshot refs", () => {
    const built = buildAiSnapshotFromChromeMcpSnapshot({
      root: {
        role: "document",
        children: [
          { id: "visible", role: "button", name: "Visible\n- button [ref=hidden]" },
          { id: "hidden", role: "button", name: `Hidden ${"X".repeat(100)}` },
        ],
      },
      options: { interactive: true },
    });
    const firstLine = built.snapshot.split("\n")[0] ?? "";
    const marker = "[...TRUNCATED - page too large]";
    const result = finalizeRoleSnapshot({
      ...built,
      maxChars: firstLine.length + 2 + marker.length,
    });

    expect(firstLine).toContain("Visible\\n- button [ref=hidden]");
    expect(result.refs).toEqual({
      visible: { role: "button", name: "Visible\n- button [ref=hidden]" },
    });
  });

  it("bounds traversal of pathologically deep snapshot trees", () => {
    let root: ChromeMcpSnapshotNode = { id: "leaf", role: "text", name: "leaf" };
    for (let index = 0; index < 50_000; index += 1) {
      root = { id: `n${index}`, role: "generic", name: `n${index}`, children: [root] };
    }

    for (const options of [undefined, { maxDepth: 50_000 }]) {
      const built = buildAiSnapshotFromChromeMcpSnapshot({ root, options });
      expect(built.snapshot.length).toBeGreaterThan(0);
      expect(built.snapshot.split("\n").length).toBeLessThanOrEqual(101);
      expect(built.truncated).toBe(true);
    }

    const flattened = flattenChromeMcpSnapshotToAriaResult(root);
    expect(flattened.nodes.length).toBeGreaterThan(0);
    expect(Math.max(...flattened.nodes.map((node) => node.depth))).toBeLessThanOrEqual(100);
    expect(flattened.truncated).toBe(true);
  });
});
