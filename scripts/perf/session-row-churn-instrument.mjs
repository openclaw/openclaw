#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { EOL } from "node:os";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    check: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});
if (values.help) {
  console.log(
    "Usage: session-row-churn-instrument.mjs [--check]\nInstrument a disposable benchmark checkout. --check validates the source anchors without writing.",
  );
  process.exit(0);
}

// Validate every file before writing the first. A drifted anchor invalidates the whole pair.
const changes = new Map();
function edit(path, probeImport, replacements) {
  let source = readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
  for (const [anchors, replacement] of replacements) {
    // Baseline and candidate projection revisions install the row at different anchors.
    const choices = Array.isArray(anchors) ? anchors : [anchors];
    const matches = choices.filter((anchor) => source.includes(anchor));
    assert(matches.length === 1, `Expected one of ${choices.join(" or ")} in ${path}`);
    const [anchor] = matches;
    assert(
      source.indexOf(anchor) === source.lastIndexOf(anchor),
      `Duplicate anchor in ${path}: ${anchor}`,
    );
    source = source.replace(anchor, replacement);
  }
  changes.set(path, `${probeImport}\n${source}`);
}

edit(
  "src/infra/main-thread-stall.ts",
  'import { r2Task } from "../../scripts/perf/session-row-churn-probe.js";',
  [
    [
      "  return observer ? observer.run(name, run, phase) : run();",
      "  return r2Task(name, () => observer ? observer.run(name, run, phase) : run(), phase);",
    ],
  ],
);
edit(
  "src/gateway/session-list-filters.ts",
  'import { r2SearchStart, r2SearchMatch, r2SearchBuild, r2SearchEnd } from "../../scripts/perf/session-row-churn-probe.js";',
  [
    [
      "  const { cfg, opts, now, configuredAgentIds } = params;",
      "$&\n  const r2Search = r2SearchStart(opts.search);",
    ],
    ["    ? (key: string, entry: SessionEntry): boolean => {", "$&\n        r2SearchMatch();"],
    ["        if (!fields) {", "$&\n          r2SearchBuild(storeKey, entry);"],
    [
      "  const { people: visiblePeople, overflow } = projectSessionPeopleFacet(people, selectedProfileId);",
      "  r2SearchEnd(r2Search);\n$&",
    ],
  ],
);
edit(
  "src/gateway/session-row-presentation.ts",
  'import { r2PresentCalled, r2PresentMiss, r2Presentation } from "../../scripts/perf/session-row-churn-probe.js";',
  [
    [
      "  ): GatewaySessionRow | null => {\n    const run = active(record);",
      "  ): GatewaySessionRow | null => {\n    r2PresentCalled();\n    const run = active(record);",
    ],
    ["    const row = projection.present(record, {", "    r2PresentMiss();\n$&"],
    ...["cached.row, cached", "snapshot, view", "row"].map((value) => [
      `return projectModels(${value});`,
      `return r2Presentation(projectModels(${value}));`,
    ]),
  ],
);
edit(
  "src/gateway/session-row-prepared-read.ts",
  'import { r2Consume } from "../../scripts/perf/session-row-churn-probe.js";',
  [["    return consume(read);", "    return r2Consume(() => consume(read));"]],
);
edit(
  "src/gateway/session-row-projection.ts",
  'import { r2Materialized } from "../../scripts/perf/session-row-churn-probe.js";',
  [
    [
      ["    const previousBoard = row.hasBoard;", "    revisions.materialized(row, {"],
      "    r2Materialized(row, prepared);\n$&",
    ],
  ],
);

for (const [path, source] of changes) {
  if (!values.check) {
    writeFileSync(path, source.replaceAll("\n", EOL));
  }
  console.log(`${values.check ? "checked" : "instrumented"} ${path}`);
}
