import { writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { execNodeEvalSync } from "../../src/test-utils/node-process.js";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();

it("loads replacement code with the original module URL and relative imports", () => {
  const current = createTempDir("perf-current-");
  const baseline = createTempDir("perf-baseline-");
  const owner = path.join(current, "owner.mjs");
  const replacement = path.join(baseline, "owner.mjs");
  writeFileSync(owner, 'export default "original source";');
  writeFileSync(path.join(current, "sibling.mjs"), 'export default "current sibling";');
  writeFileSync(path.join(baseline, "sibling.mjs"), 'export default "baseline sibling";');
  writeFileSync(
    replacement,
    'import sibling from "./sibling.mjs"; export default [import.meta.url, sibling];',
  );

  const ownerUrl = pathToFileURL(owner).href;
  const hook = new URL("../../scripts/lib/perf-owner-replacement.ts", import.meta.url).href;
  const output = execNodeEvalSync(
    `import { registerPerfOwnerReplacement } from ${JSON.stringify(hook)};
     registerPerfOwnerReplacement(${JSON.stringify(ownerUrl)}, ${JSON.stringify(replacement)});
     const { default: value } = await import(${JSON.stringify(ownerUrl)});
     console.log(JSON.stringify(value));`,
    { timeout: 10_000 },
  );
  expect(JSON.parse(output)).toEqual([ownerUrl, "current sibling"]);
});
