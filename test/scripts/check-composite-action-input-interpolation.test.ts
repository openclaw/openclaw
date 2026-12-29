import { spawnSync } from "node:child_process";
import { EOL } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { createScriptTestHarness } from "./test-helpers.js";
import { writeFixtureFiles } from "./z0632-fixtures.test-support.js";

const { createTempDir } = createScriptTestHarness();
const scriptPath = path.resolve("scripts/check-composite-action-input-interpolation.mjs");
const action = (steps: string, using = "composite") =>
  `name: fixture\nruns:\n  using: ${using}\n  steps:\n${steps}`;

function runCheck(actions: Record<string, string>) {
  const cwd = createTempDir("openclaw-composite-action-inputs-");
  writeFixtureFiles(path.join(cwd, ".github/actions"), actions);
  return spawnSync(resolveTestNodeExecPath(), [scriptPath], { cwd, encoding: "utf8" });
}

it("reports every direct inputs interpolation in path and line order", () => {
  const result = runCheck({
    "z/action.yml": action('    - shell: bash\n      run: |\n        echo "${{ inputs.value }}"'),
    "a/nested/action.yaml": action('    - run: echo "${{ inputs.note }}"'),
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toBe("");
  expect(result.stdout).toBe(
    [
      "Disallowed direct inputs interpolation in composite run blocks:",
      `- ${path.join(".github", "actions", "a", "nested", "action.yaml")}:5: - run: echo "\${{ inputs.note }}"`,
      `- ${path.join(".github", "actions", "z", "action.yml")}:7: echo "\${{ inputs.value }}"`,
      "Use env: and reference shell variables instead.",
      "",
    ].join(EOL),
  );
});

it.each([
  { name: "first step key", using: "composite", firstKey: true },
  { name: "double-quoted using", using: '"composite"', firstKey: false },
  { name: "single-quoted using", using: "'composite'", firstKey: false },
  { name: "quoted using with a comment", using: '"composite" # runtime', firstKey: true },
])("rejects direct interpolation with $name", ({ using, firstKey }) => {
  const result = runCheck({
    "unsafe/action.yml": action(
      firstKey
        ? '    - run: |\n        echo "${{ inputs.value }}"\n      shell: bash'
        : '    - shell: bash\n      run: echo "${{ inputs.value }}"',
      using,
    ),
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toContain(".github/actions/unsafe/action.yml:6");
  expect(result.stdout).toContain("Disallowed direct inputs interpolation");
});

it("allows env indirection and ignores non-composite actions", () => {
  const result = runCheck({
    "safe/action.yml": action(
      '    - run: |\n        echo "$TOKEN"\n      shell: bash\n      env:\n        TOKEN: ${{ inputs.token }}',
    ),
    "non-composite/action.yml": action(
      '    - run: echo "${{ inputs.token }}"',
      "node24\n  main: dist/index.js",
    ),
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("No direct inputs interpolation found");
});
