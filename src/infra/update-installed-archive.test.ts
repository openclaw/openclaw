import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { applyInstalledPackage } from "./update-installed-archive.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.unstubAllEnvs());

it("starts no update when packing the installed package used up the time limit", async () => {
  const root = dirs.make("installed-package-");
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name: "openclaw", version: "2026.12.30" }),
  );
  await fs.writeFile(path.join(root, "release-launcher-profile.generated.mjs"), "");
  vi.stubEnv("OPENCLAW_PROFILE", "ops");
  const update = vi.fn();
  const attach = vi.fn();
  await expect(
    applyInstalledPackage(root, { tag: `file:${root}`, timeoutMs: 1 }, update, attach),
  ).rejects.toThrow(/time limit was reached.*longer --timeout/);
  expect(update).not.toHaveBeenCalled();
  expect(attach).not.toHaveBeenCalled();
});
