import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { acquireManagedNodeRuntimeLease } from "./node-runtime-lease.js";

const temporary = useAutoCleanupTempDirTracker(afterEach);

async function generation(root: string, id: string) {
  const releases = path.join(root, "node-runtime", "releases");
  const packageRoot = path.join(releases, id, "lib", "node_modules", "openclaw");
  await fs.mkdir(packageRoot, { recursive: true });
  return { releases, packageRoot };
}

describe("managed node runtime lease", () => {
  it("leases the generation the child serves until it releases it", async () => {
    const root = temporary.make("node-lease-");
    const { releases, packageRoot } = await generation(root, "2026.9.2-abc123");
    const databasePath = path.join(root, "state", "openclaw.sqlite");

    const release = acquireManagedNodeRuntimeLease({ databasePath, packageRoot });
    const [lease] = await fs.readdir(path.join(releases, ".leases", "2026.9.2-abc123"));
    expect(lease).toMatch(/^\d+-(?:\d+|unknown)-[0-9a-f]+$/u);
    await expect(
      fs.access(path.join(releases, ".leases", "2026.9.2-abc123", lease ?? "")),
    ).resolves.toBeUndefined();

    release();
    await expect(fs.readdir(path.join(releases, ".leases", "2026.9.2-abc123"))).resolves.toEqual(
      [],
    );
  });

  it("keeps a package outside the managed releases unleased", async () => {
    const root = temporary.make("node-lease-");
    await generation(root, "2026.9.2-abc123");
    const globalPackage = path.join(root, "global", "lib", "node_modules", "openclaw");
    await fs.mkdir(globalPackage, { recursive: true });

    const release = acquireManagedNodeRuntimeLease({
      databasePath: path.join(root, "state", "openclaw.sqlite"),
      packageRoot: globalPackage,
    });
    release();

    await expect(fs.access(path.join(root, "node-runtime", "releases", ".leases"))).rejects.toThrow(
      /ENOENT/u,
    );
  });

  it("ignores a package that is not a generation package", async () => {
    const root = temporary.make("node-lease-");
    const { releases } = await generation(root, "2026.9.2-abc123");
    const stray = path.join(releases, "2026.9.2-abc123", "openclaw");
    await fs.mkdir(stray, { recursive: true });

    acquireManagedNodeRuntimeLease({
      databasePath: path.join(root, "state", "openclaw.sqlite"),
      packageRoot: stray,
    });

    await expect(fs.access(path.join(releases, ".leases"))).rejects.toThrow(/ENOENT/u);
  });
});
