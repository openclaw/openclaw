import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { listMemoryFiles } from "../../packages/memory-host-sdk/src/host/internal.js";
import { createDoctorPrompterFixture } from "../flows/doctor-health-context.test-support.js";
import { appendMemoryHostEvent } from "../memory-host-sdk/events.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { maybeRepairMemoryRecallHealth } from "./doctor-memory-recall.js";
import { retiredMemoryOwner } from "./doctor-retired-memory.js";

function memoryOwner(env: NodeJS.ProcessEnv) {
  const owner = retiredMemoryOwner(env);
  if (!owner) {
    throw new Error("Missing bundled Memory Core test artifact");
  }
  return owner;
}

it.each(["keep", "export", "discard"] as const)(
  "applies %s only once to recorded Dreaming reports",
  async (choice) => {
    await withOpenClawTestState({ label: "retired-reports" }, async (state) => {
      const workspace = path.join(state.root, "workspace");
      const cfg = { agents: { defaults: { workspace } } };
      const folder = path.join(workspace, "memory/dreaming/light");
      await fs.mkdir(folder, { recursive: true });
      const reportPath = path.join(folder, "2026-01-01.md");
      const exported = path.join(workspace, "memory/dreaming/exported/light/2026-01-01.md");
      const content = "# Light Sleep\n\n- generated\n";
      const preserved = [
        "MEMORY.md",
        "DREAMS.md",
        "memory/2026-01-01.md",
        "memory/dreaming/light/2026-01-02.md",
        "transcript.jsonl",
      ];
      for (const file of preserved) {
        await fs.writeFile(path.join(workspace, file), "user data\n");
      }
      const inlinePath = path.join(workspace, "memory/2026-01-01.md");
      const daily =
        "user data\n\n## Light Sleep\n<!-- openclaw:dreaming:light:start -->\n- generated\n<!-- openclaw:dreaming:light:end -->\n";
      await fs.writeFile(inlinePath, daily);
      const copy = path.join(state.root, "daily-copy.md");
      await fs.link(inlinePath, copy);
      await fs.writeFile(reportPath, content);
      await appendMemoryHostEvent(workspace, {
        type: "memory.dream.completed",
        timestamp: new Date().toISOString(),
        outcome: "completed",
        phase: "light",
        lineCount: 1,
        storageMode: "both",
        inlinePath,
        reportPath,
      });
      await (await memoryOwner(state.env).plan(cfg)).apply();
      await maybeRepairMemoryRecallHealth({
        cfg,
        prompter: createDoctorPrompterFixture(true, false),
      });
      expect(await fs.readFile(reportPath, "utf8")).toBe(content);
      const prompter = createDoctorPrompterFixture(true, true);
      const select = vi.spyOn(prompter, "selectRuntimeRepair").mockResolvedValue(choice);
      await maybeRepairMemoryRecallHealth({ cfg, prompter });
      await maybeRepairMemoryRecallHealth({ cfg, prompter });
      expect(select).toHaveBeenCalledOnce();
      expect(await fs.readFile(copy, "utf8")).toBe(daily);
      expect((await fs.stat(inlinePath)).nlink).toBe(2);
      expect((await memoryOwner(state.env).plan(cfg)).preview).toEqual([]);
      expect(await fs.readFile(reportPath, "utf8").catch(() => null)).toBe(
        choice === "keep" ? content : null,
      );
      expect(await fs.readFile(exported, "utf8").catch(() => null)).toBe(
        choice === "export" ? content : null,
      );
      if (choice === "export") {
        expect(await listMemoryFiles(workspace)).not.toContain(exported);
        expect(await listMemoryFiles(workspace, undefined, undefined, undefined, false)).toContain(
          exported,
        );
      }
      for (const file of preserved) {
        expect(await fs.readFile(path.join(workspace, file), "utf8")).toBe(
          path.join(workspace, file) === inlinePath ? daily : "user data\n",
        );
      }
    });
  },
);

