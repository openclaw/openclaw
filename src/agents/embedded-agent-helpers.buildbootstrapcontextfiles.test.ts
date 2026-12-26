import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { extractFrontmatterBlock } from "../../packages/markdown-core/src/frontmatter.js";
import type { OpenClawConfig } from "../config/config.js";
import {
  buildBootstrapContextFiles,
  buildBootstrapContextForFiles,
  prepareBootstrapProfileBudget,
  USER_BOOTSTRAP_MAX_CHARS,
  resolveBootstrapMaxChars,
  resolveBootstrapTotalMaxChars,
} from "./embedded-agent-helpers/bootstrap.js";
import { resolveBuiltInModelProfile } from "./model-profiles/built-in.js";
import type { WorkspaceBootstrapFile } from "./workspace.js";
import { DEFAULT_AGENTS_FILENAME } from "./workspace.js";

const makeFile = (overrides: Partial<WorkspaceBootstrapFile>): WorkspaceBootstrapFile => ({
  name: DEFAULT_AGENTS_FILENAME,
  path: "/tmp/AGENTS.md",
  content: "",
  missing: false,
  ...overrides,
});

const QUOTED_HEARTBEAT_EXAMPLE =
  "`Check STATUS.md if it exists. Follow it strictly. Do not repeat old tasks from prior chats. If nothing needs attention, reply STATUS_OK.`";

function renderFile(
  file: Partial<WorkspaceBootstrapFile>,
  opts?: Parameters<typeof buildBootstrapContextFiles>[1],
) {
  return buildBootstrapContextFiles([makeFile(file)], opts)[0]?.content;
}

function renderMiddle(lines: string[], maxChars: number) {
  return renderFile(
    {
      content: `# AGENTS.md\n\n${"A".repeat(9000)}\n\n${lines.join("\n")}\n\n${"B".repeat(7000)}\ntail marker`,
    },
    { maxChars },
  );
}

