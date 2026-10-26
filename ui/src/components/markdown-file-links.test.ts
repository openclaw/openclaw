import { expect, it, vi } from "vitest";
import { shortestFileLabels } from "./file-kind.ts";
import { markdownFileLinkFromEvent } from "./markdown-file-links.ts";
import type { MarkdownRenderOptions } from "./markdown-render-options.ts";
import {
  htmlFragment,
  toStreamingMarkdownParts,
  withControlUiBasePath,
} from "./markdown.test-support.ts";
import { toSanitizedMarkdownHtml } from "./markdown.ts";

const render = (source: string, options: MarkdownRenderOptions = { fileLinks: true }) =>
  htmlFragment(toSanitizedMarkdownHtml(source, options));

const fileLinks = (fragment: ParentNode) => [
  ...fragment.querySelectorAll<HTMLAnchorElement>("a.markdown-file-link"),
];

function workspaceLink(fragment: ParentNode, path: string, line?: string, kind?: string) {
  const link = fileLinks(fragment)[0];
  expect([link?.dataset.filePath, link?.dataset.fileLine]).toEqual([path, line]);
  if (kind) {
    expect(link?.dataset.fileKind).toBe(kind);
  }
  const attributes = ["role", "tabindex", "href"].map((name) => link?.getAttribute(name));
  expect(attributes).toEqual(["button", "0", null]);
  return link;
}

function linkInfo(input: string) {
  return fileLinks(render(input)).map((link) => ({
    path: link.dataset.filePath,
    line: link.dataset.fileLine,
    label: link.textContent,
    title: link.getAttribute("title"),
  }));
}

it("does not turn ambiguous repository names into file links in prose or code spans", () => {
  const source = "See openclaw/openclaw.ai and `openclaw/openclaw.ai` for the website repo.";
  const fragment = render(source);
  expect(fileLinks(fragment)).toHaveLength(0);
  expect(fragment.textContent?.trim()).toBe(source.replaceAll("`", ""));
});

it.each([
  ["see src/lib/foo.ts for details", "src/lib/foo.ts"],
  ["[x](/Users/a/b.ts)", "/Users/a/b.ts"],
])("links %s only when enabled", (source, path) => {
  workspaceLink(render(source), path);
  expect(render(source, {}).querySelector("a[href], a[data-file-path]")).toBeNull();
});

it.each([
  ["[Open](file:///Users/me/ws/hello.html)", "/Users/me/ws/hello.html", "Open"],
  ["[`hello.html`](file://localhost/srv/ws/hello.html)", "/srv/ws/hello.html", "hello.html"],
  ["[Doc](file:///C:/ws/my%20doc.html)", "C:/ws/my doc.html", "Doc"],
  ["[Summary](file:///ws/report.html#summary)", "/ws/report.html", "Summary"],
  ["[Open](file:/ws/report.html)", "/ws/report.html", "Open"],
  ["[Notes](file:///ws/a%23b.html)", "/ws/a#b.html", "Notes"],
  ["[Open](sandbox:/ws/hello.html)", "/ws/hello.html", "Open"],
  ["[Readme](file:///srv/ws/README)", "/srv/ws/README", "Readme"],
  ["[Readme](sandbox:/workspace/README#intro)", "/workspace/README", "Readme"],
  ["[Why](file:///srv/ws/why%3F.html)", "/srv/ws/why?.html", "Why"],
  ["[Escaped](file:///ws/100%2525.txt)", "/ws/100%25.txt", "Escaped"],
])("opens the local file named by a file URL: %s", (source, path, label) => {
  const link = workspaceLink(render(source), path);
  expect(link?.textContent).toBe(label);
});

it.each([
  ["[Open](file:///ws/report%3A12)", "/ws/report:12", undefined],
  ["[Open](file:///ws/app.ts:12)", "/ws/app.ts", "12"],
])("keeps an encoded colon in the filename: %s", (source, path, line) => {
  workspaceLink(render(source), path, line);
});

