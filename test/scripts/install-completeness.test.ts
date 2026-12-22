import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatIncompleteInstallRepair,
  formatMissingNativeHelpersWarning,
  missingNativeHelpers,
  platformHelperPackageName,
  resolveNpxCacheDirectory,
} from "../../install-completeness.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function installRootWithHelper(options: {
  platform: string;
  arch: string;
  libc?: string;
  helperInstalled: boolean;
}): { packageRoot: string; helperName: string } {
  const packageRoot = tempDirs.make("openclaw-install-completeness-");
  const helperName = platformHelperPackageName("@openclaw/fs-safe", {
    platform: options.platform,
    arch: options.arch,
    libc: options.libc,
  })!;
  writeJson(path.join(packageRoot, "node_modules/@openclaw/fs-safe/package.json"), {
    name: "@openclaw/fs-safe",
    version: "0.28.2",
    optionalDependencies: Object.fromEntries(
      ["darwin-arm64", "darwin-x64", "linux-x64-gnu", "linux-arm64-musl", "win32-x64-msvc"].map(
        (suffix) => [`@openclaw/fs-safe-${suffix}`, "0.28.2"],
      ),
    ),
  });
  if (options.helperInstalled) {
    writeJson(path.join(packageRoot, "node_modules", helperName, "package.json"), {
      name: helperName,
      version: "0.28.2",
    });
  }
  return { packageRoot, helperName };
}

describe("install completeness", () => {
  it.each([
    { platform: "darwin", arch: "arm64", expected: "@openclaw/fs-safe-darwin-arm64" },
    { platform: "linux", arch: "x64", libc: "gnu", expected: "@openclaw/fs-safe-linux-x64-gnu" },
    {
      platform: "linux",
      arch: "arm64",
      libc: "musl",
      expected: "@openclaw/fs-safe-linux-arm64-musl",
    },
    { platform: "win32", arch: "x64", expected: "@openclaw/fs-safe-win32-x64-msvc" },
  ])("names the platform helper for $platform-$arch", ({ expected, ...target }) => {
    expect(platformHelperPackageName("@openclaw/fs-safe", target)).toBe(expected);
  });

  it("reports the helper an install is missing for the current platform", () => {
    const { packageRoot, helperName } = installRootWithHelper({
      platform: "linux",
      arch: "x64",
      libc: "gnu",
      helperInstalled: false,
    });

    expect(
      missingNativeHelpers(packageRoot, { platform: "linux", arch: "x64", libc: "gnu" }),
    ).toEqual([helperName]);
  });

  it("stays quiet once the helper is installed", () => {
    const { packageRoot } = installRootWithHelper({
      platform: "darwin",
      arch: "arm64",
      helperInstalled: true,
    });

    expect(missingNativeHelpers(packageRoot, { platform: "darwin", arch: "arm64" })).toEqual([]);
  });

  it("skips platforms the package has no helper for and installs without the package at all", () => {
    const { packageRoot } = installRootWithHelper({
      platform: "darwin",
      arch: "arm64",
      helperInstalled: false,
    });

    expect(missingNativeHelpers(packageRoot, { platform: "aix", arch: "ppc64" })).toEqual([]);
    expect(missingNativeHelpers(tempDirs.make("openclaw-source-checkout-"))).toEqual([]);
  });

  it("names the npx cache folder that holds the install and the commands that drop it", () => {
    const npxRoot = path.join(tempDirs.make("install-completeness-npx-"), "_npx", "abc123");
    const packageRoot = path.join(npxRoot, "node_modules", "openclaw");

    expect(resolveNpxCacheDirectory(packageRoot)).toBe(npxRoot);
    expect(formatIncompleteInstallRepair(packageRoot)).toBe(
      [`  rm -rf "${npxRoot}"`, "  npx --yes openclaw@latest"].join("\n"),
    );
    expect(formatIncompleteInstallRepair("/opt/homebrew/lib/node_modules/openclaw")).toBe(
      "  npm install -g openclaw@latest",
    );
  });

  it("explains the incomplete copy, the platform and the repair", () => {
    const warning = formatMissingNativeHelpersWarning("/opt/homebrew/lib/node_modules/openclaw", [
      "@openclaw/fs-safe-darwin-arm64",
    ]);

    expect(warning).toContain("this copy is incomplete");
    expect(warning).toContain(`@openclaw/fs-safe-darwin-arm64`);
    expect(warning).toContain(`${process.platform}-${process.arch}`);
    expect(warning).toContain("npm install -g openclaw@latest");
  });
});
