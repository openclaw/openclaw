import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { runBuiltCli } from "./cli-json-stdout.test-support.js";
import { useAutoCleanupTempDirTracker } from "./helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("rejects a blank memory search override instead of reporting no matches", async () => {
  const root = tempDirs.make("openclaw-memory-search-json-");
  const workspace = path.join(root, "workspace");
  const configPath = path.join(root, "openclaw.json");
  await fs.mkdir(workspace);
  await fs.writeFile(
    path.join(workspace, "MEMORY.md"),
    "The synthetic keyword is fixtureorchid.\n",
  );
  await fs.writeFile(
    configPath,
    JSON.stringify({
      agents: { entries: { main: { workspace } } },
      memory: { search: { provider: "none", store: { vector: { enabled: false } } } },
      plugins: { allow: ["memory-core"] },
    }),
  );
  const search = (positional: string, query: string) =>
    runBuiltCli(
      root,
      ["memory", "search", positional, "--query", query, "--agent", "main", "--json"],
      {
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_STATE_DIR: path.join(root, "state"),
        NO_COLOR: "1",
        CI: "1",
      },
      { inheritEnvironment: false },
    );

  const missingQuery = "Missing search query. Provide a positional query or use --query <text>.";
  const blank = search("fixtureorchid", " \t ");
  expect(blank.error, blank.stderr).toBeUndefined();
  expect(blank.status, blank.stdout).toBe(1);
  expect(JSON.parse(blank.stdout)).toEqual({
    ok: false,
    error: { type: "cli_error", message: missingQuery },
  });
  expect(blank.stderr).toContain(missingQuery);

  const corrected = search("unmatchedterm", "fixtureorchid");
  expect(corrected.error, corrected.stderr).toBeUndefined();
  expect(corrected.status, corrected.stderr).toBe(0);
  expect(JSON.parse(corrected.stdout)).toMatchObject({
    results: [{ path: "MEMORY.md", snippet: expect.stringContaining("fixtureorchid") }],
  });
});