it.each([
  "[Open](file://server/share/hello.html)",
  "[Open](sandbox://server/hello.html)",
  "[Open](file:///)",
  "[Open](sandbox:/)",
  "[Open](file:///ws/bad%E0%A4%A.html)",
  "[Open](file:///ws/a%2F..%2Fsecret.txt)",
  "[Open](file:///ws/reports%2Ftoday.html)",
  "[Open](file:///ws/reports%5Ctoday.html)",
  "[Open](file:///ws/a%0Ab.txt)",
])("does not open an unsafe or non-local file URL: %s", (source) => {
  const fragment = render(source);
  expect(fileLinks(fragment)).toHaveLength(0);
  expect(fragment.querySelector("a[href^='file:'], a[href^='sandbox:']")).toBeNull();
  expect(fragment.textContent?.trim()).toBe("Open");
});

it.each<[string, string[], string[]?]>([
  [
    "src/index.TS ./assets/logo.ai `../assets/logo.ai` /tmp/logo.ai [website repository](openclaw/openclaw.ai)",
    [
      "src/index.TS",
      "./assets/logo.ai",
      "../assets/logo.ai",
      "/tmp/logo.ai",
      "openclaw/openclaw.ai",
    ],
  ],
  ["~/n.md ./x.ts ../y.ts f.ts i.csv", ["~/n.md", "./x.ts", "../y.ts"], ["f.ts", "i.csv"]],
  ["rotated logs/app.log.1 but see src/lib/foo.ts.", ["src/lib/foo.ts"], ["logs/app.log.1"]],
  [
    "(src/a.ts) [src/b.ts] {src/c.ts} \"src/d.ts\" 'src/e.ts'",
    ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"],
  ],
  ["prefix:src/a.ts and see src/b.ts", ["src/b.ts"], ["prefix:src/a.ts"]],
  ["C:\\me\\.cfg\\a.json \\\\s\\h\\_x", ["C:\\me\\.cfg\\a.json"], ["\\\\s\\h\\_x"]],
  ["bumped 1.1/1.2 and `2026.9.2`, see v1.2/3.4 [part](assets/part.3mf)", ["assets/part.3mf"]],
  ["`a/x.ts` `x.ts` `i.csv` `f.b()` `n.xyz`", ["a/x.ts", "x.ts", "i.csv"], ["f.b()", "n.xyz"]],
  ["`e\u0301.md` and `C:\\文档\\café.md:9`", ["e\u0301.md", "C:\\文档\\café.md"]],
  ["`reader's [draft] (v2).md` Read the notes/readme.md now.", ["notes/readme.md"]],
  ...["./portal.example/service.test", ".config/workflows/check.yml", "src.v2/app.ts"].map(
    (path): [string, string[]] => [path, [path]],
  ),
])("recognizes workspace paths while preserving prose in %s", (input, paths, preserved = []) => {
  const fragment = render(input);
  expect(fileLinks(fragment).map((link) => link.dataset.filePath)).toEqual(paths);
  expect(fragment.querySelectorAll("a[data-file-path]")).toHaveLength(paths.length);
  for (const text of preserved) {
    expect(fragment.textContent).toContain(text);
  }
});

it("preserves authored Windows file actions before rejecting unsupported schemes", () => {
  const source = "[Read](C:/repo/notes.md) [Unsafe](javascript:alert)";
  const link = workspaceLink(render(source), "C:/repo/notes.md");
  expect(link?.textContent).toBe("Read");
  for (const options of [{ fileLinks: true }, {}]) {
    const fragment = render(source, options);
    expect(fragment.querySelector("a[href]")).toBeNull();
    expect(fragment.textContent).toContain("Unsafe");
  }
});

it("keeps authored CSV focusable and non-navigating", () => {
  const path = "inventory report.CSV";
  const markdown = `[Read inventory](${encodeURI(path)})`;
  const fragment = render(markdown);
  const link = workspaceLink(fragment, path);
  expect(link?.textContent).toBe("Read inventory");

  const disabled = render(markdown, {});
  expect(disabled.querySelector("a[data-file-path]")).toBeNull();
  expect(disabled.querySelector("a")?.getAttribute("href")).toBe(encodeURI(path));
});

