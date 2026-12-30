#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { loadavg } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { observationFileId } from "../lib/ci-test-observations.mjs";

const { values } = parseArgs({
  options: {
    input: { type: "string" },
    small: { type: "boolean", default: false },
    selector: { type: "string" },
    decoder: { type: "string" },
    changed: { type: "string", multiple: true },
  },
});
assert(values.input === undefined || values.input.length > 0, "Input path must not be empty");
assert(values.small !== Boolean(values.input), "Choose --input <observations.json> or --small");
assert(values.selector !== "", "Selector path must not be empty");
assert(values.decoder !== "", "Decoder path must not be empty");
const { decodeTestObservations } = await import(
  values.decoder
    ? pathToFileURL(path.resolve(values.decoder)).href
    : new URL("../lib/ci-test-observations.mjs", import.meta.url).href
);
const { planAdaptiveSelection } = await import(
  values.selector
    ? pathToFileURL(path.resolve(values.selector)).href
    : new URL("../lib/ci-adaptive-selection.mjs", import.meta.url).href
);
const input = values.small ? undefined : JSON.parse(readFileSync(values.input, "utf8"));
const raw = values.small
  ? {
      version: 1,
      context: {
        repository: "example/project",
        revision: "a".repeat(40),
        tree: "b".repeat(40),
        configDigest: "c".repeat(64),
        lockDigest: "d".repeat(64),
        environmentDigest: "e".repeat(64),
      },
      invocations: [
        {
          files: ["a", "b"].map((name) => ({
            file: `src/${name}.test.ts`,
            project: "unit",
            pool: "forks",
            complete: true,
            outcome: "passed",
            dependencies: [`src/${name}.ts`, "src/shared.ts"],
          })),
        },
      ],
    }
  : (input?.observations ?? input);

function measure(phase) {
  const iterations = values.small && phase === "warm" ? 1000 : 1;
  const cpuBefore = process.cpuUsage();
  let decodeMs = 0;
  let selectionMs = 0;
  let plan;
  let edges;
  for (let index = 0; index < iterations; index++) {
    const started = performance.now();
    const observations = decodeTestObservations(raw);
    const decoded = performance.now();
    const inventory = new Map();
    for (const { file, project, pool } of observations.invocations.flatMap(
      (invocation) => invocation.files,
    )) {
      const entry = { file, project, pool };
      inventory.set(observationFileId(entry), entry);
    }
    const files = [...inventory.values()];
    plan = planAdaptiveSelection(observations, {
      version: 1,
      context: { ...observations.context, revision: "f".repeat(40) },
      baselineRevision: observations.context.revision,
      baselineTree: observations.context.tree,
      files,
      changedFiles:
        values.changed ??
        (values.small ? ["src/a.ts"] : files.slice(-1).map((entry) => entry.file)),
      audit: false,
    });
    decodeMs += decoded - started;
    selectionMs += performance.now() - decoded;
    if (edges === undefined) {
      edges = observations.invocations.reduce(
        (sum, invocation) =>
          sum + invocation.files.reduce((count, row) => count + (row.dependencies?.length ?? 0), 0),
        0,
      );
    }
  }
  const cpu = process.cpuUsage(cpuBefore);
  return {
    phase,
    iterations,
    edges,
    files: plan.scheduledCount,
    selected: plan.candidateCount,
    decodeMs: decodeMs / iterations,
    selectionMs: selectionMs / iterations,
    totalMs: (decodeMs + selectionMs) / iterations,
    cpuMs: (cpu.user + cpu.system) / 1000 / iterations,
    sha256: createHash("sha256").update(JSON.stringify(plan)).digest("hex"),
  };
}

const loadBefore = loadavg();
const samples = [measure("cold"), measure("warm")];
console.log(
  JSON.stringify({
    workload: values.small ? "two-files-four-edges" : "captured-observations",
    node: process.version,
    bun: process.versions.bun ?? null,
    loadBefore,
    loadAfter: loadavg(),
    maxRssKiB: process.resourceUsage().maxRSS,
    samples,
  }),
);
