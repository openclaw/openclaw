import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { releaseAiRegistryArgs } from "../../scripts/e2e/lib/upgrade-survivor/registry-tls.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("serves only the candidate AI companion without replacing the synthetic root versions", () => {
  const root = tempDirs.make("survivor-registry-");
  const version = "1.2.3-beta.1";
  writeFileSync(
    join(root, "prepublish-plugin-registry.json"),
    JSON.stringify({
      packages: [
        { name: "openclaw", version, tarball: "root.tgz" },
        { name: "@openclaw/ai", version, tarball: "ai.tgz" },
      ],
    }),
  );
  expect(releaseAiRegistryArgs(root, version)).toEqual([
    "@openclaw/ai",
    version,
    join(root, "ai.tgz"),
  ]);
  expect(() => releaseAiRegistryArgs(root, "1.2.4")).toThrow(/version mismatch/);
  expect(releaseAiRegistryArgs(undefined, version)).toEqual([]);
});
