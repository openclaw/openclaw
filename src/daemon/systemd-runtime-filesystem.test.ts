import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  assertSystemdReloadedLauncher,
  matchesSystemdRuntimeImage,
} from "./systemd-runtime-filesystem.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.skipIf(process.platform !== "linux")(
  "recognizes an unlinked image only at the recorded replaceable path",
  async () => {
    const dir = tempDirs.make("service-live-image-");
    const node = path.join(dir, "node");
    const other = path.join(dir, "other");
    await fs.writeFile(node, "old");
    await fs.writeFile(other, "unrelated");
    await using open = await fs.open(node, "r");
    const live = `/proc/self/fd/${open.fd}`;
    await fs.writeFile(node + ".next", "new");
    await fs.rename(node + ".next", node);
    await expect(matchesSystemdRuntimeImage(live, node, node)).resolves.toBe(true);
    await expect(matchesSystemdRuntimeImage(live, other, other)).resolves.toBe(false);
    await expect(matchesSystemdRuntimeImage(live, node)).resolves.toBe(false);
  },
);

it("accepts a pre-activation legacy PID assignment, not an equal or later replacement or missing modern handoff", async () => {
  const unit = "/org/freedesktop/systemd1/unit/fixture";
  const inspect = (legacy: boolean, assigned: number) =>
    assertSystemdReloadedLauncher(
      async (_path, _iface, properties) => {
        if ("InactiveExitTimestampMonotonic" in properties) {
          return [100];
        }
        if ("ExecMainStartTimestampMonotonic" in properties) {
          return [42, assigned];
        }
        return [42, 0];
      },
      unit,
      42,
      legacy,
    );
  await expect(inspect(true, 99)).resolves.toBeUndefined();
  for (const timestamp of [100, 101]) {
    await expect(inspect(true, timestamp)).rejects.toThrow("filesystem view");
  }
  await expect(inspect(false, 99)).rejects.toThrow("filesystem view");
});
