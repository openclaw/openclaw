#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { prepareUiBundleReader } from "./export-ui-bundle.mts";
import { assertPodmanProofStorage } from "./telegram-proof-storage.mts";

const [candidate, outputArg, image = "localhost/mantis-request-proof"] = process.argv.slice(2);
if (
  !candidate ||
  !/^[a-f0-9]{40}$/.test(candidate) ||
  !outputArg ||
  process.argv.length > 5 ||
  !/^[a-z0-9][a-z0-9/.:@-]*$/.test(image)
) {
  throw new Error(
    "Usage: run-request-web-ui.mts <candidate-sha> <fresh-output> [trusted-podman-image]",
  );
}
try {
  execFileSync(
    "git",
    [
      "diff",
      "--quiet",
      "HEAD",
      candidate,
      "--",
      "package.json",
      ":(glob)**/package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      ".npmrc",
      ".pnpmfile.cjs",
      "patches",
    ],
    { stdio: "pipe" },
  );
} catch {
  throw new Error(
    "Cannot verify matching candidate/harness dependency inputs. This scenario requires unchanged manifests, lockfile, workspace configuration, and patches; no candidate code was executed.",
  );
}
assertPodmanProofStorage();
const output = path.resolve(outputArg);
mkdirSync(path.dirname(output), { recursive: true });
const name = `mantis-candidate-${randomUUID()}`;
const observer = `mantis-observer-${randomUUID()}`;
const restrictions = [
  "--network",
  "none",
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges",
  "--pids-limit",
  "512",
  "--memory",
  "8g",
];
function container(args: string[], options: { input?: Buffer; timeout?: number } = {}) {
  return execFileSync("podman", args, {
    maxBuffer: 300 * 1024 * 1024,
    timeout: options.timeout ?? 120_000,
    ...options,
  });
}
const ownedContainers: string[] = [];
// Evidence can be mounted noexec. The verified proof volume hosts runnable
// code and its storage teardown also covers interrupted invocations.
const readerScratch = mkdtempSync(
  path.join(process.env.MANTIS_PODMAN_ROOT!, "volume", "ui-reader-"),
);
let scratch: string | undefined;
try {
  const exportUiBundle = prepareUiBundleReader(readerScratch);
  scratch = mkdtempSync(path.join(path.dirname(output), "request-build-"));
  mkdirSync(output);
  chmodSync(output, 0o777);
  ownedContainers.push(observer, name);
  container([
    "create",
    "--name",
    name,
    ...restrictions,
    "--env",
    "OPENCLAW_CONTROL_UI_BUILD_ID=e2e",
    "--env",
    `GITHUB_SHA=${candidate}`,
    "--workdir",
    "/candidate",
    image,
    "sh",
    "-c",
    "corepack pnpm install --offline --frozen-lockfile && cd ui && node ../scripts/run-node-package-bin.mts vite build",
  ]);
  const source = execFileSync("git", ["archive", "--format=tar", candidate], {
    maxBuffer: 1024 * 1024 * 1024,
  });
  container(["cp", "-", `${name}:/candidate`], { input: source });
  container(["start", "--attach", name], { timeout: 20 * 60_000 });
  const state = JSON.parse(container(["inspect", "--format", "{{json .State}}", name]).toString());
  if (state.Running || state.ExitCode !== 0) {
    throw new Error("Candidate build did not complete successfully");
  }
  const archive = path.join(scratch, "bundle.tar");
  writeFileSync(archive, container(["cp", `${name}:/candidate/dist/control-ui/.`, "-"]));
  const bundle = path.join(scratch, "bundle");
  exportUiBundle(archive, bundle);
  chmodSync(scratch, 0o755);
  chmodSync(bundle, 0o755);
  container(
    [
      "run",
      "--name",
      observer,
      ...restrictions,
      "--cap-add",
      "SYS_CHROOT",
      "--read-only",
      "--user",
      "pwuser",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=1g",
      "--shm-size",
      "1g",
      "--mount",
      `type=bind,source=${bundle},target=/bundle,readonly`,
      "--mount",
      `type=bind,source=${output},target=/out`,
      image,
      "node",
      "--import",
      "tsx",
      "scripts/mantis/observe-request-web-ui.mts",
      "/bundle",
      "/out",
    ],
    { timeout: 120_000 },
  );
  JSON.parse(readFileSync(path.join(output, "observer.json"), "utf8"));
} finally {
  for (const owned of ownedContainers) {
    try {
      container(["rm", "--force", owned]);
    } catch {
      console.error(`Cleanup requires checking owned container ${owned}`);
    }
  }
  try {
    if (scratch) {
      rmSync(scratch, { recursive: true, force: true });
    }
  } finally {
    rmSync(readerScratch, { recursive: true, force: true });
  }
}
