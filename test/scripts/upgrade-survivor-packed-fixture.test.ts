import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { packFixture } from "../../scripts/e2e/lib/upgrade-survivor/schema-downgrade-source.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("selects the pinned reader only for schema changes even across a wide diff", () => {
  const repo = tempDirs.make("survivor-selector-");
  const git = (args: string[], input?: string) =>
    execFileSync("git", args, { cwd: repo, input, encoding: "utf8" }).trim();
  const commit = (message: string) =>
    git([
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--no-gpg-sign",
      "-qm",
      message,
    ]);
  git(["init", "-q"]);
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify({ openclaw: { schemaVersions: { state: 41, agent: 15 } } }),
  );
  git(["add", "package.json"]);
  commit("baseline");
  const base = git(["rev-parse", "HEAD"]);
  const blob = git(["hash-object", "-w", "--stdin"], "fixture\n");
  const unrelatedPaths = Array.from(
    { length: 5_000 },
    (_, index) => `docs/${"a".repeat(220)}-${index}.md`,
  );
  expect(unrelatedPaths.join("\n").length).toBeGreaterThan(1024 * 1024);
  git(
    ["update-index", "--index-info"],
    unrelatedPaths.map((file) => `100644 ${blob}\t${file}\n`).join(""),
  );
  commit("unrelated changes");
  const select = (sha: string) =>
    spawnSync(
      process.execPath,
      [
        resolve("scripts/e2e/lib/upgrade-survivor/schema-downgrade-source.mjs"),
        "--select",
        repo,
        sha,
      ],
      { encoding: "utf8" },
    );
  const unrelated = select(base);
  expect(unrelated.status, unrelated.stderr.slice(0, 400)).toBe(0);
  expect(unrelated.stdout.trim()).toBe("false");
  git(["update-index", "--index-info"], `100644 ${blob}\tsrc/state/agent-schema.sql\n`);
  commit("schema change");
  const changed = select(base);
  expect(changed.status, changed.stderr).toBe(0);
  expect(changed.stdout.trim()).toBe("true");
  const missing = select("0".repeat(40));
  expect(missing.status).not.toBe(0);
  expect(missing.stdout).toBe("");
});

it("fails rather than rebuilding when a supplied successor is missing or mismatched", () => {
  const dir = tempDirs.make("survivor-fixture-");
  const prebuilt = join(dir, "prebuilt");
  const stage = join(dir, "stage");
  const current = join(dir, "current.tgz");
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  mkdirSync(prebuilt);
  mkdirSync(stage);
  mkdirSync(join(dir, "package/dist"), { recursive: true });
  function pack(file: string, source: string, schema: number, agentSchema: number) {
    writeFileSync(
      join(dir, "package/package.json"),
      JSON.stringify({
        version: "2026.11.1",
        openclaw: { schemaVersions: { state: schema, agent: agentSchema } },
      }),
    );
    writeFileSync(
      join(dir, "package/dist/build-info.json"),
      JSON.stringify({ commit: source, buildId: `schema-${schema}` }),
    );
    execFileSync("tar", ["-czf", file, "-C", dir, "package"]);
  }
  pack(current, commit, 41, 15);
  const run = () =>
    spawnSync(
      process.execPath,
      [
        resolve("scripts/e2e/lib/upgrade-survivor/release-fixture.mjs"),
        process.cwd(),
        current,
        stage,
        prebuilt,
      ],
      { encoding: "utf8" },
    );
  expect(run().stderr).toMatch(/ENOENT.*next\.tgz/u);
  pack(join(prebuilt, "next.tgz"), "0".repeat(40), 42, 16);
  expect(run().stderr).toContain("T+1 must be built from the selected source");
  pack(join(prebuilt, "next.tgz"), commit, 42, 15);
  expect(run().stderr).toContain("T+1 must advance the agent schema by one");
  pack(join(prebuilt, "next.tgz"), commit, 42, 16);
  const accepted = run();
  expect(accepted.status, accepted.stderr).toBe(0);
  expect(JSON.parse(readFileSync(join(stage, "fixture.json"), "utf8")).next).toMatchObject({
    buildId: "schema-42",
    schema: 42,
    agentSchema: 16,
  });
});

it("packs after a single full build", () => {
  const calls: [string, string[]][] = [];
  packFixture(
    (program: string, args: string[]) => calls.push([program, args]),
    "output",
    "next.tgz",
  );
  expect(calls).toHaveLength(2);
  expect(calls[0]).toEqual(["pnpm", ["build"]]);
  expect(calls[1]).toMatchObject([
    "node",
    [
      "scripts/package-openclaw-for-docker.mjs",
      "--skip-build",
      "--allow-unreleased-changelog",
      "--output-dir",
      "output",
      "--output-name",
      "next.tgz",
    ],
  ]);
});
