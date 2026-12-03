import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSuiteTempRootTracker } from "../test-helpers/temp-dir.js";
import { installPackageDir } from "./install-package-dir.js";
import {
  createExistingInstallFixture,
  normalizeComparablePath,
  updateOptions,
} from "./install-package-dir.test-support.js";

describe("installPackageDir held files", () => {
  const fixtures = createSuiteTempRootTracker({ prefix: "openclaw-install-held-file-" });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fixtures.cleanup();
  });
  it.each([false, true])(
    "restores a held install after displacement fails (partial=%s)",
    async (partial) => {
      await fixtures.setup();
      const { sourceDir, targetDir } = await createExistingInstallFixture(
        await fixtures.make("held-displacement"),
      );
      const marker = path.join(targetDir, "marker.txt");
      const config = path.join(targetDir, "openclaw.plugin.json");
      await fs.writeFile(config, "keep config");
      const unlink = fs.unlink.bind(fs);
      let held = false;
      vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
        if (normalizeComparablePath(String(file)) === normalizeComparablePath(marker)) {
          if (partial) {
            await fs.rm(config, { force: true });
          }
          held = true;
          throw Object.assign(new Error("held plugin file"), { code: "EBUSY" });
        }
        return unlink(file);
      });
      const result = await installPackageDir(updateOptions(sourceDir, targetDir));
      expect(held).toBe(true);
      expect(result).toMatchObject({
        ok: false,
        error: expect.stringContaining("stop the Gateway and retry"),
      });
      expect(result).not.toHaveProperty("recoveryIncomplete");
      await expect(fs.readFile(marker, "utf8")).resolves.toBe("old");
      await expect(fs.readFile(config, "utf8")).resolves.toBe("keep config");
      vi.restoreAllMocks();
      expect(await installPackageDir(updateOptions(sourceDir, targetDir))).toEqual({ ok: true });
      await expect(fs.readFile(marker, "utf8")).resolves.toBe("new");
    },
  );
});
