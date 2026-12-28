import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const sandboxPackageFiles = [
  "extensions/codex/guest-http/LICENSE.cpython",
  "extensions/codex/guest-http/address-policy.json",
  "extensions/codex/guest-http/destination.mjs",
  "extensions/codex/guest-http/http.mjs",
  "extensions/codex/guest-http/response.mjs",
  "scripts/docker/sandbox/Dockerfile",
  "scripts/docker/sandbox/Dockerfile.dockerignore",
  "scripts/sandbox-image-build.sh",
];

it("uses the runtime image's pinned Node release for the standalone sandbox", () => {
  const runtime = readFileSync("Dockerfile", "utf8");
  const pinnedNode =
    /^ARG OPENCLAW_NODE_TRIXIE_SLIM_IMAGE="docker\.io\/library\/(node:[^"]+)"$/m.exec(runtime);
  expect(pinnedNode?.[1]).toMatch(/-trixie-slim@sha256:[a-f0-9]{64}$/);
  const sandbox = readFileSync("scripts/docker/sandbox/Dockerfile", "utf8");
  expect(sandbox).toContain(`FROM ${pinnedNode?.[1]} AS node-runtime`);
});

it("ships the standalone builder and its guest inputs without test infrastructure", () => {
  const { files } = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  ) as { files: string[] };
  expect(
    files
      .filter(
        (file) =>
          file.startsWith("scripts/sandbox-") ||
          file.startsWith("scripts/docker/sandbox/") ||
          file.startsWith("extensions/codex/guest-http/"),
      )
      .toSorted(),
  ).toEqual(sandboxPackageFiles);
  for (const file of [
    "scripts/sandbox-setup.sh",
    "scripts/lib/docker-build.sh",
    "scripts/lib/docker-e2e-logs.sh",
    "scripts/lib/docker-e2e-container.sh",
    "scripts/lib/docker-e2e-resource-diagnostics.sh",
    "scripts/lib/docker-e2e-watchdog.mjs",
    "scripts/relay-build-limit-warnings.mts",
    "scripts/lib/check-limits.mts",
    "scripts/lib/release-context.mjs",
    "scripts/lib/release-version.mjs",
  ]) {
    expect(files, `npm package must not include ${file}`).not.toContain(file);
  }
});

it.skipIf(process.platform === "win32")(
  "builds from only the installed sandbox files with an unrelated working directory",
  () => {
    const root = tempDirs.make("sandbox-package-");
    const installed = path.join(root, "installed package");
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    for (const file of sandboxPackageFiles) {
      const target = path.join(installed, file);
      mkdirSync(path.dirname(target), { recursive: true });
      copyFileSync(new URL(`../../${file}`, import.meta.url), target);
    }
    writeFileSync(path.join(bin, "docker"), '#!/bin/sh\nprintf "%s\\n" "$DOCKER_BUILDKIT" "$@"\n', {
      mode: 0o755,
    });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    };
    delete env.OPENCLAW_SANDBOX_IMAGE;
    const result = spawnSync("bash", [path.join(installed, "scripts/sandbox-image-build.sh")], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 5_000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "1",
      "build",
      "--progress=plain",
      "-t",
      "openclaw-sandbox:trixie-slim",
      "-f",
      path.join(installed, "scripts/docker/sandbox/Dockerfile"),
      installed,
    ]);
  },
);
