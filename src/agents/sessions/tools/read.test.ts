import { Buffer } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { runNodeScript } from "../../../../test/helpers/run-node-script.js";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { levenshteinDistance } from "../../../shared/levenshtein-distance.js";
import { withEnvAsync } from "../../../test-utils/env.js";
import {
  resolveFileMutationQueueKey,
  withFileMutationQueueKeyResolution,
} from "./file-mutation-queue.js";
import { readRenderContext } from "./read-render.test-support.js";
import { createReadTool, createReadToolDefinition, type ReadToolOptions } from "./read.js";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "./truncate.js";
import { createWriteTool } from "./write.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
const PNG_BYTES = Buffer.from(ONE_PIXEL_PNG_BASE64, "base64");
const IMAGE_OPTIONS = { autoResizeImages: false };

const ONE_PIXEL_BMP = Buffer.from(
  "Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAD/AA==",
  "base64",
);

function textContent(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

function executeRead(
  tool: ReturnType<typeof createReadToolDefinition>,
  args: Parameters<typeof tool.execute>[1],
) {
  return tool.execute("read", args, undefined, undefined, {} as never);
}

function memoryRead(content: string | Buffer, detectImageMimeType?: () => Promise<null>) {
  const buffer = typeof content === "string" ? Buffer.from(content) : content;
  return createReadToolDefinition("/workspace", {
    operations: {
      access: async () => {},
      readFile: async () => Buffer.from(buffer),
      ...(detectImageMimeType ? { detectImageMimeType } : {}),
    },
  });
}

async function fileFixture(name: string, content: string | Buffer, options?: ReadToolOptions) {
  const tempDir = tempDirs.make("openclaw-read-");
  const filePath = path.join(tempDir, name);
  await fs.writeFile(filePath, content);
  return { tempDir, filePath, tool: createReadToolDefinition(tempDir, options) };
}

async function expectReadText(
  tool: ReturnType<typeof createReadToolDefinition>,
  args: Parameters<typeof tool.execute>[1],
  expected: string,
) {
  expect(textContent(await executeRead(tool, args))).toBe(expected);
}

async function queuedRead(tempDir: string, writePath: string, readPath: string, content: string) {
  const blockerStarted = createDeferred();
  const releaseBlocker = createDeferred();
  const readAccess = vi.fn(async (absolutePath: string) => await fs.access(absolutePath));
  const blocker = withFileMutationQueueKeyResolution(
    resolveFileMutationQueueKey(writePath),
    async () => {
      blockerStarted.resolve();
      await releaseBlocker.promise;
    },
  );
  await blockerStarted.promise;
  const writeResult = createWriteTool(tempDir).execute(
    "write",
    { path: writePath, content },
    undefined,
  );
  const reader = createReadToolDefinition(tempDir, {
    operations: { access: readAccess, readFile: async (file) => await fs.readFile(file) },
  });
  const readResult = executeRead(reader, { path: readPath });
  void readResult.catch(() => {});
  await nextTurn();
  expect(readAccess).not.toHaveBeenCalled();
  releaseBlocker.resolve();
  await blocker;
  const [, result] = await Promise.all([writeResult, readResult]);
  return { result, readAccess };
}

const plainTheme = {
  fg: (_token: string, text: string) => text,
  bold: (text: string) => text,
} as never;

function renderReadCall(args: { path: string; offset?: number; limit?: number }): string {
  const tool = createReadToolDefinition("/workspace");
  const component = tool.renderCall?.(args, plainTheme, {
    lastComponent: undefined,
    expanded: true,
    cwd: "/workspace",
  } as never);
  return component?.render(120).join("\n").trimEnd() ?? "";
}

describe("read tool", () => {
  it("keeps terminal modules cold until rendering in a headless session", async () => {
    const home = tempDirs.make("headless-read-");
    const result = await runNodeScript(
      [
        "--import",
        fileURLToPath(new URL("../../../../scripts/tsx.mjs", import.meta.url)),
        "--input-type=module",
        "--eval",
        `import assert from "node:assert/strict";
import { registerHooks } from "node:module";
const terminalModules = new Set();
registerHooks({ load(url, context, nextLoad) {
  if (url.includes("/pi-tui/")) terminalModules.add(url);
  return nextLoad(url, context);
} });
const { createReadToolDefinition } = await import(${JSON.stringify(new URL("./read.ts", import.meta.url).href)});
await import(${JSON.stringify(new URL("../resource-loader.ts", import.meta.url).href)});
await import(${JSON.stringify(new URL("../extensions/runner-defaults.ts", import.meta.url).href)});
const tool = createReadToolDefinition("/synthetic", { operations: {
  access: async () => {}, readFile: async () => Buffer.from("hello"),
} });
const result = await tool.execute("read", { path: "notes.txt" });
assert.equal(result.content[0].text, "hello");
assert.equal(terminalModules.size, 0, "Headless file reads must not load terminal UI modules");
const component = tool.renderCall({ path: "notes.txt" }, {
  fg: (_token, text) => text, bold: text => text,
}, { cwd: "/synthetic" });
assert.equal(component.render(80).join("\\n").trimEnd(), "read notes.txt");
assert.ok(terminalModules.size > 0, "Terminal rendering must still load its real runtime");
console.log("headless-read-ok");`,
      ],
      {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        NODE_OPTIONS: "",
        HOME: home,
        OPENCLAW_STATE_DIR: path.join(home, "state"),
      },
      30_000,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("headless-read-ok");
  });

  beforeEach(() => {});

  it("reads managed inbound media refs as image files", async () => {
    const stateDir = tempDirs.make("openclaw-read-media-");
    const mediaId = `read-tool-${Date.now()}-${Math.random().toString(36).slice(2)}.png`;
    const mediaPath = path.join(stateDir, "media", "inbound", mediaId);
    await fs.mkdir(path.dirname(mediaPath), { recursive: true });
    await fs.writeFile(mediaPath, PNG_BYTES);
    const tool = createReadToolDefinition("/workspace", IMAGE_OPTIONS);
    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      const result = await executeRead(tool, { path: `media://inbound/${mediaId}` });

      expect(result.content).toStrictEqual([
        { type: "text", text: "Read image file [image/png]" },
        { type: "image", data: ONE_PIXEL_PNG_BASE64, mimeType: "image/png" },
      ]);
    });
  });

  it("omits images for a non-vision extension model", async () => {
    const { tool, filePath } = await fileFixture("pixel.png", PNG_BYTES, IMAGE_OPTIONS);
    const result = await tool.execute("extension-read", { path: filePath }, undefined, undefined, {
      model: { input: ["text"] },
    } as never);
    expect(result.content.filter((part) => part.type === "image")).toHaveLength(0);
    expect(textContent(result)).toContain("does not support images");
  });

  it("converts BMP files to PNG attachments", async () => {
    const { tool, filePath } = await fileFixture("pixel.bmp", ONE_PIXEL_BMP, IMAGE_OPTIONS);
    const result = await executeRead(tool, { path: filePath });
    expect(textContent(result)).toContain("Read image file [image/png]");
    expect(textContent(result)).toContain("converted from image/bmp to image/png");
    const image = result.content.find((part) => part.type === "image");
    expect(image).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(Buffer.from(image?.type === "image" ? image.data : "", "base64").subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
  });

  it("explains that directory paths must be listed before reading a file", async () => {
    const tempDir = tempDirs.make("openclaw-read-directory-");
    const tool = createReadToolDefinition(tempDir);
    await expect(executeRead(tool, { path: ".", optional: true })).rejects.toThrow(
      "Read requires a file path, but . is a directory. List the directory, then read a specific file.",
    );
  });

  it("treats ENOTDIR as optional not_found without swallowing permission errors", async () => {
    const { tempDir, tool: local } = await fileFixture("file.txt", "present");
    const missing = await executeRead(local, { path: "file.txt/child", optional: true });
    expect(missing.details).toEqual({
      kind: "not_found",
      status: "not_found",
      path: "file.txt/child",
      optional: true,
    });
    const denied = createReadToolDefinition(tempDir, {
      operations: {
        access: async () => {
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        },
        readFile: async () => Buffer.from("unreachable"),
      },
    });
    await expect(executeRead(denied, { path: "secret.txt", optional: true })).rejects.toThrow(
      "permission denied",
    );
  });

  it.runIf(process.platform !== "win32")("rejects FIFOs without a writer", async () => {
    const tempDir = tempDirs.make("openclaw-read-fifo-");
    const fifoPath = path.join(tempDir, "live.pipe");
    expect(spawnSync("mkfifo", [fifoPath]).status).toBe(0);
    const tool = createReadToolDefinition(tempDir);
    const read = executeRead(tool, { path: fifoPath });
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      read.then(
        () => ({ kind: "resolved" as const }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      ),
      new Promise<{ kind: "timeout" }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timeout" }), 1_000);
      }),
    ]);
    if (timer) {
      clearTimeout(timer);
    }

    if (outcome.kind === "timeout") {
      const writer = spawn(
        "/bin/sh",
        ["-c", 'while :; do printf x > "$1"; done', "openclaw-read-fifo", fifoPath],
        { stdio: "ignore" },
      );
      const writerExit = once(writer, "exit");
      await Promise.race([read.catch(() => undefined), delay(2_000)]);
      writer.kill("SIGKILL");
      await writerExit;
    }

    expect(outcome).toMatchObject({
      kind: "rejected",
      error: { message: expect.stringMatching(/regular file/i) },
    });
  });

  it("describes empty files instead of returning blank content", async () => {
    const { tool } = await fileFixture("empty.txt", "");
    await expectReadText(tool, { path: "empty.txt" }, "File is empty (0 bytes).");
  });

  it("reads later lines from isolated files larger than 16 MiB", async () => {
    const { tool, filePath } = await fileFixture(
      "large.sqlite",
      `${"x".repeat(17 * 1024 * 1024)}\nlast line\n`,
    );
    await expectReadText(tool, { path: filePath, offset: 2 }, "last line\n");
  });

  it.each(["utf8", "utf16le", "utf16be"])(
    "preserves Unicode and CRLF across large %s source pages",
    async (encoding) => {
      const line = "α🦞x";
      const source = `${`${line}\r\n`.repeat(200_000)}last line\r\n`;
      const utf16 = Buffer.from(source, "utf16le");
      const bytes =
        encoding === "utf8"
          ? Buffer.from(source)
          : Buffer.concat([
              Buffer.from(encoding === "utf16le" ? [0xff, 0xfe] : [0xfe, 0xff]),
              encoding === "utf16le" ? utf16 : utf16.swap16(),
            ]);
      const { tool, filePath } = await fileFixture("unicode.txt", bytes);
      const page = await executeRead(tool, { path: filePath, offset: 130_000, limit: 2_000 });
      expect(page.details).toMatchObject({
        kind: "truncated",
        content: `${line}\n`.repeat(2_000).slice(0, -1),
        continuation: { kind: "line", offset: 132_000 },
      });
      await expectReadText(tool, { path: filePath, offset: 200_001 }, "last line\n");
    },
  );

  it("reports the byte count when a BOM-only file decodes to empty text", async () => {
    const tool = memoryRead(Buffer.from([0xef, 0xbb, 0xbf]));
    await expectReadText(tool, { path: "bom.txt" }, "File contains no readable text (3 bytes).");
  });

  it.each(["PDF", "OOXML"])("does not decode %s bytes from a renamed .bin file", async (kind) => {
    const zip = kind === "OOXML" ? new JSZip() : undefined;
    if (zip) {
      zip.file("padding.bin", Buffer.alloc(100 * 1024));
      zip.file(
        "[Content_Types].xml",
        '<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      );
      zip.file("word/document.xml", "<xml/>");
    }
    const bytes = zip
      ? await zip.generateAsync({ type: "nodebuffer", compression: "STORE" })
      : Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF", "ascii");
    const { tool } = await fileFixture("document.bin", bytes);
    const result = await executeRead(tool, { path: "document.bin" });
    expect(textContent(result)).toMatch(
      /^Read did not return file contents because it detected a binary document \[.+\]\. Use an available document parser or converter, or convert the file to text, Markdown, or CSV, then read the converted file\.$/,
    );
    expect(result.details.kind).toBe("text");
  });

  it("counts filename-resolution notes inside the complete 50 KiB read ceiling", async () => {
    const { tool } = await fileFixture(
      "re\u0301sume\u0301 3.04\u202fPM d\u2019accord.txt",
      "x".repeat(DEFAULT_MAX_BYTES),
    );
    const result = await executeRead(tool, { path: "r\u00e9sum\u00e9 3.04 PM d'accord.txt" });
    expect(textContent(result)).toContain("Resolved filename");
    expect(textContent(result)).toContain("cursor=");
    expect(Buffer.byteLength(textContent(result), "utf8")).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
  });

  it("refuses ambiguous Unicode-equivalent filenames", async () => {
    const { tempDir, tool } = await fileFixture("d'accord.txt", "straight");
    await fs.writeFile(path.join(tempDir, "d\u2019accord.txt"), "curly");
    await expect(executeRead(tool, { path: "d\u2018accord.txt" })).rejects.toThrow(
      /ambiguous.*d'accord\.txt.*d\u2019accord\.txt/i,
    );
  });

  it("ranks close filenames without scoring impossible lengths or reading suggestions", async () => {
    const { tempDir, tool } = await fileFixture("AGENTS.md", "instructions");
    const distant = "session-12345678-1234-1234-1234-123456789abc.jsonl";
    await Promise.all(
      ["AGENT.txt", "AGENTs.mdx", "AGENT.mdx", distant].map((name) =>
        fs.writeFile(path.join(tempDir, name), "must not be read"),
      ),
    );
    const scoring = vi.spyOn(String.prototype, "charCodeAt");
    try {
      await expect(executeRead(tool, { path: "AGENT.md" })).rejects.toMatchObject({
        message: `File not found: ${path.join(tempDir, "AGENT.md")}. Did you mean: AGENT.mdx, AGENTS.md, AGENTs.mdx?`,
        code: "ENOENT",
      });
      expect(scoring.mock.contexts).not.toContain(distant);
    } finally {
      scoring.mockRestore();
    }
  });

  it("stops scoring beyond the third-best filename while retaining equal-distance ties", async () => {
    const prefix = "a".repeat(100);
    const { tempDir, tool } = await fileFixture(`${prefix}.td`, "");
    const names = ["tc", "tb", "ta"].map((extension) => `${prefix}.${extension}`);
    const distant = `${"z".repeat(100)}.ts`;
    await Promise.all(
      [...names, distant].map((name) => fs.writeFile(path.join(tempDir, name), "")),
    );
    const compareDistantLast = (left: string | Buffer, right: string | Buffer) =>
      Number(left.toString() === distant) - Number(right.toString() === distant);
    const readdir = fs.readdir.bind(fs);
    const list = vi
      .spyOn(fs, "readdir")
      .mockImplementation(async (...args) =>
        (await readdir(...args)).toSorted((left, right) =>
          compareDistantLast(
            typeof left === "string" ? left : left.name,
            typeof right === "string" ? right : right.name,
          ),
        ),
      );
    const opendir = fs.opendir.bind(fs);
    const directory = vi.spyOn(fs, "opendir").mockImplementation(async (...args) => {
      const handle = await opendir(...args);
      const iterate = handle[Symbol.asyncIterator].bind(handle);
      vi.spyOn(handle, Symbol.asyncIterator).mockImplementation(async function* () {
        const entries = [];
        for await (const entry of { [Symbol.asyncIterator]: iterate }) {
          entries.push(entry);
        }
        yield* entries.toSorted((left, right) => compareDistantLast(left.name, right.name));
        return undefined;
      });
      return handle;
    });
    syncBuiltinESMExports();
    const scoring = vi.spyOn(String.prototype, "charCodeAt");
    try {
      await expect(executeRead(tool, { path: `${prefix}.ts` })).rejects.toThrow(
        `Did you mean: ${names.toSorted().join(", ")}?`,
      );
      expect(scoring.mock.contexts.filter((value) => value === distant).length).toBeLessThanOrEqual(
        distant.length * 2,
      );
    } finally {
      scoring.mockRestore();
      directory.mockRestore();
      list.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("keeps the original order of Unicode filenames with equal distance and collation", async () => {
    const { tempDir, tool } = await fileFixture("age\u200dnts.md", "");
    for (const name of ["ag\u200dents.md", "agen\u200dts.md", "agen\u00adts.md"]) {
      await fs.writeFile(path.join(tempDir, name), "");
    }
    const names = await fs.readdir(tempDir);
    expect(names).toHaveLength(4);
    await expect(executeRead(tool, { path: "agents.md" })).rejects.toMatchObject({
      message: `File not found: ${path.join(tempDir, "agents.md")}. Did you mean: ${names.slice(0, 3).join(", ")}?`,
      code: "ENOENT",
    });
  });

  it("skips suggestions after observing the first entry beyond the directory budget", async () => {
    const { tempDir, tool } = await fileFixture("README.md", "");
    for (let start = 0; start < 1025; start += 32) {
      await Promise.all(
        Array.from({ length: Math.min(32, 1025 - start) }, (_, offset) =>
          fs.writeFile(path.join(tempDir, `session-${start + offset}.jsonl`), ""),
        ),
      );
    }
    const opendir = fs.opendir.bind(fs);
    let entriesRead = 0;
    const open = vi.spyOn(fs, "opendir").mockImplementation(async (...args) => {
      const handle = await opendir(...args);
      const entries = handle[Symbol.asyncIterator]();
      vi.spyOn(handle, Symbol.asyncIterator).mockImplementation(async function* () {
        for await (const entry of entries) {
          entriesRead++;
          yield entry;
        }
        return undefined;
      });
      return handle;
    });
    syncBuiltinESMExports();
    const scoring = vi.spyOn(String.prototype, "charCodeAt");
    try {
      await expect(executeRead(tool, { path: "READMZ.md" })).rejects.toMatchObject({
        message: `File not found: ${path.join(tempDir, "READMZ.md")}. Path suggestions skipped because the directory is too large.`,
        code: "ENOENT",
      });
      expect(entriesRead).toBe(process.versions.bun ? 0 : 1025);
      expect(scoring.mock.contexts).not.toContain("readme.md");
    } finally {
      scoring.mockRestore();
      open.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("preserves the full-sort suggestion message for randomized filenames", async () => {
    const tempDir = tempDirs.make("read-suggestion-equivalence-");
    const tool = createReadToolDefinition(tempDir);
    let seed = 2255;
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    const alphabet = ["a", "b", "A", "B", "é", "中", "🙂"];
    const mutate = () => {
      const chars = "abcdeffedcba.txt".split("");
      for (let index = 0, count = random() % 9; index < count; index++) {
        chars.splice(random() % chars.length, random() % 3, alphabet[random() % alphabet.length]!);
      }
      return chars.join("");
    };
    const names = [...new Set(Array.from({ length: 80 }, mutate))];
    await Promise.all(names.map((name) => fs.writeFile(path.join(tempDir, name), "")));
    const entries = await fs.readdir(tempDir);
    for (let index = 0; index < 32; index++) {
      const filename = `${mutate()}~`;
      const requested = filename.toLowerCase();
      const maxDistance = Math.max(1, Math.floor(requested.length * 0.4));
      // The previous owner retained every acceptable distance before sorting and slicing.
      const suggestions = entries
        .map((entry) => ({
          entry,
          distance: levenshteinDistance(requested, entry.toLowerCase(), maxDistance),
        }))
        .filter((match): match is { entry: string; distance: number } => match.distance !== null)
        .toSorted(
          (left, right) => left.distance - right.distance || left.entry.localeCompare(right.entry),
        )
        .slice(0, 3)
        .map(({ entry }) => entry);
      const hint = suggestions.length ? ` Did you mean: ${suggestions.join(", ")}?` : "";
      await expect(executeRead(tool, { path: filename })).rejects.toMatchObject({
        message: `File not found: ${path.join(tempDir, filename)}.${hint}`,
      });
    }
  });

  it("continues an oversized astral emoji line without splitting characters", async () => {
    const text = `prefix${"🦞".repeat(DEFAULT_MAX_BYTES)}`;
    const tool = memoryRead(text, async () => null);
    let reconstructed = "";
    let cursor: number | undefined;
    for (let page = 0; page < 12; page += 1) {
      const args = { path: "generated.json", ...(cursor === undefined ? {} : { cursor }) };
      const result = await executeRead(tool, args);
      const output = textContent(result);
      expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
      expect(output).not.toMatch(/\b(?:bash|sed|head)\b/);
      if (result.details.kind !== "truncated") {
        reconstructed += output;
        break;
      }
      const continuation = result.details.continuation;
      expect(continuation).toMatchObject({ kind: "cursor", offset: 1 });
      if (continuation.kind !== "cursor") {
        throw new Error("Expected an intra-line cursor");
      }
      expect(continuation.cursor).toBeGreaterThan(cursor ?? 0);
      expect(output).toContain(`offset=1, cursor=${continuation.cursor}`);
      reconstructed += output.replace(/\n\n\[Showing[^\]]*\]$/, "");
      cursor = continuation.cursor;
    }
    expect(reconstructed).toBe(text);
  });

  it("rejects an intra-line cursor inside a UTF-16 surrogate pair", async () => {
    const tool = memoryRead("a🦞b");
    await expect(executeRead(tool, { path: "emoji.txt", cursor: 2 })).rejects.toThrow(
      /cursor.*surrogate.*(?:1|3)/i,
    );
  });

  it("explains an intra-line cursor past EOF", async () => {
    const tool = memoryRead("done");
    await expectReadText(
      tool,
      { path: "done.txt", cursor: 5 },
      "Cursor 5 is at or beyond the end of line 1 (4 characters).",
    );
  });

  it.each<[number, string]>([
    [2000, "File contains 2 blank lines."],
    [
      1,
      "Selected range contains 1 blank line.\n\n[1 more line in file. Use offset=2 to continue.]",
    ],
  ])("accepts cursor 0 on blank input (limit=%s)", async (limit, expected) => {
    const { tempDir } = await fileFixture("synthetic.txt", "\n\n");
    const result = await createReadTool(tempDir).execute("read-zero", {
      path: "synthetic.txt",
      offset: 1,
      limit,
      cursor: 0,
    });
    expect(textContent(result)).toBe(expected);
  });

  it("finishes an oversized selected line before continuing at the next line", async () => {
    const longLine = "x".repeat(DEFAULT_MAX_BYTES + 100);
    const tool = memoryRead(`before\n${longLine}\nafter`);
    const first = await executeRead(tool, { path: "lines.txt", offset: 2, limit: 1 });
    const continuation = (
      first.details as { continuation?: { kind: string; offset: number; cursor: number } }
    ).continuation;
    expect(continuation).toMatchObject({ kind: "cursor", offset: 2 });
    const second = await executeRead(tool, {
      path: "lines.txt",
      offset: 2,
      cursor: continuation?.cursor,
      limit: 1,
    });
    if (first.details.kind !== "truncated" || second.details.kind !== "truncated") {
      throw new Error("Expected both partial pages to retain their continuation");
    }
    expect(first.details.content + second.details.content).toBe(longLine);
    expect(textContent(second)).toContain("offset=3");
  });

  it("caps a non-EOF selection ending on a blank line and continues from that line", async () => {
    const prefix = "é🦞\n".repeat(1999);
    const { tool } = await fileFixture("selected-blank.txt", `${prefix}\n\nfiné`);
    const first = await executeRead(tool, { path: "selected-blank.txt", limit: 2001 });
    expect(first.details).toMatchObject({
      kind: "truncated",
      content: prefix,
      continuation: { kind: "line", offset: 2001, limit: 1 },
      truncation: {
        truncatedBy: "lines",
        outputLines: 2000,
        outputBytes: Buffer.byteLength(prefix),
        maxLines: 2000,
      },
    });
    const next = await executeRead(tool, { path: "selected-blank.txt", offset: 2001, limit: 1 });
    expect(next.details).toMatchObject({
      kind: "truncated",
      content: "",
      continuation: { kind: "line", offset: 2002, limit: 1 },
    });
    const last = await executeRead(tool, { path: "selected-blank.txt", offset: 2002, limit: 1 });
    expect(last.details).toEqual({ kind: "text", content: "finé" });
  });

  it("clamps non-positive line limits before slicing file content", async () => {
    const tool = memoryRead("alpha\nbeta\ngamma", async () => null);
    const result = await executeRead(tool, { path: "notes.txt", limit: -1 });
    expect(textContent(result)).toBe("alpha\n\n[2 more lines in file. Use offset=2 to continue.]");
    expect(result.details).toMatchObject({
      kind: "truncated",
      content: "alpha",
      continuation: { kind: "line", offset: 2, limit: 1 },
    });
  });

  it("normalizes an infinite rendered line limit", () => {
    expect(renderReadCall({ path: "notes.txt", limit: Number.POSITIVE_INFINITY })).toBe(
      `read notes.txt:1-${DEFAULT_MAX_LINES}`,
    );
  });

  it("renders sanitized text and a visible fallback when inline images are hidden", () => {
    const tool = createReadToolDefinition("/workspace");
    const component = tool.renderResult?.(
      {
        content: [
          { type: "text", text: "alpha\u0000\r\n" },
          { type: "image", data: ONE_PIXEL_PNG_BASE64, mimeType: "image/png" },
          { type: "text", text: "beta\tend" },
        ],
        details: { kind: "text", content: "alpha\u0000\r\n\nbeta\tend" },
      },
      { expanded: true, isPartial: false },
      plainTheme,
      readRenderContext("notes.txt"),
    );
    expect(
      component
        ?.render(120)
        .map((line) => line.trimEnd())
        .join("\n")
        .trim(),
    ).toBe("alpha\\x00\n\nbeta   end\n[Image: [image/png] 1x1]");
  });

  it("rejects offset zero before accessing the file", async () => {
    const access = vi.fn(async () => {});
    const detectImageMimeType = vi.fn(async () => null);
    const readFile = vi.fn(async () => Buffer.from("alpha\nbeta\ngamma"));
    const operations = { access, detectImageMimeType, readFile };
    const tool = createReadToolDefinition("/workspace", { operations });
    await expect(
      executeRead(tool, { path: "notes.txt", offset: 0, optional: true }),
    ).rejects.toThrow("Offset must be an integer at least 1");
    expect(access).not.toHaveBeenCalled();
    expect(detectImageMimeType).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it("uses the shared Windows decoder for local filesystem reads", async () => {
    const legacyBytes = Buffer.from("\uFEFFdecoded legacy text", "utf16le");
    const { tool } = await fileFixture("legacy.txt", legacyBytes);
    const result = await executeRead(tool, { path: "legacy.txt" });
    expect(textContent(result)).toBe("decoded legacy text");
  });

  it("waits for an aliased queued write before reading the same new file", async () => {
    const tempDir = tempDirs.make("openclaw-read-write-order-");
    const realDir = path.join(tempDir, "real");
    const aliasDir = path.join(tempDir, "alias");
    await fs.mkdir(realDir);
    await fs.symlink(realDir, aliasDir, process.platform === "win32" ? "junction" : "dir");
    const writePath = path.join(aliasDir, "race-target.txt");
    const readPath = path.join(realDir, "race-target.txt");
    const { result, readAccess } = await queuedRead(tempDir, writePath, readPath, "first snapshot");
    expect(readAccess).toHaveBeenCalledOnce();
    expect(textContent(result)).toBe("first snapshot");
  });

  it("queues every accepted Unicode spelling before reading a new file", async () => {
    const tempDir = tempDirs.make("openclaw-read-unicode-order-");
    const writePath = path.join(tempDir, "caf\u00e9.txt");
    const readPath = path.join(tempDir, "cafe\u0301.txt");
    const { result, readAccess } = await queuedRead(
      tempDir,
      writePath,
      readPath,
      "normalized snapshot",
    );
    expect(readAccess).toHaveBeenCalled();
    expect(textContent(result)).toContain("normalized snapshot");
  });
});