describe("buildBootstrapContextFiles", () => {
  it("serves the seeded AGENTS.md whole, without truncation, within 1500 chars", () => {
    const template = fs.readFileSync(
      new URL("../../docs/reference/templates/AGENTS.md", import.meta.url),
      "utf-8",
    );
    const content = extractFrontmatterBlock(template)?.body.trimStart() ?? template;
    expect(renderFile({ content }, { maxChars: 1500 })).toBe(content.trimEnd());
  });

  it("gives a long shared AGENTS.md only the budget the other files leave", () => {
    const own = makeFile({ path: "/w/AGENTS.md", content: "w".repeat(600) });
    const shared = makeFile({
      path: "/shared/AGENTS.md",
      content: "s".repeat(5_000),
      sharedAgents: true,
    });
    const project = makeFile({ path: "/project/AGENTS.md", content: "p".repeat(200) });
    const files = buildBootstrapContextFiles([own, shared, project], { totalMaxChars: 1_000 });
    expect(files.map((file) => file.path)).toEqual([own.path, project.path, shared.path]);
    expect(files[0]?.content).toBe(own.content);
    expect(files[1]?.content).toBe(project.content);
  });

  it("skips empty or whitespace-only content", () => {
    expect(buildBootstrapContextFiles([makeFile({ content: "   \n  " })])).toStrictEqual([]);
  });
  it("truncates large bootstrap content with a warning and bounded head/tail", () => {
    const content = `HEAD-${"a".repeat(600)}${"b".repeat(300)}-TAIL`;
    const warn = vi.fn();
    const result = renderFile({ name: "SOUL.md", content }, { maxChars: 200, warn });
    expect(result).toHaveLength(199);
    expect(result).toContain("[...truncated, read SOUL.md for full content...]");
    expect(result).toContain("kept 75+25 chars");
    expect(result?.startsWith(content.slice(0, 75))).toBe(true);
    expect(result?.endsWith(content.slice(-25))).toBe(true);
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      expect.stringMatching(/SOUL\.md.*limit 200/),
    ]);
  });
  it("warns once per path, content revision, and effective limit across context builds", () => {
    const file = makeFile({ path: "/warning-revisions/AGENTS.md", content: "a".repeat(1000) });
    const warn = vi.fn();
    const build = (overrides: Partial<WorkspaceBootstrapFile> = {}, maxChars = 200) =>
      buildBootstrapContextFiles([{ ...file, ...overrides }], { maxChars, warn });

    buildBootstrapContextFiles([file], { maxChars: 200 });
    const first = build();
    expect(build()).toEqual(first);
    expect(warn).toHaveBeenCalledTimes(1);

    const edited = build({ content: "b".repeat(1000) });
    expect(edited).not.toEqual(first);
    expect(build({ content: "b".repeat(1000) })).toEqual(edited);
    expect(warn).toHaveBeenCalledTimes(2);
    build({}, 300);
    build({ path: "/other-workspace/AGENTS.md" });
    expect(warn).toHaveBeenCalledTimes(4);
    expect(build()).toEqual(first);
    expect(warn).toHaveBeenCalledTimes(4);

    buildBootstrapContextFiles([file], { maxChars: 200, totalMaxChars: 150, warn });
    buildBootstrapContextFiles([file], { maxChars: 200, totalMaxChars: 150, warn });
    expect(warn).toHaveBeenCalledTimes(5);
  });

  it.each([
    { name: "SOUL.md", maxChars: 200, head: 73, middle: 200, tail: 23 },
    { name: "AGENTS.md", maxChars: 600, head: 269, middle: 638, tail: 89 },
  ] as const)(
    "keeps $name truncation valid at UTF-16 boundaries",
    ({ name, maxChars, head, middle, tail }) => {
      const content = `${"h".repeat(head)}😀${"m".repeat(middle)}😀${"t".repeat(tail)}`;
      const result = renderFile({ name, content }, { maxChars });
      expect(result?.startsWith("h".repeat(head))).toBe(true);
      expect(result?.endsWith("t".repeat(tail))).toBe(true);
      expect(result).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
      );
    },
  );
  it.each([
    { padding: 51, fits: true },
    { padding: 52, fits: false },
  ])("selects the whole framed unit when fits=$fits", ({ padding, fits }) => {
    const frame = "Example " + "x".repeat(padding);
    const content = renderMiddle([frame, QUOTED_HEARTBEAT_EXAMPLE], 600);

    if (fits) {
      expect(content).toContain([frame, QUOTED_HEARTBEAT_EXAMPLE].join("\n"));
      expect(content).not.toContain("more policy lines omitted");
    } else {
      expect(content).not.toContain(frame);
      expect(content).not.toContain(QUOTED_HEARTBEAT_EXAMPLE);
      expect(content).toContain("[...1 more policy lines omitted...]");
    }
    expect(content?.length).toBeLessThanOrEqual(600);
  });

  it("clears framing at a backtick closing boundary", () => {
    const candidate = "Never commit secrets without validation.";
    const content = renderMiddle(["```", "Example policy:", "```", candidate], 2000);
    expect(content).toContain(candidate);
    expect(content).not.toContain("Example policy:");
    expect(content).not.toContain("```");
    expect(content).not.toContain("~~~");
    expect(content?.length).toBeLessThanOrEqual(2000);
  });

  it("keeps repeated frames local and ordered", () => {
    const first = "Never commit secrets without validation.";
    const middle = "Must read scoped AGENTS.md before subtree work.";
    const frame = "Example policy:";
    const result = renderMiddle([frame, first, "", middle, "", frame, first], 2000);
    expect(result).toContain([frame, first, middle, frame, first].join("\n"));
    expect(result?.split(frame)).toHaveLength(3);
    expect(result?.length).toBeLessThanOrEqual(2000);
  });

  it("prioritizes Traditional Chinese mandatory bullets", () => {
    const earlyShort = "- Early normal ".padEnd(20, "a");
    const earlyLong = "- Normal payload ".padEnd(70, "b");
    const urgent = "- 嚴禁共用登入帳號 ".padEnd(140, "字");
    const lateShort = "- Late normal ".padEnd(20, "d");
    const content = renderMiddle([earlyShort, "", earlyLong, "", urgent, "", lateShort], 600);

    expect(content).toContain([earlyShort, urgent, lateShort].join("\n"));
    expect(content).not.toContain(earlyLong);
    expect(content).toContain("[...1 more policy lines omitted...]");
    expect(content?.length).toBeLessThanOrEqual(600);
  });
  it("keeps source bytes with compact markers at budget 22", () => {
    const result = renderFile(
      { name: "USER.md", content: `HEAD-${"a".repeat(1_000)}-TAIL` },
      { maxChars: 22 },
    );
    expect(result?.startsWith("H")).toBe(true);
    expect(result).toContain("truncated");
    expect(result?.length).toBeLessThanOrEqual(22);
  });

  it("enforces strict total cap even when truncation markers are present", () => {
    const result = buildBootstrapContextFiles(
      [
        makeFile({ name: "AGENTS.md", content: "a".repeat(1_000) }),
        makeFile({ name: "SOUL.md", path: "/tmp/SOUL.md", content: "b".repeat(1_000) }),
      ],
      { maxChars: 100, totalMaxChars: 150 },
    );
    expect(result.reduce((sum, entry) => sum + entry.content.length, 0)).toBeLessThanOrEqual(150);
    expect(result).toHaveLength(1);
  });

  it("shares the agent's file and total limits between missing markers and real files", () => {
    const config = {
      agents: {
        defaults: { bootstrapMaxChars: 400 },
        entries: { worker: { bootstrapMaxChars: 25, bootstrapTotalMaxChars: 90 } },
      },
    };
    const files = [
      makeFile({ path: "🦊".repeat(100), missing: true, content: undefined }),
      makeFile({ name: "SOUL.md", path: "SOUL.md", content: "still here" }),
    ];
    const result = buildBootstrapContextForFiles(files, { config, agentId: "worker" });
    expect(result.map((file) => file.content)).toEqual(["[MISSING] Expected at: …", "still here"]);
    expect(buildBootstrapContextForFiles(files, { config })[0]?.content).toContain("🦊");
  });

  it("keeps missing USER.md within its own limit even with a larger file budget", () => {
    const content = renderFile(
      { name: "USER.md", path: "a".repeat(USER_BOOTSTRAP_MAX_CHARS), missing: true },
      { maxChars: USER_BOOTSTRAP_MAX_CHARS * 2 },
    );
    expect(content).toHaveLength(USER_BOOTSTRAP_MAX_CHARS);
    expect(content).toMatch(/…$/);
  });

  it("keeps missing markers under small total budgets", () => {
    const result = buildBootstrapContextFiles([makeFile({ missing: true, content: undefined })], {
      totalMaxChars: 20,
    });
    expect(result).toHaveLength(1);
    expect(result[0]?.content.length).toBeLessThanOrEqual(20);
    expect(result[0]?.content.startsWith("[MISSING]")).toBe(true);
  });

  it("skips files with missing or invalid paths and emits warnings", () => {
    const warnings: string[] = [];
    const result = buildBootstrapContextFiles(
      [makeFile({ path: "   ", content: "secret" }), makeFile({ content: "hello" })],
      { warn: (msg) => warnings.push(msg) },
    );
    expect(result).toMatchObject([{ path: "/tmp/AGENTS.md" }]);
    expect(warnings).toEqual([expect.stringContaining('missing or invalid "path" field')]);
  });
});

