import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { searchWorkspaceEntries } from "./workspace-file-search.js";

const roots: string[] = [];
const SENTENCE = "We agreed to move the launch review to March.";

function write(root: string, relativePath: string, content: string | Buffer): void {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("returns only text matches with their line when contents are searched", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-content-search-"));
  roots.push(root);
  write(root, "notes/planning.md", `# Planning\n\nintro\n${SENTENCE}\n`);
  write(root, "notes/launch review.md", "named after the query\n");
  write(root, "data/blob.bin", Buffer.concat([Buffer.from(SENTENCE), Buffer.from([0, 1])]));
  write(root, "data/huge.log", `${"x".repeat(300 * 1024)}\n${SENTENCE}\n`);
  write(root, "notes/old-mac.txt", `first\rsecond\r${SENTENCE}\r`);

  const [contents] = await searchWorkspaceEntries(root, ["LAUNCH review"], undefined, undefined, {
    contents: { deadline: performance.timeOrigin + performance.now() + 30_000 },
  });
  expect(contents!.entries.map((entry) => [entry.path, entry.match])).toEqual([
    ["notes/old-mac.txt", { line: 3, text: SENTENCE }],
    ["notes/planning.md", { line: 4, text: SENTENCE }],
  ]);

  const [names] = await searchWorkspaceEntries(root, ["launch review"]);
  expect(names!.entries.map((entry) => entry.path)).toEqual(["notes/launch review.md"]);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "marks a contents search incomplete when a folder can't be listed",
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-content-search-"));
    roots.push(root);
    write(root, "locked/notes.md", `${SENTENCE}\n`);
    fs.chmodSync(path.join(root, "locked"), 0);
    try {
      const [contents] = await searchWorkspaceEntries(
        root,
        ["launch review"],
        undefined,
        undefined,
        {
          contents: { deadline: performance.timeOrigin + performance.now() + 30_000 },
        },
      );
      expect(contents).toEqual({ entries: [], truncated: true });
    } finally {
      fs.chmodSync(path.join(root, "locked"), 0o755);
    }
  },
);

it("keeps the match inside its snippet when folding changes normalization", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-content-search-"));
  roots.push(root);
  write(root, "notes/caron.md", `${"J\u030C".repeat(100)} release date\n`);
  const [contents] = await searchWorkspaceEntries(root, ["release date"], undefined, undefined, {
    contents: { deadline: performance.timeOrigin + performance.now() + 30_000 },
  });
  expect(contents!.entries[0]?.match?.text).toContain("release date");
});
