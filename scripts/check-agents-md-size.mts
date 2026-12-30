#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { DEFAULT_BOOTSTRAP_MAX_CHARS as maxChars } from "../src/agents/embedded-agent-helpers/bootstrap-limits.ts";

const files = execFileSync("git", ["ls-files", "-z", "--", "AGENTS.md", "*/AGENTS.md"], {
  encoding: "utf8",
})
  .split("\0")
  .filter(Boolean);

let failed = false;
for (const file of files) {
  const chars = readFileSync(file, "utf8").length;
  if (chars > maxChars) {
    failed = true;
    console.error(
      `${file}: ${chars} chars exceeds the ${maxChars}-char workspace bootstrap cap by ${chars - maxChars}. ` +
        "Cut rules, or move subsystem rules to the owning scoped AGENTS.md.",
    );
  }
}
if (failed) {
  process.exitCode = 1;
} else {
  console.log(`AGENTS.md size check: ${files.length} files within ${maxChars} chars.`);
}
