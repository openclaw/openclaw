import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  createSystemPackageOwnershipInspection,
  withSystemPackageOwnershipRun,
} from "./update-system-package-ownership.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.unstubAllEnvs());

it.skipIf(process.platform !== "linux")(
  "checks late registered entries in large pacman listings without trusting a partial match",
  async () => {
    const base = dirs.make("pacman-inventory-");
    const command = path.join(base, "pacman");
    await fs.writeFile(
      command,
      "#!" +
        process.execPath +
        '\nrequire("node:fs").createReadStream(__filename + ".files").pipe(process.stdout);\n',
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", base + path.delimiter + process.env.PATH);
    const target = path.join(base, "package");
    const alias = path.join(base, "alias");
    await fs.mkdir(target);
    await fs.symlink(target, alias);
    const onWarning = vi.fn();
    const inspect = () => createSystemPackageOwnershipInspection(30_000, { onWarning });
    const inventory = command + ".files";
    const marker = path.join(alias, "missing-owned-entry");
    const bytes = ("/other/" + "x".repeat(235) + "\n").repeat(70_000);
    for (const filler of ["/other/file\n".repeat(250_000), bytes]) {
      await fs.writeFile(inventory, filler + marker + "\n");
      const plan = inspect();
      await expect(plan.assertUnowned(target)).rejects.toMatchObject({
        reason: "pacman-owned-install",
      });
      await expect(plan.assertEntryUnowned(target)).resolves.toBeUndefined();
    }
    expect(onWarning).not.toHaveBeenCalled();
    // Even a lexical match before the capture limit is not authoritative on truncated UTF-8 output.
    await fs.writeFile(inventory, target + "\n" + bytes);
    await fs.appendFile(inventory, Buffer.from([0xc3]));
    await withSystemPackageOwnershipRun(async () => {
      await expect(inspect().assertUnowned(target)).resolves.toBeUndefined();
      await fs.writeFile(inventory, target + "\n");
      await expect(inspect().assertUnowned(target)).resolves.toBeUndefined();
    });
    await expect(inspect().assertUnowned(target)).rejects.toMatchObject({
      reason: "pacman-owned-install",
    });
    expect(onWarning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("pacman query"));
  },
  30_000,
);
