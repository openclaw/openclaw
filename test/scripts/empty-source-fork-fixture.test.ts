import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { devNull } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const script = path.resolve("scripts/perf/empty-source-fork-fixture.mjs");

it("creates missing fork commits and reuses existing ones without touching their source", () => {
  const root = tempDirs.make("empty-source-fork-");
  const store = path.join(root, "store");
  const nested = path.join(store, "sub");
  mkdirSync(nested, { recursive: true });
  let operand = store;
  if (process.platform !== "win32") {
    const link = path.join(root, "link");
    symlinkSync(nested, link);
    operand = `${link}/..`;
  }
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", input: "" }).trim();
  const generate = (name: string, history: string, dest = `${operand}${path.sep}${name}`) => {
    const result = spawnSync(process.execPath, [script, dest, "--history", history], {
      env,
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    const directory = path.join(store, name);
    const shape = JSON.parse(readFileSync(path.join(directory, "shape.json"), "utf8"));
    expect(JSON.parse(result.stdout)).toEqual(shape);
    expect(shape.historyReused).toBe(realpathSync.native(history));
    return path.join(directory, "origin.git");
  };

  const source = path.join(store, "source.git");
  git(root, "init", "--bare", "--initial-branch=main", source);
  const tree = git(source, "mktree");
  const upstream = git(
    source,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit-tree",
    tree,
    "-m",
    "base",
  );
  git(source, "update-ref", "refs/heads/main", upstream);
  const first = generate(
    "first",
    `${operand}${path.sep}source.git`,
    `${operand}${path.sep}first${path.sep}.`,
  );
  expect(git(first, "rev-parse", "fork^^")).toBe(upstream);
  const looseCommits = ["fork^", "fork"].map((ref) => {
    const id = git(first, "rev-parse", ref);
    return path.join(first, "objects", id.slice(0, 2), id.slice(2));
  });
  const mtimes = () => looseCommits.map((file) => statSync(file, { bigint: true }).mtimeNs);
  const before = mtimes();
  let secondOutput = path.join(store, "second");
  if (process.platform !== "win32") {
    const link = path.join(store, "second-link");
    symlinkSync("second", link);
    secondOutput = link;
  }
  const second = generate("second", first, secondOutput);
  expect(mtimes()).toEqual(before);
  expect(git(second, "rev-parse", "fork")).toBe(git(first, "rev-parse", "fork"));
  const alternates = readFileSync(path.join(second, "objects/info/alternates"), "utf8").trim();
  expect(realpathSync(alternates)).toBe(realpathSync(path.join(first, "objects")));
});

it("shows the supported invocation with a parser error", () => {
  const result = spawnSync(process.execPath, [script, "--histroy"], { encoding: "utf8" });
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("--histroy");
  expect(result.stderr).toContain("Usage: node scripts/perf/empty-source-fork-fixture.mjs");
});