it.each([
  "文档/说明.md",
  "qa-cafe\u0301/re\u0301sume\u0301.md",
  "qa files/reader's [draft] (v2).md",
  "literal%20name.txt",
])("preserves encoded Unicode and authored punctuation in %s", (path) => {
  const link = workspaceLink(render(`[Read file](${encodeURI(path)}:17)`), path, "17");
  expect(link?.textContent).toBe("Read file");
});

it("keeps authored URL and session destinations out of workspace file handling", () => {
  const destinations = [
    "https://example.com/caf%C3%A9%20note.md",
    "//example.com/emoji-%F0%9F%8C%B1.md",
    "notes/readme.md?raw=1",
    "notes/readme.md#intro",
    "/chat/main/notes/readme.md",
    "inventory.csv?download=1",
    "inventory.csv#totals",
    "example.com",
  ];
  const fragment = render(destinations.map((href) => `[Read](${href})`).join("\n"), {
    fileLinks: true,
    sessionLinks: true,
  });
  expect(fragment.querySelector("a[data-file-path]")).toBeNull();
  expect([...fragment.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(
    destinations,
  );
});

it.each(["completed", "streaming"] as const)(
  "preserves only the mounted Updates link in %s Markdown",
  (mode) => {
    const updates = "/home/ops/settings/updates";
    const other = "/home/other/settings/updates";
    const sibling = "/home/ops/settings/updates.txt";
    const source = [
      "See",
      "[Check Settings → Updates in the Control UI](" + updates + ")",
      "[Other mount](" + other + ")",
      "[File](" + sibling + ")",
      "[Explicit file](file://" + updates + ")",
    ].join(" ");
    const renderAtMount = () =>
      mode === "completed"
        ? render(source)
        : htmlFragment(
            toStreamingMarkdownParts(
              source + "\n\nTail",
              { fileLinks: true },
              "mounted-updates-link",
            )[0],
          );
    withControlUiBasePath("/home/ops", () => {
      const fragment = renderAtMount();
      const link = fragment.querySelector('a[data-app-route][href="/home/ops/settings/updates"]');
      expect(link?.textContent).toBe("Check Settings → Updates in the Control UI");
      expect(fileLinks(fragment).map((node) => node.dataset.filePath)).toEqual([
        other,
        sibling,
        updates,
      ]);
    });
    withControlUiBasePath("/home/other", () => {
      const fragment = renderAtMount();
      expect(
        fragment.querySelector('a[data-app-route][href="/home/other/settings/updates"]'),
      ).not.toBeNull();
      expect(fileLinks(fragment).map((node) => node.dataset.filePath)).toEqual([
        updates,
        sibling,
        updates,
      ]);
    });
  },
);

it.each(["Open Updates", "Check Settings → Updates in the Control UI"] as const)(
  "keeps %s on the exact Updates route at a plugin-docs mount",
  (label) => {
    const source = [
      `[${label}](/plugins/hooks/settings/updates)`,
      "[Plugin docs](/plugins/hooks)",
      "[Other mount](/plugins/reference/settings/updates)",
      "[File](/plugins/hooks/settings/updates.txt)",
    ].join(" ");
    const fragment = withControlUiBasePath("/plugins/hooks", () => render(source));
    expect(fileLinks(fragment).map((node) => node.dataset.filePath)).toEqual([
      "/plugins/hooks/settings/updates.txt",
    ]);
    expect(
      Array.from(fragment.querySelectorAll("a[href]"), (node) => node.getAttribute("href")),
    ).toEqual([
      "/plugins/hooks/settings/updates",
      "https://docs.openclaw.ai/plugins/hooks",
      "https://docs.openclaw.ai/plugins/reference/settings/updates",
    ]);
    expect(fragment.querySelector("a[data-app-route]")?.textContent).toBe(label);
  },
);

it("scopes authored relative file links to document readers without changing message links", () => {
  const source = [
    "[Evidence](evidence/log.md#details)",
    "[Plain](evidence/log.md)",
    "[Encoded](evidence/hash%23name.md#details)",
    "[Parent](../summary.md)",
    "[Extensionless](./evidence/README)",
    "[Heading](#details)",
    "[Query](evidence/log.md?raw=1)",
    "[External](https://example.com/log.md#details)",
    "[Session](/chat/main/notes/readme.md)",
    "`evidence/log.md`",
  ].join("\n\n");
  const options = { fileLinks: true, sessionLinks: true };
  const message = render(source, options);
  const document = render(source + "\n\n# Details\n\n# Details-1\n\n# Details\n\n# Details", {
    ...options,
    documentFileLinks: true,
    mode: "document",
  });
  expect([...document.querySelectorAll("h1")].map((node) => node.dataset.markdownHeading)).toEqual([
    "details",
    "details-1",
    "details-2",
    "details-3",
  ]);
  const relative = [
    ...document.querySelectorAll<HTMLAnchorElement>("[data-file-document-relative]"),
  ];
  expect(relative.map((link) => link.dataset.filePath)).toEqual([
    "evidence/log.md",
    "evidence/log.md",
    "evidence/hash#name.md",
    "../summary.md",
    "./evidence/README",
    "",
  ]);
  expect(relative.map((link) => link.dataset.fileFragment)).toEqual([
    "details",
    undefined,
    "details",
    undefined,
    undefined,
    "details",
  ]);
  expect(relative.every((link) => !link.hasAttribute("href"))).toBe(true);
  expect(
    [...document.querySelectorAll("a[href]")].map((link) => link.getAttribute("href")),
  ).toEqual([
    "evidence/log.md?raw=1",
    "https://example.com/log.md#details",
    "/chat/main/notes/readme.md",
  ]);
  expect(fileLinks(document).at(-1)?.dataset.fileDocumentRelative).toBeUndefined();
  expect(render(source, options).innerHTML).toBe(message.innerHTML);
  expect(message.querySelector("[data-file-document-relative]")).toBeNull();
  expect(message.querySelector('a[href="evidence/log.md#details"]')).not.toBeNull();
});

it.each(["portal.example/service.test", "münich.de/guide.md", "example.xn--p1ai/guide.md"])(
  "never treats the domain/path reference %s as a workspace file",
  (reference) => {
    for (const input of [reference, `\`${reference}\``, `[website](${reference})`]) {
      const fragment = render(input);
      expect(fragment.querySelector("a[data-file-path]")).toBeNull();
      expect(fragment.textContent?.trim()).toBe(input.startsWith("[") ? "website" : reference);
    }
  },
);

it("does not link paths inside fenced code blocks", () => {
  const fragment = render("```ts\nsrc/lib/foo.ts:42\n```");
  expect(fragment.querySelector("a[data-file-path]")).toBeNull();
  expect(fragment.querySelector("code")?.textContent).toContain("src/lib/foo.ts:42");
});

it.each<[string, ...Partial<ReturnType<typeof linkInfo>[number]>[]]>([
  [
    "src/lib/foo.ts:42 and bar.ts:7:3",
    { path: "src/lib/foo.ts", line: "42", label: "foo.ts:42" },
    { path: "bar.ts", line: "7", label: "bar.ts:7:3" },
  ],
  ["`src/auth-options.static.ts:26-35`", { path: "src/auth-options.static.ts", line: "26" }],
  ["see a/X.tsx now", { path: "a/X.tsx", label: "X.tsx", title: "a/X.tsx" }],
  ["`README.md`", { label: "README.md", title: null }],
  ["[a/x.ts](a/x.ts)", { title: null }],
  [
    "`src/lib/foo.ts` and [the button](src/ui/Button.tsx:12)",
    { label: "foo.ts", title: "src/lib/foo.ts" },
    { label: "the button", title: "src/ui/Button.tsx:12" },
  ],
  ["u/a.ts v/a.ts `D:\\w\\a.ts`", { label: "u/a.ts" }, { label: "v/a.ts" }, { label: "w\\a.ts" }],
])("preserves file-line targets, labels, and tooltips in %s", (input, ...expected) => {
  expect(linkInfo(input)).toMatchObject(expected);
});

it("keeps empty file segments and renders even ambiguous full paths with their separator", () => {
  const expected = new Map([
    ["src/a.ts", "src/a.ts"],
    ["/src/a.ts", "/src/a.ts"],
    ["src//a.ts", "/a.ts"],
    ["C:\\lib/b.ts", "C:\\lib\\b.ts"],
    ["C:/lib/b.ts", "C:/lib/b.ts"],
    ["\\\\server\\share\\c.ts", "share\\c.ts"],
    ["other/c.ts", "other/c.ts"],
  ]);
  expect(shortestFileLabels([...expected.keys(), "other/c.ts"])).toEqual(expected);
});

it("keeps per-path lookup cost linear as path count grows (performance contract)", () => {
  const countMapLookups = (pathCount: number): number => {
    const paths = Array.from({ length: pathCount }, (_, i) => `s/p${i % 50}/m${i}/f${i}.ts`);
    const getSpy = vi.spyOn(Map.prototype, "get");
    try {
      shortestFileLabels(paths);
      return getSpy.mock.calls.length;
    } finally {
      getSpy.mockRestore();
    }
  };

  const small = countMapLookups(500);
  const large = countMapLookups(4000);

  expect(large).toBeGreaterThan(small * 4);
  expect(large).toBeLessThan(small * 16);
});

it.each<[string, string, string, string?]>([
  ["`C:\\skills\\review\\skill.MD`", "C:\\skills\\review\\skill.MD", "skill"],
  ["`skills/review/SKILL.markdown`", "skills/review/SKILL.markdown", "markdown"],
  ["`package.json`", "package.json", "package"],
  ["`src/components/Button.tsx`", "src/components/Button.tsx", "component"],
  ["`config/app.yaml`", "config/app.yaml", "data"],
  ["`scripts/run.sh`", "scripts/run.sh", "shell"],
  ["`assets/logo.svg`", "assets/logo.svg", "image"],
  ["[Read file](/tmp/constructor)", "/tmp/constructor", "file"],
  ["[Read file](/tmp/notes.__proto__)", "/tmp/notes.__proto__", "file"],
])("classifies %s without changing workspace navigation", (input, path, kind, line) => {
  workspaceLink(render(input), path, line, kind);
});

it.each([
  ["spaces", "see docs/my notes.md today"],
  ["parentheses", "see src/lib/foo(1).ts today"],
])("never pulls %s into a file path, and leaves the prose intact", (_kind, input) => {
  const fragment = render(input);
  for (const link of fragment.querySelectorAll<HTMLAnchorElement>("a.markdown-file-link")) {
    expect(link.dataset.filePath).not.toMatch(/[\s()?]/);
  }
  expect(fragment.textContent).toContain(input);
});

it("carries a persisted message identity without borrowing it for a forwarded session", () => {
  const bubble = document.createElement("div");
  bubble.dataset.entryId = "original-entry";
  bubble.append(render("[Notes](notes.md)"));
  let selected: ReturnType<typeof markdownFileLinkFromEvent> = null;
  bubble.addEventListener("click", (event) => {
    selected = markdownFileLinkFromEvent(event);
  });
  const link = bubble.querySelector<HTMLAnchorElement>("a")!;
  link.click();
  expect(selected).toMatchObject({ path: "notes.md", messageEntryId: "original-entry" });
  bubble.dataset.fileSessionKey = "agent:other:forwarded";
  link.click();
  expect(selected).toMatchObject({ sessionKey: "agent:other:forwarded" });
  expect(selected).not.toHaveProperty("messageEntryId");
  bubble.dataset.fileEntryId = "forwarded-source-entry";
  link.click();
  expect(selected).toMatchObject({ messageEntryId: "forwarded-source-entry" });
});
