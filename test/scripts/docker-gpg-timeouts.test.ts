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
    'curl() { echo "$@"; }',
    recipe.replaceAll(/\\\n/gu, "").replace(/&&\s*$/u, ""),
  ].join("\n");
  return spawnSync("/bin/sh", ["-c", command], {
    encoding: "utf8",
    env: { PATH: "", ...defaults, ...overrides },
  });
}

it.each([
  [connect, ""],
  [connect, "2147001"],
  [download, "0"],
  [download, "1.5"],
])("names invalid %s=%s and its supported range before curl", (name, value) => {
  const result = runDownload({ [name]: value });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(name);
  expect(result.stderr).toContain("1 to 2147000");
});

it("passes both default and overridden timeouts to a single signing-key download", () => {
  for (const [overrides, expected] of [
    [{}, "--connect-timeout 10 --max-time 120"],
    [{ [connect]: "1", [download]: "2147000" }, "--connect-timeout 1 --max-time 2147000"],
  ] as const) {
    const result = runDownload(overrides);
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([expect.stringContaining(expected)]);
  }
});
