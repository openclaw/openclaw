import fs from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { prepareSkillReadIndex } from "../skills/runtime/skill-read-index.js";
import { createCanonicalFixtureSkill } from "../skills/test-support/test-helpers.js";
import { createOpenClawCodingToolsInternalAsync } from "./agent-tools.async.js";
import { getTextContent } from "./test-helpers/agent-tools-fs-helpers.js";

const temps = useAutoCleanupTempDirTracker(afterEach);
const outsideText = "outside selected skill";

it.skipIf(process.platform === "win32")(
  "keeps selected skill reads on their prepared directory",
  async () => {
    const root = await fs.realpath(temps.make("selected-skill-root-"));
    const workspaceDir = path.join(root, "workspace");
    const skillDir = path.join(root, "skills/weather");
    const outside = path.join(root, "outside");
    const pivot = path.join(skillDir, "pivot");
    for (const directory of [workspaceDir, pivot, outside]) {
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(
        path.join(directory, "guide.txt"),
        directory === outside ? outsideText : "inside",
      );
    }
    const skillFile = path.join(skillDir, "SKILL.md");
    await fs.writeFile(skillFile, "# Weather");
    await fs.mkdir(path.join(skillDir, "~"));
    await fs.writeFile(path.join(skillDir, "~/guide.txt"), "literal tilde");
    await fs.mkdir(path.join(skillDir, "a/b"), { recursive: true });
    await fs.writeFile(path.join(skillDir, "a/note.txt"), "through parent alias");
    await fs.writeFile(path.join(skillDir, "note.txt"), "different file");
    await fs.symlink("a/b", path.join(skillDir, "link"));
    const stat = await fs.stat(skillDir, { bigint: true });
    const identity = { realPath: skillDir, dev: stat.dev.toString(), ino: stat.ino.toString() };
    const snapshot = {
      prompt: "",
      skills: [{ name: "weather" }],
      resolvedSkills: [
        {
          ...createCanonicalFixtureSkill({
            name: "weather",
            description: "Weather",
            filePath: skillFile,
            baseDir: skillDir,
            source: "test",
          }),
          resourceRootIdentity: identity,
        },
      ],
    };
    prepareSkillReadIndex(snapshot);
    const tools = await createOpenClawCodingToolsInternalAsync({
      workspaceDir,
      config: { plugins: { enabled: false }, tools: { fs: { workspaceOnly: true } } },
      skillsSnapshot: snapshot,
      toolConstructionPlan: {
        includeBaseCodingTools: true,
        includeShellTools: false,
        includeChannelTools: false,
        includeOpenClawTools: false,
        includePluginTools: false,
      },
    });
    const read = tools.find((tool) => tool.name === "read")!;
    const readText = async (file: string) =>
      getTextContent(await read.execute("skill-read", { path: file }));
    expect(await readText(path.join(pivot, "guide.txt"))).toBe("inside");
    expect(await readText(path.join(skillDir, "~/guide.txt"))).toBe("literal tilde");
    expect(await readText(`${skillDir}/link/../note.txt`)).toBe("through parent alias");
    await expect(readText(path.join(outside, "guide.txt"))).rejects.toThrow(
      /sandbox|outside|escape/i,
    );
    const parked = skillDir + "-parked";
    await fs.rename(skillDir, parked);
    try {
      await fs.symlink(outside, skillDir);
      const replacement = await fs.stat(outside, { bigint: true });
      Object.assign(identity, {
        realPath: outside,
        dev: replacement.dev.toString(),
        ino: replacement.ino.toString(),
      });
      await fs.writeFile(path.join(outside, "classified-document.txt"), outsideText);
      await expect(readText(path.join(skillDir, "classified-documen.txt"))).rejects.toThrow(
        /changed/i,
      );
      await expect(readText(path.join(skillDir, "guide.txt"))).rejects.toThrow(
        /changed|outside|escape|directory/i,
      );
    } finally {
      await fs.unlink(skillDir);
      await fs.rename(parked, skillDir);
    }

    const workspaceAlias = path.join(root, "workspace-link");
    const nestedSkill = path.join(workspaceDir, ".agents/skills/nested");
    await fs.mkdir(nestedSkill, { recursive: true });
    await fs.writeFile(path.join(nestedSkill, "guide.txt"), "nested original");
    await fs.symlink(workspaceDir, workspaceAlias);
    const aliasTools = await createOpenClawCodingToolsInternalAsync({
      workspaceDir: workspaceAlias,
      config: { plugins: { enabled: false }, tools: { fs: { workspaceOnly: true } } },
      skillsSnapshot: {
        prompt: "",
        skills: [{ name: "nested" }],
        resolvedSkills: [
          createCanonicalFixtureSkill({
            name: "nested",
            description: "Nested",
            filePath: path.join(nestedSkill, "SKILL.md"),
            baseDir: nestedSkill,
            source: "test",
          }),
        ],
      },
      toolConstructionPlan: {
        includeBaseCodingTools: true,
        includeShellTools: false,
        includeChannelTools: false,
        includeOpenClawTools: false,
        includePluginTools: false,
      },
    });
    const aliasRead = aliasTools.find((tool) => tool.name === "read")!;
    const aliasPath = path.join(workspaceAlias, ".agents/skills/nested/guide.txt");
    expect(getTextContent(await aliasRead.execute("normal", { path: aliasPath }))).toBe(
      "nested original",
    );
    await fs.rename(nestedSkill, nestedSkill + "-parked");
    await fs.mkdir(nestedSkill);
    await fs.writeFile(path.join(nestedSkill, "guide.txt"), outsideText);
    await expect(aliasRead.execute("changed", { path: aliasPath })).rejects.toThrow(/changed/i);

    const shared = new SharedArrayBuffer(8);
    const control = new Int32Array(shared);
    const worker = new Worker(
      `const fs=require("node:fs");const {workerData,parentPort}=require("node:worker_threads");const a=new Int32Array(workerData.shared);let cycles=0;parentPort.postMessage("ready");try{while(!Atomics.load(a,0)){fs.renameSync(workerData.pivot,workerData.parked);fs.symlinkSync(workerData.outside,workerData.pivot);fs.unlinkSync(workerData.pivot);fs.renameSync(workerData.parked,workerData.pivot);cycles++;}}finally{try{if(fs.lstatSync(workerData.pivot).isSymbolicLink())fs.unlinkSync(workerData.pivot)}catch{};try{fs.renameSync(workerData.parked,workerData.pivot)}catch{};Atomics.store(a,1,cycles);}`,
      { eval: true, workerData: { shared, pivot, parked: pivot + "-parked", outside } },
    );
    const done = new Promise<void>((resolve, reject) => {
      worker.once("exit", (code) =>
        code === 0 ? resolve() : reject(new Error("swap worker exit " + code)),
      );
      worker.once("error", reject);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        worker.once("message", () => resolve());
        worker.once("error", reject);
      });
      for (let attempt = 0; attempt < 100; attempt++) {
        let text: string | undefined;
        try {
          text = await readText(path.join(pivot, "guide.txt"));
        } catch {}
        expect(text ?? "").not.toContain(outsideText);
      }
    } finally {
      Atomics.store(control, 0, 1);
      await done;
    }
    expect(Atomics.load(control, 1)).toBeGreaterThan(0);
    expect(await readText(path.join(pivot, "guide.txt"))).toBe("inside");
  },
  60000,
);