describe("bootstrap limit resolvers", () => {
  const defaults = { bootstrapMaxChars: 12345, bootstrapTotalMaxChars: 12345 };
  const invalidWorker: OpenClawConfig = {
    agents: {
      defaults,
      entries: {
        worker: { bootstrapMaxChars: 0, bootstrapTotalMaxChars: 0 },
      },
    },
  };
  it.each([
    ["defaults", { agents: { defaults } }, undefined, [12345, 12345]],
    ["unconfigured agent", { agents: { defaults } }, "worker", [12345, 12345]],
    ["invalid zero", invalidWorker, "worker", [20_000, 60_000]],
  ] satisfies [string, OpenClawConfig | undefined, string | undefined, number[]][])(
    "resolves %s limits",
    (_name, cfg, agentId, expected) => {
      expect([
        resolveBootstrapMaxChars(cfg, agentId),
        resolveBootstrapTotalMaxChars(cfg, agentId),
      ]).toEqual(expected);
    },
  );
});

describe("profile workspace context", () => {
  const rootPath = path.resolve("workspace");
  const origin = { kind: "agent-workspace" as const, rootPath };
  const defaults = resolveBuiltInModelProfile({
    task: "chat",
    runtime: "embedded",
    modelSizeClass: "small",
  }).workspaceContext?.defaults;
  const rootFile = (name: WorkspaceBootstrapFile["name"], content: string) =>
    makeFile({ name, path: path.join(rootPath, name), origin, content });
  const full = [
    rootFile("AGENTS.md", "a".repeat(7_500)),
    rootFile("SOUL.md", "s".repeat(2_000)),
    rootFile("IDENTITY.md", "i".repeat(1_024)),
    rootFile("USER.md", "😀".repeat(2_000)),
  ];

  it("counts rendered characters, preserves the tail and bounds the combined total", () => {
    const profileBudget = prepareBootstrapProfileBudget(defaults);
    const files = buildBootstrapContextForFiles(full, { profileBudget });
    const lengths = files.map((file) => file.content.length);
    expect(lengths.slice(0, 3)).toEqual([7_500, 2_000, 1_024]);
    expect(lengths[3]).toBeLessThanOrEqual(976);
    expect(files[3]?.content).toContain("truncated");
    expect(files[3]?.content.isWellFormed()).toBe(true);
    expect(profileBudget?.limits.get(path.join(rootPath, "USER.md"))).toEqual({
      maxChars: 2_000,
      remainingChars: 976,
    });
    expect(
      buildBootstrapContextForFiles(full, {
        profileBudget: prepareBootstrapProfileBudget(defaults),
      }),
    ).toEqual(files);
    expect(buildBootstrapContextForFiles(full, {})[3]?.content.length).toBe(4_000);
  });

  it("charges a missing workspace marker against both profile limits", () => {
    const dir = path.join(rootPath, ...Array<string>(20).fill("x".repeat(100)));
    const workspace = { ...origin, rootPath: dir };
    const missingUser = { ...rootFile("USER.md", ""), missing: true };
    for (const [prior, limit] of [
      [[], 2_000],
      [full.slice(0, 3), 976],
    ] as const) {
      const inputs = [...prior, missingUser, rootFile("MEMORY.md", "kept")].map(
        ({ name, content, missing }) =>
          makeFile({ name, content, missing, path: path.join(dir, name), origin: workspace }),
      );
      const files = buildBootstrapContextForFiles(inputs, {
        profileBudget: prepareBootstrapProfileBudget(defaults),
      });
      const marker = files.at(-2)?.content;
      expect(marker).toHaveLength(limit);
      expect(marker).toMatch(/^\[MISSING\].*…$/);
      expect(files.at(-1)?.content).toBe("kept");
    }
  });

  it("charges only root agent workspace files after hooks and preserves unrelated files", () => {
    const long = "z".repeat(9_000);
    const user = "u".repeat(3_000);
    const shared = rootFile("USER.md", user);
    const files = [
      rootFile("AGENTS.md", long),
      { ...rootFile("AGENTS.md", long), path: path.join(rootPath, "nested", "AGENTS.md") },
      { ...rootFile("AGENTS.md", long), origin: { kind: "execution-project" as const, rootPath } },
      rootFile("MEMORY.md", long),
      rootFile("BOOTSTRAP.md", long),
      { ...shared, origin: { kind: "other" as const, rootPath } },
      { ...shared, personalUser: true as const },
    ];
    const [managed, ...other] = buildBootstrapContextForFiles(files, {
      profileBudget: prepareBootstrapProfileBudget(defaults),
    });
    expect(managed?.content.length).toBeLessThanOrEqual(7_500);
    expect(managed?.content).toContain("truncated");
    expect(other.map((file) => file.content)).toEqual([long, long, long, long, user, user]);
  });

  it.each(["bootstrapMaxChars", "bootstrapTotalMaxChars"] as const)(
    "respects explicit %s at either scope",
    (key) => {
      const settings = { [key]: key === "bootstrapMaxChars" ? 20_000 : 60_000 };
      for (const agents of [{ defaults: settings }, { entries: { main: settings } }]) {
        const config = { agents };
        const files = buildBootstrapContextForFiles(full, {
          agentId: "main",
          config,
          profileBudget: prepareBootstrapProfileBudget(defaults),
        });
        expect(files).toEqual(buildBootstrapContextForFiles(full, { agentId: "main", config }));
        expect(files[3]?.content.length).toBe(4_000);
      }
    },
  );
});
