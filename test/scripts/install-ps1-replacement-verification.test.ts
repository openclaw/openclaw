import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { extractFunctionBody } from "./install-ps1.test-support.js";

const source = readFileSync("scripts/install.ps1", "utf8");

it.each([
  ["Install-OpenClawFromGit", "node $entryPath --version"],
  ["Main", "& $npmCandidate --version"],
])("%s verifies the CLI exit status without redirecting native stderr", (owner, command) => {
  const lines = extractFunctionBody(source, owner)
    .split(/\r?\n/)
    .map((line) => line.trim());
  const probe = lines.indexOf(command + " | Out-Null");
  expect(probe).toBeGreaterThanOrEqual(0);
  expect(lines[probe + 1]).toBe("if ($LASTEXITCODE -ne 0) {");
});
