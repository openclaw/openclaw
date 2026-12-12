import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createPackageReleasePrefixFixture } from "../infra/package-release-slot.test-support.js";
import { checkUpdateStatus, resolveUpdateInstallKind } from "../infra/update-check.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { withEnvAsync } from "../test-utils/env.js";
import { detectUpdateInstall } from "./installation-identity.js";
import { resolveTargetKind } from "./target.js";

const directories = useAutoCleanupTempDirTracker(afterEach);

async function git(...args: string[]) {
  const result = await runCommandWithTimeout(["git", ...args], { timeoutMs: 5000 });
  expect(result.code, result.stderr).toBe(0);
  return result;
}

// #217468: a sealed npm release nested in a Git-managed state directory must stay
// on the package update path even when GIT_DIR is exported. This locks the
// production selection path (`update.run`): detect -> target kind -> status.
it("keeps hybrid sealed releases on the package update path with GIT_DIR exported", async () => {
  const base = directories.make("openclaw-hybrid-update-");
  const state = path.join(base, "state");
  await fs.mkdir(state, { recursive: true });
  await git("init", state);
  const fixture = createPackageReleasePrefixFixture(path.join(state, "git-install"));
  const release = fixture.addRelease("r1", "2026.12.2");
  fixture.linkTo("r1");

  await withEnvAsync({ GIT_DIR: path.join(state, ".git") }, async () => {
    await expect(resolveUpdateInstallKind(release)).resolves.toBe("package");
    await expect(resolveUpdateInstallKind(fixture.slot)).resolves.toBe("package");
    await expect(detectUpdateInstall(release)).resolves.toEqual({ kind: "package" });
    expect(resolveTargetKind("package", undefined)).toBe("package");
    await expect(
      checkUpdateStatus({ root: release, timeoutMs: 30_000, includeRegistry: false }).then(
        (status) => status.installKind,
      ),
    ).resolves.toBe("package");
  });

  // Genuine checkouts are unaffected.
  await expect(resolveUpdateInstallKind(state)).resolves.toBe("git");
});
