import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { offerDreamingOutputRetirement } from "./doctor-dreaming-output.js";

const tempDirs = createTempDirTracker();

afterEach(() => {
  closeOpenClawStateDatabaseForTest();
  tempDirs.cleanup();
});

it.each(["keep", "export", "discard"] as const)(
  "records %s once and leaves mixed and ordinary memory alone",
  async (choice) => {
    const root = tempDirs.make("doctor-retired-dreaming-");
    const workspace = path.join(root, "workspace");
    const folder = path.join(workspace, "memory/dreaming/deep");
    fs.mkdirSync(folder, { recursive: true });
    const generated =
      "# Deep Sleep\n\n- Ranked 1 candidate(s) for durable promotion.\n- Promoted 0 candidate(s) into MEMORY.md.";
    const mixed = generated + "\nPersonal annotations.";
    const source = path.join(folder, "2026-11-01.md");
    const mixedPath = path.join(folder, "2026-11-02.md");
    const memory = path.join(workspace, "MEMORY.md");
    fs.writeFileSync(source, generated);
    fs.writeFileSync(mixedPath, mixed);
    fs.writeFileSync(memory, "Ordinary memory.\n");
    const exportPath = path.join(
      workspace,
      ".openclaw-retired-dreaming",
      path.relative(workspace, source),
    );
    let prompts = 0;
    const params: Parameters<typeof offerDreamingOutputRetirement>[0] = {
      cfg: { agents: { defaults: { workspace } } },
      env: { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") },
      prompter: {
        async selectRuntimeRepair(options) {
          prompts++;
          return options.options.find((option) => option.value === choice)?.value;
        },
      },
    };
    const result = await offerDreamingOutputRetirement(params);
    expect(result.warnings).toEqual([]);
    expect(result.changes).toHaveLength(1);
    expect(await offerDreamingOutputRetirement(params)).toEqual({ changes: [], warnings: [] });
    expect(prompts).toBe(1);
    expect(fs.existsSync(source)).toBe(choice === "keep");
    expect(fs.existsSync(exportPath)).toBe(choice === "export");
    if (choice !== "discard") {
      expect(fs.readFileSync(choice === "keep" ? source : exportPath, "utf8")).toBe(generated);
    }
    expect(fs.readFileSync(mixedPath, "utf8")).toBe(mixed);
    expect(fs.readFileSync(memory, "utf8")).toBe("Ordinary memory.\n");
  },
);
