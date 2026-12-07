// Separate GC/liveness probe; never mix forced collection into latency samples.
// OPENCLAW_STATE_DIR=/path/to/isolated/state node --expose-gc --import ./scripts/tsx.mjs \
// scripts/perf/skill-resource-retention-measure.mjs --baseline-resources /path/to/base/resources.ts
// Compare prior-batch source file objects retained while the next bounded read is pending.
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { "baseline-resources": { type: "string" } } });
assert(process.env.OPENCLAW_STATE_DIR, "Use an isolated OPENCLAW_STATE_DIR");
assert(globalThis.gc, "Run Node with --expose-gc");
assert(values["baseline-resources"], "Pass --baseline-resources <resources.ts>");
const source = (relative) => pathToFileURL(path.resolve(relative)).href;
const resources = source("src/skills/runtime/resources.ts");
const baseline = fs.readFileSync(values["baseline-resources"], "utf8");
registerHooks({
  load(url, context, next) {
    return url === resources + "?retentionBaseline"
      ? {
          format: "module",
          source: stripTypeScriptTypes(baseline, { mode: "transform" }),
          shortCircuit: true,
        }
      : next(url, context);
  },
});
const { registerAgentWorkspaceAccess } = await import(source("src/agents/workspace-access.ts"));
const implementations = [
  ["baseline", await import(resources + "?retentionBaseline")],
  ["candidate", await import(resources)],
];
const results = {};
const artifacts = [];
for (const [label, implementation] of implementations) {
  const root = path.resolve("synthetic-retention", label);
  const references = [];
  const retained = [];
  const skills = Array.from({ length: 6 }, (_, index) => {
    const name = `skill-${index}`;
    const baseDir = path.join(root, "skills", name);
    return {
      name,
      description: "Synthetic skill",
      baseDir,
      filePath: path.join(baseDir, "SKILL.md"),
      source: "openclaw-workspace",
    };
  });
  const unexpected = () => {
    throw new Error("Unexpected filesystem bridge use");
  };
  const release = registerAgentWorkspaceAccess(root, {
    bridge: { readFile: unexpected, writeFile: unexpected, stat: unexpected },
    loadSkills: async () => ({
      entries: [],
      executionEntries: [],
      runtime: { platform: process.platform, bins: [] },
    }),
    skillResources: {
      readInstructions: async () => "",
      resolveExplicitSkill: async () => null,
      readSkillFiles: async (skill) => {
        if (Number(skill.name.at(-1)) >= 4) {
          // Leave the creation job so WeakRef's keep-alive rule cannot hide collection.
          await setImmediate();
          globalThis.gc();
          retained.push(references.slice(0, 4).filter((reference) => reference.deref()).length);
        }
        const file = { path: "SKILL.md", content: `# ${skill.name}\n` + "x".repeat(100_000) };
        references.push(new WeakRef(file));
        return [file];
      },
    },
  });
  try {
    const delivery = await implementation.prepareSkillResourceDelivery(
      { prompt: "", skills: skills.map(({ name }) => ({ name })), resolvedSkills: skills },
      () => {},
      [],
      root,
    );
    assert.equal(delivery.skills.length, 6);
    artifacts.push(delivery.skills.map(({ sourcePath: _source, ...skill }) => skill));
    results[label] = { priorBatchFileObjectsDuringNextRead: retained };
  } finally {
    release();
  }
}
assert.deepEqual(artifacts[0], artifacts[1]);
console.log(JSON.stringify({ node: process.version, ...results }, null, 2));
