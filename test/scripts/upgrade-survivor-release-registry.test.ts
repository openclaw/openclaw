import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { releaseAiRegistryArgs } from "../../scripts/e2e/lib/upgrade-survivor/registry-tls.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("serves only the candidate AI companion without replacing the synthetic root versions", () => {
  const root = tempDirs.make("survivor-registry-");
  const version = "1.2.3-beta.1";
  const sourceSha = "a".repeat(40);
  const sha256 = createHash("sha256").update("verified").digest("hex");
  writeFileSync(join(root, "ai.tgz"), "verified");
  writeFileSync(
    join(root, "prepublish-plugin-registry.json"),
    JSON.stringify({
      sourceSha,
      packages: [
        { name: "openclaw", version, tarball: "root.tgz" },
        { name: "@openclaw/ai", version, tarball: "ai.tgz", sha256 },
      ],
    }),
  );
  expect(releaseAiRegistryArgs(root, version, sourceSha)).toEqual([
    "@openclaw/ai",
    version,
    join(root, "ai.tgz"),
  ]);
  expect(() => releaseAiRegistryArgs(root, "1.2.4", sourceSha)).toThrow(/version mismatch/);
  expect(() => releaseAiRegistryArgs(root, version, "b".repeat(40))).toThrow(/source mismatch/);
  writeFileSync(join(root, "ai.tgz"), "different");
  expect(() => releaseAiRegistryArgs(root, version, sourceSha)).toThrow(/digest mismatch/);
  expect(releaseAiRegistryArgs(undefined, version, sourceSha)).toEqual([]);
});
