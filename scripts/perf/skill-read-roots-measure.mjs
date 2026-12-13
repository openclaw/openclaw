// Run in each checkout: node --expose-gc --import ./scripts/tsx.mjs
// scripts/perf/skill-read-roots-measure.mjs <synthetic-worktree> [iterations]
import assert from "node:assert/strict";
import fs from "node:fs";
import { loadavg } from "node:os";
import path from "node:path";
import { getHeapStatistics } from "node:v8";
import { createCoreCodingTools } from "../../src/agents/core-coding-tools.ts";
import { createSyntheticSourceInfo } from "../../src/skills/loading/skill-contract.ts";
import * as skillReads from "../../src/skills/runtime/skill-read-index.ts";

const [workspace, count = "12000"] = process.argv.slice(2);
const iterations = Number(count);
assert(workspace && path.isAbsolute(workspace) && fs.statSync(workspace).isDirectory());
assert(global.gc && Number.isFinite(getHeapStatistics().total_allocated_bytes));
assert(Number.isSafeInteger(iterations) && iterations > 0);

const select =
  skillReads.prepareSkillReadResources ??
  (await import(new URL("../../src/skills/runtime/resource-candidates.ts", import.meta.url).href))
    .resolveSkillResourceCandidates;
const skills = Array.from({ length: 150 }, (_, i) => {
  const [source, location] = [
    ["openclaw-workspace", path.join(workspace, "skills")],
    ["openclaw-project-agents", path.join(workspace, "..", "agent", ".agents", "skills")],
    ["openclaw-plugin", path.join(workspace, "..", "plugin-skills")],
  ][i % 3];
  const name = `synthetic-skill-${i}`;
  const baseDir = path.join(location, name);
  const filePath = path.join(baseDir, "SKILL.md");
  return {
    name,
    description: "Synthetic skill",
    source,
    sourceInfo: createSyntheticSourceInfo(filePath, { source, baseDir }),
    baseDir,
    filePath,
    disableModelInvocation: false,
  };
});
const snapshot = {
  prompt: "",
  skills: skills.map(({ name }) => ({ name })),
  resolvedSkills: skills.slice(0, 96),
  discoverySkills: skills,
};
const options = {
  codingRoot: workspace,
  containmentRoot: workspace,
  includeBaseCodingTools: true,
  shellTools: "full",
  workspaceOnly: true,
  readOnly: false,
  applyPatchEnabled: false,
  applyPatchWorkspaceOnly: true,
  execDefaults: {},
  processDefaults: {},
  skillsSnapshot: snapshot,
};
const emptyPins = [];
const discovered = () => select(snapshot, emptyPins);
const assemble = (resourceSelection) =>
  createCoreCodingTools({ ...options, skillReadResources: resourceSelection });
const measure = (run, samples) => {
  global.gc();
  const allocated = getHeapStatistics().total_allocated_bytes;
  const cpu = process.cpuUsage();
  const start = performance.now();
  for (let i = 0; i < samples; i++) {
    run();
  }
  const wallUs = ((performance.now() - start) * 1_000) / samples;
  const used = process.cpuUsage(cpu);
  return {
    wallUs,
    cpuUs: (used.user + used.system) / samples,
    bytes: (getHeapStatistics().total_allocated_bytes - allocated) / samples,
  };
};

skillReads.prepareSkillReadIndex(snapshot);
const resources = discovered();
const assembleCore = () => assemble(resources);
const selectAndAssemble = () => assemble(discovered());
const toolNames = selectAndAssemble().map((tool) => tool.name);
for (let i = 0; i < 3000; i++) {
  assembleCore();
  selectAndAssemble();
  skillReads.prepareSkillReadIndex({ ...snapshot });
}
const load = loadavg()[0];
const core = measure(assembleCore, iterations);
const endToEnd = measure(selectAndAssemble, iterations);
const snapshotOwner = measure(() => skillReads.prepareSkillReadIndex({ ...snapshot }), 1000);

const roots = new Set(skills.map(({ baseDir }) => baseDir));
const resolve = path.resolve;
let resolutions = 0;
path.resolve = (...parts) => {
  if (parts.length === 1 && roots.has(parts[0])) {
    resolutions++;
  }
  return resolve(...parts);
};
try {
  assert.deepEqual(
    selectAndAssemble().map((tool) => tool.name),
    toolNames,
  );
} finally {
  path.resolve = resolve;
}
console.log(
  JSON.stringify({
    load,
    node: process.version,
    skills: skills.length,
    toolNames,
    resolutions,
    iterations,
    core,
    endToEnd,
    snapshotOwner,
  }),
);
