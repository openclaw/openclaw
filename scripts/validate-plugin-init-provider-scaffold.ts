import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { runPluginsInitCommand } from "../src/cli/plugins-authoring-command.js";

type InspectorReport = {
  status?: unknown;
  issues?: { code?: unknown }[];
  summary?: {
    breakageCount?: unknown;
    warningCount?: unknown;
    issueCount?: unknown;
  };
};

const artifactRoot = path.resolve(
  process.env.OPENCLAW_PLUGIN_INIT_VALIDATE_ROOT ?? ".artifacts/plugin-init-provider-scaffold",
);
const projectDir = path.join(artifactRoot, "plugin-init-test");
const reportPath = path.join(projectDir, ".clawhub-validation", "plugin-inspector-report.json");

function run(command: string, args: string[], cwd: string): void {
  console.log(`$ ${[command, ...args].join(" ")}`);
  const result = spawnSync(command, args, {
    cwd,
    env: process.env,
    stdio: "inherit",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with status ${result.status}`);
  }
}

function readInspectorReport(): InspectorReport {
  if (!fs.existsSync(reportPath)) {
    throw new Error(`ClawHub validation report not found: ${reportPath}`);
  }
  return JSON.parse(fs.readFileSync(reportPath, "utf8")) as InspectorReport;
}

function assertInspectorWarnings(expectedCodes: string[]): void {
  const report = readInspectorReport();
  assert.equal(report.status, "pass");
  assert.equal(report.summary?.breakageCount, 0);
  assert.equal(report.summary?.warningCount, expectedCodes.length);
  assert.equal(report.summary?.issueCount, expectedCodes.length);
  assert.deepEqual(
    report.issues?.map((issue) => issue.code),
    expectedCodes,
  );
}

fs.rmSync(projectDir, { force: true, recursive: true });
fs.mkdirSync(artifactRoot, { recursive: true });

await runPluginsInitCommand("plugin-init-test", {
  directory: projectDir,
  name: "Plugin Init Test",
  type: "provider",
});

run("npm", ["install", "--no-audit", "--fund=false"], projectDir);
run("npm", ["run", "validate"], projectDir);
assertInspectorWarnings(["package-icon-missing"]);

// Add a valid one-pixel PNG as an author would; the finished package must be clean.
fs.mkdirSync(path.join(projectDir, "assets"), { recursive: true });
fs.writeFileSync(
  path.join(projectDir, "assets", "icon.png"),
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOQiE4BAAFmANho6kYkAAAAAElFTkSuQmCC",
    "base64",
  ),
);
run("npm", ["run", "validate"], projectDir);
assertInspectorWarnings([]);
run("npm", ["test"], projectDir);

console.log(`Generated provider scaffold passed ClawHub validation: ${projectDir}`);
