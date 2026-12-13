import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { memoryCoreWorkspaceStateKey } from "../memory-state.js";
import {
  inspectRetiredDreamingOutput,
  settleRetiredDreamingOutput,
} from "./retired-dreaming-output.js";

function createReceiptStore() {
  const receipts = new Map<
    string,
    { choice: "keep" | "export" | "discard"; exportPath?: string }
  >();
  const store = () => ({
    lookup: async (key: string) => receipts.get(key),
    register: async (
      key: string,
      value: { choice: "keep" | "export" | "discard"; exportPath?: string },
    ) => {
      receipts.set(key, value);
    },
  });
  return { receipts, store };
}

it.each(["keep", "export", "discard"] as const)(
  "preserves authored notes and remembers %s without repeated exports",
  async (choice) => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "retired-memory-"));
    const { receipts, store } = createReceiptStore();
    try {
      expect((await inspectRetiredDreamingOutput(workspace, store)).outputs).toEqual([]);
      await settleRetiredDreamingOutput(workspace, store, choice);
      expect(await fs.readdir(workspace)).toEqual([]);
      expect(receipts.size).toBe(0);
      const diary = path.join(workspace, "DREAMS.md");
      const annotatedDiary =
        "# Dream Diary\n<!-- openclaw:dreaming:diary:start -->\n" +
        "## 2026-12-08\nGenerated entry.\n\nMy personal annotation must remain.\n" +
        "<!-- openclaw:dreaming:diary:end -->\n";
      await fs.writeFile(diary, annotatedDiary);
      expect((await inspectRetiredDreamingOutput(workspace, store)).outputs).toEqual([]);
      await settleRetiredDreamingOutput(workspace, store, choice);
      expect(receipts.size).toBe(0);
      expect(await fs.readFile(diary, "utf8")).toBe(annotatedDiary);
      await fs.mkdir(path.join(workspace, "memory"));
      const report = path.join(workspace, "memory", "dreaming", "light", "2026-12-08.md");
      await fs.mkdir(path.dirname(report), { recursive: true });
      const annotatedReport =
        "# Light Sleep\n\nGenerated report.\n\nMy own added note must remain here.\n";
      await fs.writeFile(report, annotatedReport);
      const generated =
        "<!-- openclaw:dreaming:light:start -->\nGenerated report\n<!-- openclaw:dreaming:light:end -->";
      const authored = "# My notes\nKeep this exact note.\n";
      const daily = path.join(workspace, "memory", "2026-12-08.md");
      const ambiguous = path.join(workspace, "memory", "2026-12-07.md");
      const malformed = `<!-- openclaw:dreaming:light:start -->\n## Ops\nKeep this.\n${generated}`;
      await fs.writeFile(ambiguous, malformed);
      const damaged = path.join(workspace, "memory", "2026-12-06.md");
      const bridged = `${generated.replace("end -->", "end  -->")}\n## Ops\nKeep this.\n${generated.replace("start -->", "start  -->")}`;
      await fs.writeFile(damaged, bridged);
      const spaced = path.join(workspace, "memory", "2026-12-05.md");
      const spacedMarkers = bridged
        .replace("light:end  -->", " light:end -->")
        .replace("light:start  -->", " light:start -->");
      await fs.writeFile(spaced, spacedMarkers);
      const example = path.join(workspace, "memory", "2026-12-04.md");
      const fenced = "```inline```\n\n    ```\n\n```\n" + generated + "\n```";
      const annotated = path.join(workspace, "memory", "2026-12-03.md");
      const withHeading = generated.replace(
        "Generated report",
        "Generated report\n## Ops\nKeep this.",
      );
      await fs.writeFile(example, fenced + "\n" + generated);
      await fs.writeFile(annotated, withHeading);
      const nested = path.join(workspace, "memory", "2026-12-02.md");
      const listExample = "- ```\n  sample\n  ```\n\n```\n" + generated + "\n```";
      await fs.writeFile(nested, listExample);
      const continuation = path.join(workspace, "memory", "2026-12-01.md");
      const continued = "- Example\n  ```\n  sample\n\n```\n" + generated + "\n```";
      await fs.writeFile(continuation, continued);
      const bare = path.join(workspace, "memory", "2026-11-29.md");
      const bareList = continued.replace("- Example", "-");
      await fs.writeFile(bare, bareList);
      const inline = path.join(workspace, "memory", "2026-11-30.md");
      const listText =
        "- Use ```example``` for inline code\n\n      ```\n\nSeparate example:\n\n    ```\n\n";
      await fs.writeFile(inline, listText + generated);
      await fs.writeFile(daily, authored + generated);
      const generatedReport = path.join(workspace, "memory", "dreaming", "rem", "generated.md");
      await fs.mkdir(path.dirname(generatedReport), { recursive: true });
      await fs.writeFile(generatedReport, generated);
      const mixedReport = path.join(path.dirname(report), "mixed.md");
      await fs.writeFile(mixedReport, authored + generated);
      const repair = path.join(workspace, ".openclaw-repair", "dreaming");
      await fs.mkdir(repair, { recursive: true });
      await fs.writeFile(path.join(repair, "original.md"), annotatedDiary);
      const emptyRepair = path.join(repair, "2026-12-11T00-00-00-000Z", "session-corpus.fixture");
      await fs.mkdir(emptyRepair, { recursive: true });
      await fs.mkdir(path.join(workspace, "memory", ".dreams"));
      await fs.mkdir(path.join(workspace, "memory", "dreaming", "deep"));
      await fs.writeFile(path.join(workspace, "MEMORY.md"), "Already-promoted memory\n");
      await fs.writeFile(
        path.join(workspace, "transcript.jsonl"),
        '{"role":"user","text":"Original"}\n',
      );
      await settleRetiredDreamingOutput(workspace, store, choice);
      expect(await fs.readFile(example, "utf8")).toBe(
        fenced + "\n" + (choice === "keep" ? generated : ""),
      );
      if (choice === "export") {
        expect(
          await fs.readFile(
            path.join(workspace, "retired-dreaming-output", "memory", "2026-12-04.md"),
            "utf8",
          ),
        ).toBe(generated);
      }
      expect(await fs.readFile(annotated, "utf8")).toBe(withHeading);
      expect(await fs.readFile(nested, "utf8")).toBe(listExample);
      expect(await fs.readFile(continuation, "utf8")).toBe(continued);
      expect(await fs.readFile(bare, "utf8")).toBe(bareList);
      expect(await fs.readFile(inline, "utf8")).toBe(
        choice === "keep" ? listText + generated : listText,
      );
      expect(await fs.readFile(spaced, "utf8")).toBe(spacedMarkers);
      expect(await fs.readFile(damaged, "utf8")).toBe(bridged);
      expect(await fs.readFile(ambiguous, "utf8")).toBe(malformed);
      expect(await fs.readFile(daily, "utf8")).toBe(
        choice === "keep" ? authored + generated : authored,
      );
      expect(await fs.readFile(path.join(workspace, "MEMORY.md"), "utf8")).toBe(
        "Already-promoted memory\n",
      );
      expect(await fs.readFile(path.join(workspace, "transcript.jsonl"), "utf8")).toBe(
        '{"role":"user","text":"Original"}\n',
      );
      if (choice === "export") {
        expect(
          await fs.readFile(
            path.join(workspace, "retired-dreaming-output", "memory", "2026-12-08.md"),
            "utf8",
          ),
        ).toBe(generated);
      }
      expect(await fs.readFile(report, "utf8")).toBe(annotatedReport);
      expect(await fs.readFile(mixedReport, "utf8")).toBe(
        choice === "keep" ? authored + generated : authored,
      );
      expect(await fs.readFile(path.join(repair, "original.md"), "utf8")).toBe(annotatedDiary);
      if (choice === "keep") {
        expect(await fs.readFile(generatedReport, "utf8")).toBe(generated);
        expect(await fs.readdir(path.join(workspace, "memory", ".dreams"))).toEqual([]);
      } else {
        await expect(fs.stat(path.dirname(emptyRepair))).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.stat(generatedReport)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.stat(path.join(workspace, "memory", ".dreams"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        await expect(
          fs.stat(path.join(workspace, "memory", "dreaming", "rem")),
        ).rejects.toMatchObject({ code: "ENOENT" });
        await expect(
          fs.stat(path.join(workspace, "memory", "dreaming", "deep")),
        ).rejects.toMatchObject({ code: "ENOENT" });
      }
      if (choice === "export") {
        expect(
          await fs.readFile(
            path.join(
              workspace,
              "retired-dreaming-output",
              "memory",
              "dreaming",
              "rem",
              "generated.md",
            ),
            "utf8",
          ),
        ).toBe(generated);
      }
      expect(await fs.readFile(diary, "utf8")).toBe(annotatedDiary);
      expect((await inspectRetiredDreamingOutput(workspace, store)).outputs).toEqual([]);
      await settleRetiredDreamingOutput(workspace, store, choice);
      expect(receipts.size).toBe(1);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  },
);

it.each(["keep", "export", "discard"] as const)(
  "deduplicates casing aliases and recognizes older receipt scope for %s",
  async (choice) => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "retired-memory-alias-"));
    const { receipts, store } = createReceiptStore();
    const generated =
      "<!-- openclaw:dreaming:light:start -->Generated<!-- openclaw:dreaming:light:end -->";
    const authored = "My annotation\n";
    try {
      const source = path.join(workspace, "Dreams.md");
      await fs.writeFile(source, authored + generated);
      try {
        await fs.link(source, path.join(workspace, "DREAMS.md"));
        await fs.link(source, path.join(workspace, "dreams.md"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
      }
      const entries = await fs.readdir(workspace);
      const inspection = await inspectRetiredDreamingOutput(workspace, store);
      expect(inspection.outputs).toHaveLength(1);
      const selected = inspection.outputs[0]!.path;
      expect(entries).toContain(selected);
      expect(await settleRetiredDreamingOutput(workspace, store, choice)).toMatchObject({ choice });
      expect(receipts.size).toBe(1);
      for (const entry of entries) {
        expect(await fs.readFile(path.join(workspace, entry), "utf8")).toBe(
          choice === "keep" ? authored + generated : authored,
        );
      }
      if (choice === "export") {
        if (process.platform !== "win32") {
          expect((await fs.stat(inspection.exportPath)).mode & 0o777).toBe(0o700);
          expect((await fs.stat(path.join(inspection.exportPath, selected))).mode & 0o777).toBe(
            0o600,
          );
        }
        expect(await fs.readdir(inspection.exportPath)).toEqual([selected]);
        expect(await fs.readFile(path.join(inspection.exportPath, selected), "utf8")).toBe(
          generated,
        );
      }
      expect((await inspectRetiredDreamingOutput(workspace, store)).outputs).toEqual([]);
      for (const key of receipts.keys()) {
        receipts.set(key, { choice });
      }
      const coveredBytes = Buffer.from([0xff, 0xfe, 0x41, 0x00]);
      const coveredPath = path.join(workspace, "DREAMS.md");
      await fs.writeFile(coveredPath, coveredBytes);
      const report = path.join(workspace, "memory", "dreaming", "rem", "legacy.md");
      await fs.mkdir(path.dirname(report), { recursive: true });
      await fs.writeFile(report, generated);
      await fs.link(coveredPath, path.join(path.dirname(report), "kept-alias.md"));
      const expected = [path.join("memory", "dreaming", "rem", "legacy.md")];
      try {
        await fs.writeFile(path.join(workspace, "dReAmS.md"), generated, { flag: "wx" });
        expected.push("dReAmS.md");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
      }
      expect(
        (await inspectRetiredDreamingOutput(workspace, store)).outputs
          .map((output) => output.path)
          .toSorted(),
      ).toEqual(expected.toSorted());
      await settleRetiredDreamingOutput(workspace, store, choice);
      expect(await fs.readFile(coveredPath)).toEqual(coveredBytes);
      expect((await inspectRetiredDreamingOutput(workspace, store)).outputs).toEqual([]);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  },
);

it.each(["export", "discard"] as const)(
  "skips symlinked trees and records %s for a safe root file",
  async (choice) => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "retired-memory-symlink-"));
    const { receipts, store } = createReceiptStore();
    try {
      const target = path.join(workspace, "authored");
      await fs.mkdir(target);
      await fs.writeFile(path.join(target, "notes.md"), "Keep this external note");
      await fs.symlink(target, path.join(workspace, "memory"), "junction");
      const source = path.join(workspace, "DREAMS.md");
      await fs.writeFile(
        source,
        "My note\n<!-- openclaw:dreaming:light:start -->Generated<!-- openclaw:dreaming:light:end -->",
      );
      await settleRetiredDreamingOutput(workspace, store, choice);
      expect(await fs.readFile(source, "utf8")).toBe("My note\n");
      expect(await fs.readFile(path.join(target, "notes.md"), "utf8")).toBe(
        "Keep this external note",
      );
      expect(receipts.size).toBe(1);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  },
);

