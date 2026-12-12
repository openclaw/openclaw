import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it } from "vitest";
import {
  createTestRuntime,
  pathResolveCommand,
  pathSetCommand,
  stderrText,
  stdoutText,
} from "./cli.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function fileFixture(filename: string) {
  const workspaceDir = tempDirs.make("oc-path-cli-io-errors-");
  return { workspaceDir, filePath: join(workspaceDir, filename) };
}

it.each<[string, { json?: boolean; human?: boolean }]>([
  ["json", { json: true }],
  ["human", { human: true }],
])("CLI-R06 reports an unreadable file inside the %s error envelope", async (_mode, mode) => {
  const { workspaceDir } = fileFixture("missing.md");
  const rt = createTestRuntime();
  await pathResolveCommand("oc://missing.md/heading", { cwd: workspaceDir, ...mode }, rt);
  const output = `${stdoutText(rt)}${stderrText(rt)}`;
  expect(rt.exitCode).toBe(2);
  expect(output).toContain("OC_PATH_FILE_UNREADABLE");
  expect(output).toContain("ENOENT");
  if (mode.json === true) {
    expect(JSON.parse(stdoutText(rt))).toMatchObject({
      ok: false,
      error: { type: "cli_error", code: "OC_PATH_FILE_UNREADABLE" },
    });
  }
});

// Root and DAC-override containers ignore the 0o444 mode, so the write would
// succeed there; skip those the way root-memory-files.test.ts does. Windows keeps
// the case: 0o444 becomes the read-only attribute and fs.writeFile fails at open,
// and fs.rmSync chmods read-only entries before retrying its own cleanup.
const canDenyWrites = process.getuid?.() !== 0;
it.runIf(canDenyWrites).each<[string, { json?: boolean; human?: boolean }]>([
  ["json", { json: true }],
  ["human", { human: true }],
])("CLI-S11 reports a failed write inside the %s error envelope", async (_mode, mode) => {
  const { workspaceDir, filePath } = fileFixture("note.md");
  const before = "---\nname: old\n---\n";
  writeFileSync(filePath, before, "utf-8");
  chmodSync(filePath, 0o444);
  const rt = createTestRuntime();
  await pathSetCommand(
    "oc://note.md/[frontmatter]/name",
    "new",
    { cwd: workspaceDir, ...mode },
    rt,
  );
  const output = `${stdoutText(rt)}${stderrText(rt)}`;
  expect(rt.exitCode).toBe(2);
  expect(output).toContain("OC_PATH_WRITE_FAILED");
  expect(output).toContain("The file was left unchanged");
  expect(output).not.toContain("restore it from a backup");
  expect(readFileSync(filePath, "utf-8")).toBe(before);
  if (mode.json === true) {
    expect(JSON.parse(stdoutText(rt))).toMatchObject({
      ok: false,
      error: { type: "cli_error", code: "OC_PATH_WRITE_FAILED" },
    });
  }
});
