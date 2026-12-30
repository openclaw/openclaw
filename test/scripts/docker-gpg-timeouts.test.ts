import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const dockerfile = readFileSync("Dockerfile", "utf8");
const connect = "DOCKER_GPG_CONNECT_TIMEOUT_SECONDS";
const download = "DOCKER_GPG_DOWNLOAD_TIMEOUT_SECONDS";

function runDownload(overrides: Record<string, string>) {
  const defaults = Object.fromEntries(
    [...dockerfile.matchAll(/^ARG (DOCKER_GPG_\w+_TIMEOUT_SECONDS)=(\d+)$/gmu)].map(
      ([, name, value]) => [name, value],
    ),
  );
  const recipe = dockerfile
    .split("install -m 0755 -d /etc/apt/keyrings &&")[1]
    ?.split("expected_fingerprint=")[0];
  if (!recipe) {
    throw new Error("Docker signing-key download missing");
  }
  const command = [
    'curl() { printf "%s\\n" "$@"; }',
    recipe.replaceAll(/\\\n/gu, "").replace(/&&\s*$/u, ""),
  ].join("\n");
  return spawnSync("/bin/sh", ["-c", command], {
    encoding: "utf8",
    env: { PATH: "", ...defaults, ...overrides },
  });
}

it.each(
  [connect, download].flatMap((name) =>
    ["", "0", "1.5", "2147001", "99999999999999999999"].map((value) => ({ name, value })),
  ),
)("names invalid $name=$value and its supported range before curl", ({ name, value }) => {
  const result = runDownload({ [name]: value });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(name);
  expect(result.stderr).toContain("1 to 2147000");
});

it.each([
  [{}, "10", "120"],
  [{ [connect]: "1", [download]: "2147000" }, "1", "2147000"],
  [{ [connect]: "2147000", [download]: "1" }, "2147000", "1"],
] as const)("passes %j to a single signing-key download", (overrides, connectSec, downloadSec) => {
  const result = runDownload(overrides);
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout.trim().split("\n")).toEqual([
    "-fsSL",
    "--connect-timeout",
    connectSec,
    "--max-time",
    downloadSec,
    "https://download.docker.com/linux/debian/gpg",
    "-o",
    "/tmp/docker.gpg.asc",
  ]);
});