it.each([false, true])(
  "reuses interrupted hard-link export without reopening older Keep=%s",
  async (olderKeep) => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "retired-memory-retry-"));
    const { receipts, store } = createReceiptStore();
    const generated =
      "<!-- openclaw:dreaming:light:start -->Generated<!-- openclaw:dreaming:light:end -->";
    const kept = path.join(workspace, "DREAMS.md");
    const relativeSource = olderKeep
      ? path.join("memory", "dreaming", "light", "new.md")
      : "DREAMS.md";
    const source = path.join(workspace, relativeSource);
    const report = path.join(workspace, "memory", "dreaming", "rem", "report.md");
    const unlink = fs.unlink;
    try {
      await fs.mkdir(path.dirname(source), { recursive: true });
      await fs.mkdir(path.dirname(report), { recursive: true });
      await fs.writeFile(source, generated);
      await fs.link(source, report);
      if (olderKeep) {
        await fs.writeFile(kept, generated);
        receipts.set(memoryCoreWorkspaceStateKey(workspace), { choice: "keep" });
      }
      const canonicalReport = await fs.realpath(report);
      const failure = vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
        if (file === canonicalReport) {
          throw new Error("synthetic-cleanup-refusal");
        }
        return unlink(file);
      });
      await expect(settleRetiredDreamingOutput(workspace, store, "export")).rejects.toMatchObject({
        cause: { message: "synthetic-cleanup-refusal" },
      });
      failure.mockRestore();
      await settleRetiredDreamingOutput(workspace, store, "export");
      const exported = path.join(workspace, "retired-dreaming-output");
      expect(await fs.readFile(path.join(exported, relativeSource), "utf8")).toBe(generated);
      await expect(
        fs.stat(path.join(exported, "memory", "dreaming", "rem", "report.md")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      if (olderKeep) {
        expect(await fs.readFile(kept, "utf8")).toBe(generated);
        await expect(fs.stat(path.join(exported, "DREAMS.md"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      } else {
        expect(await fs.readdir(exported)).toEqual(["DREAMS.md"]);
      }
      await expect(fs.stat(report)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await inspectRetiredDreamingOutput(workspace, store)).outputs).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await fs.rm(workspace, { recursive: true, force: true });
    }
  },
);

it.each(["annotation", "parent-symlink"] as const)(
  "preserves a report changed during export: %s",
  async (change) => {
    const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "retired-memory-edit-"));
    const workspace = path.join(fixture, "workspace");
    const phase = path.join(workspace, "memory", "dreaming", "rem");
    const report = path.join(phase, "report.md");
    const outside = path.join(fixture, "outside");
    const generated =
      "<!-- openclaw:dreaming:rem:start -->Generated<!-- openclaw:dreaming:rem:end -->";
    const { receipts, store } = createReceiptStore();
    try {
      await fs.mkdir(phase, { recursive: true });
      await fs.mkdir(outside);
      await fs.writeFile(report, generated);
      await fs.link(report, path.join(outside, "report.md"));
      const mkdir = fs.mkdir;
      vi.spyOn(fs, "mkdir").mockImplementationOnce(async (...args) => {
        const result = await mkdir(...args);
        if (change === "annotation") {
          await fs.appendFile(report, "\nMy new annotation\n");
        } else {
          await fs.rename(phase, `${phase}-original`);
          await fs.symlink(outside, phase, "junction");
        }
        return result;
      });
      await expect(settleRetiredDreamingOutput(workspace, store, "export")).rejects.toThrow();
      expect(receipts.size).toBe(0);
      if (change === "annotation") {
        expect(await fs.readFile(report, "utf8")).toBe(`${generated}\nMy new annotation\n`);
      } else {
        expect(await fs.readFile(path.join(outside, "report.md"), "utf8")).toBe(generated);
        expect(await fs.readFile(path.join(`${phase}-original`, "report.md"), "utf8")).toBe(
          generated,
        );
      }
    } finally {
      vi.restoreAllMocks();
      await fs.rm(fixture, { recursive: true, force: true });
    }
  },
);