it("preserves edited and uncorroborated reports even with unchanged timestamps", async () => {
  await withOpenClawTestState({ label: "edited-reports" }, async (state) => {
    const workspace = path.join(state.root, "workspace");
    const folder = path.join(workspace, "memory/dreaming/light");
    await fs.mkdir(folder, { recursive: true });
    const reportPath = path.join(folder, "2026-01-01.md");
    const inlinePath = path.join(workspace, "memory/2026-01-01.md");
    const original = "# Light Sleep\n\n- generated\n";
    await fs.writeFile(reportPath, original);
    await fs.writeFile(
      inlinePath,
      "## Light Sleep\n<!-- openclaw:dreaming:light:start -->\n- generated\n<!-- openclaw:dreaming:light:end -->\n",
    );
    const mtime = (await fs.stat(reportPath)).mtime;
    const prompter = createDoctorPrompterFixture(true, true);
    const select = vi.spyOn(prompter, "selectRuntimeRepair").mockResolvedValue("discard");
    const copy = path.join(state.root, "linked-report.md");
    for (const { content, scenario } of [
      { content: original + "My note\n", scenario: "appended" },
      { content: "# Light Sleep\n\n- my edit\n", scenario: "edited" },
      { content: original, scenario: "linked" },
      { content: original, scenario: "missing-daily" },
    ]) {
      if (scenario === "missing-daily") {
        await fs.unlink(inlinePath);
      } else if (scenario === "linked") {
        await fs.link(reportPath, copy);
      }
      await fs.writeFile(reportPath, content);
      await fs.utimes(reportPath, mtime, mtime);
      await appendMemoryHostEvent(workspace, {
        type: "memory.dream.completed",
        timestamp: new Date().toISOString(),
        outcome: "completed",
        phase: "light",
        lineCount: 1,
        storageMode: "both",
        reportPath,
        inlinePath,
      });

      await (await memoryOwner(state.env).plan({ agents: { defaults: { workspace } } })).apply();
      await maybeRepairMemoryRecallHealth({
        cfg: { agents: { defaults: { workspace } } },
        prompter,
      });
      if (scenario === "linked") {
        expect((await fs.stat(copy)).nlink).toBe(2);
        expect(await fs.readFile(copy, "utf8")).toBe(original);
        await fs.unlink(copy);
      }
      expect(select).not.toHaveBeenCalled();
      expect(await fs.readFile(reportPath, "utf8")).toBe(content);
    }
  });
});

it.each(["before", "during"] as const)(
  "preserves the last copy if the daily block changes %s review",
  async (when) => {
    await withOpenClawTestState({ label: "last-report-copy" }, async (state) => {
      const workspace = state.workspaceDir;
      const cfg = { agents: { defaults: { workspace } } };
      const reportPath = path.join(workspace, "memory/dreaming/rem/2026-01-01.md");
      const inlinePath = path.join(workspace, "memory/2026-01-01.md");
      const content = "# REM Sleep\n\n- generated\n";
      await fs.mkdir(path.dirname(reportPath), { recursive: true });
      await fs.writeFile(reportPath, content);
      await fs.writeFile(
        inlinePath,
        "## REM Sleep\n<!-- openclaw:dreaming:rem:start -->\n- generated\n<!-- openclaw:dreaming:rem:end -->\n",
      );
      await appendMemoryHostEvent(workspace, {
        type: "memory.dream.completed",
        timestamp: new Date().toISOString(),
        outcome: "completed",
        phase: "rem",
        lineCount: 1,
        storageMode: "both",
        inlinePath,
        reportPath,
      });
      await (await memoryOwner(state.env).plan(cfg)).apply();
      expect((await memoryOwner(state.env).reports(workspace).pending()).size).toBe(1);
      if (when === "before") {
        await fs.unlink(inlinePath);
      }
      const prompter = createDoctorPrompterFixture(true, true);
      const select = vi.spyOn(prompter, "selectRuntimeRepair").mockImplementation(async () => {
        await fs.writeFile(inlinePath, "Edited by hand\n");
        return "discard";
      });
      await maybeRepairMemoryRecallHealth({ cfg, prompter });
      expect(select).toHaveBeenCalledTimes(when === "during" ? 1 : 0);
      expect(await fs.readFile(reportPath, "utf8")).toBe(content);
    });
  },
);
