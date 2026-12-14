import { execFileSync } from "node:child_process";
import { afterEach, expect, it } from "vitest";
import { collectBlanketLintDisables } from "../../scripts/check-lint-disables.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

it("rejects only real blanket directives in the selected snapshot", () => {
  const root = dirs.make("openclaw-blanket-lint-");
  const { write } = fixtureFiles(root);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env: createNestedGitEnv(), stdio: "ignore" });
  git("init");
  write("src/staged.ts", "// eslint-disable-next-line -- explanation only\nvalue();\n");
  write("src/named.ts", "/* oxlint-disable no-console */ console.log('/* eslint-disable */');\n");
  write("src/schema.generated.ts", "/* oxlint-disable */\n");
  git("add", ".");
  write("src/staged.ts", "value();\n");
  write("ui/src/untracked.tsx", "/* oxlint-disable */\n");
  expect(collectBlanketLintDisables(root, true)).toEqual(["src/staged.ts"]);
  expect(collectBlanketLintDisables(root)).toEqual(["ui/src/untracked.tsx"]);
});
