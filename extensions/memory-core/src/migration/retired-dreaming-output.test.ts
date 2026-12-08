import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  inspectRetiredDreamingOutput,
  settleRetiredDreamingOutput,
} from "./retired-dreaming-output.js";

it.each(["keep", "export", "discard"] as const)(
  "preserves authored notes and remembers %s without repeated exports",
  async (choice) => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "retired-memory-"));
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
      await fs.writeFile(daily, authored + generated);
      await fs.writeFile(path.join(workspace, "MEMORY.md"), "Already-promoted memory\n");
      await fs.writeFile(
        path.join(workspace, "transcript.jsonl"),
        '{"role":"user","text":"Original"}\n',
      );
      await settleRetiredDreamingOutput(workspace, store, choice);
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
      expect(await fs.readFile(diary, "utf8")).toBe(annotatedDiary);
      expect((await inspectRetiredDreamingOutput(workspace, store)).outputs).toEqual([]);
      await settleRetiredDreamingOutput(workspace, store, choice);
      expect(receipts.size).toBe(1);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  },
);
