import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { API } from "typescript/sync";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  countTestTimeoutRaceReferences,
  main,
} from "../../scripts/check-test-timeout-race-ratchet.mts";
import { createNativeTypeScriptParser } from "../../scripts/lib/native-typescript.mts";
import { parseRatchetCounts } from "../../scripts/lib/shrink-ratchet.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: vi.fn(actual.execFileSync),
    spawnSync: vi.fn(actual.spawnSync),
  };
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
beforeEach(() => {
  vi.stubEnv("LC_ALL", "C");
  const env = createNestedGitEnv();
  delete env.GIT_CONFIG;
  delete env.GIT_CONFIG_PARAMETERS;
  for (const name of new Set([...Object.keys(process.env), ...Object.keys(env)])) {
    const key = name.toUpperCase();
    if (key.startsWith("GIT_")) {
      vi.stubEnv(
        name,
        key === "GIT_CONFIG" || key === "GIT_CONFIG_PARAMETERS" ? undefined : env[key],
      );
    }
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

function git(cwd: string, args: string[]) {
  const gitArgs = ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args];
  execFileSync("git", gitArgs, { cwd, env: createNestedGitEnv(), stdio: "ignore" });
}

it("counts references and imported aliases without counting import specifiers or text", () => {
  using parser = createNativeTypeScriptParser();
  const count = (source: string, file = "fixture.ts") =>
    countTestTimeoutRaceReferences(file, parser.parseSourceFile(file, source), parser);
  const cases: [string, number][] = [
    ["withTestTimeout(work, 100); raceWithTimeoutResult(work, 100, null);", 2],
    ["withTestTimeout<string>(work, 100);", 1],
    ['import { withTestTimeout as race } from "./promise.js"; race(work, 100);', 1],
    ["function raceWithTimeoutResult() {} raceWithTimeoutResult();", 2],
    ['export { withTestTimeout, raceWithTimeoutResult as race } from "./promise.js";', 2],
    ["const withTestTimeout = testPromises.withTestTimeout; const race = withTestTimeout;", 3],
    ['// withTestTimeout(work)\nconst text = "raceWithTimeoutResult(work)";', 0],
    ['import { withTestTimeout, raceWithTimeoutResult as race } from "./promise.js";', 0],
  ];
  for (const [source, expected] of cases) {
    expect(count(source), source).toBe(expected);
  }
  expect(() => count("withTestTimeout(", "broken.ts")).toThrow(/^broken.ts:1: /u);
});

it("bounds native snapshot preparation across a full batch and overflow", () => {
  const size = 33;
  const root = tempDirs.make("openclaw-timeout-batch-");
  const { write } = fixtureFiles(root);
  const entries = Array.from(
    { length: size },
    (_, index) => `test/${String(index).padStart(2, "0")}.ts`,
  );
  for (const [index, file] of entries.entries()) {
    write(
      file,
      index === 0
        ? "// withTestTimeout(work)\n"
        : 'import { withTestTimeout as race } from "./promise.js"; race(work);\n',
    );
  }
  write(
    "config/test-timeout-race-baseline.txt",
    entries
      .slice(1)
      .map((file) => `${file}\t1\n`)
      .join(""),
  );
  for (const args of [["init"], ["add", "."], ["commit", "-m", "base"]]) {
    git(root, args);
  }
  const calls = { createSnapshot: 0, updateSnapshot: 0 };
  const descriptors = (["createSnapshot", "updateSnapshot"] as const).map((name) => ({
    name,
    descriptor: Object.getOwnPropertyDescriptor(API.prototype, name)!,
  }));
  try {
    for (const { name, descriptor } of descriptors) {
      Object.defineProperty(API.prototype, name, {
        ...descriptor,
        get(this: API) {
          const invoke: API[typeof name] = descriptor.get!.call(this);
          const counted = new Proxy(invoke, {
            apply(target, receiver, args) {
              calls[name] += 1;
              return Reflect.apply(target, receiver, args);
            },
          });
          Object.defineProperty(this, name, { configurable: true, value: counted });
          return counted;
        },
      });
    }
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(main(root, ["--base", "HEAD"])).toBe(0);
    expect(vi.mocked(spawnSync).mock.calls[0]?.[1]).toContain("--threads=2");
    const positive = Math.max(0, size - 1);
    expect(output.mock.calls).toEqual([
      [`test timeout race ratchet OK: ${positive} files, ${positive} grandfathered sites.`],
    ]);
    expect(errors).not.toHaveBeenCalled();
    expect(calls).toEqual({
      createSnapshot: Number(size > 0),
      updateSnapshot: Math.max(0, Math.ceil(size / 32) - 1),
    });
    const file = entries[1]!;
    const original = fs.readFileSync(path.join(root, file), "utf8");
    write(file, original + "race(work);\n");
    calls.createSnapshot = calls.updateSnapshot = 0;
    expect(main(root, ["--base", "HEAD"])).toBe(1);
    expect(errors).toHaveBeenNthCalledWith(
      1,
      `Wall-clock test timeout races exceed the grandfathered per-file baseline:\n  ${file}: 2 > 1`,
    );
    expect(errors).toHaveBeenCalledTimes(2);
    expect(calls).toEqual({ createSnapshot: 1, updateSnapshot: Math.ceil(size / 32) });
    write(file, original);
    errors.mockClear();
    write(entries[0]!, "withTestTimeout(\n");
    write(entries[32]!, "raceWithTimeoutResult(\n");
    calls.createSnapshot = calls.updateSnapshot = 0;
    expect(main(root, ["--base", "HEAD"])).toBe(1);
    expect(errors.mock.calls).toEqual([[expect.stringMatching(/^test\/00.ts:2: /u)]]);
    expect(calls).toEqual({ createSnapshot: 1, updateSnapshot: 0 });
  } finally {
    for (const { name, descriptor } of descriptors) {
      Object.defineProperty(API.prototype, name, descriptor);
    }
  }
});

it("caps Git workers while preserving an explicit single-worker setting", () => {
  const root = tempDirs.make("openclaw-timeout-workers-");
  const { write } = fixtureFiles(root);
  write("test/example.ts", "withTestTimeout(work);\n");
  write("config/test-timeout-race-baseline.txt", "test/example.ts\t1\n");
  for (const args of [["init"], ["add", "."], ["commit", "-m", "base"]]) {
    git(root, args);
  }
  vi.spyOn(console, "log").mockImplementation(() => {});
  for (const [configured, expected] of [
    [0, 2],
    [1, 1],
    [8, 2],
  ]) {
    git(root, ["config", "grep.threads", String(configured)]);
    vi.mocked(spawnSync).mockClear();
    expect(main(root, ["--staged"])).toBe(0);
    expect(vi.mocked(spawnSync).mock.calls[0]?.[1]).toContain(`--threads=${expected}`);
  }
  git(root, ["config", "grep.threads", "1"]);
  write("alternate-config", "[grep]\nthreads = 8\n");
  write("invalid-config", "not a Git configuration\n");
  for (const name of ["GIT_CONFIG", "Git_Config"]) {
    for (const file of ["alternate-config", "invalid-config"]) {
      vi.stubEnv("GIT_CONFIG", undefined);
      vi.stubEnv("Git_Config", undefined);
      vi.stubEnv(name, path.join(root, file));
      vi.mocked(execFileSync).mockClear();
      vi.mocked(spawnSync).mockClear();
      expect(main(root, ["--staged"])).toBe(0);
      expect(vi.mocked(spawnSync).mock.calls[0]?.[1]).toContain("--threads=1");
      const lookup = vi
        .mocked(execFileSync)
        .mock.calls.find(([, args]) => Array.isArray(args) && args[0] === "config");
      expect(lookup !== undefined).toBe(true);
      expect(
        Object.keys(lookup?.[2]?.env ?? {}).filter((key) => key.toUpperCase() === "GIT_CONFIG"),
      ).toEqual([]);
    }
  }
  vi.stubEnv("GIT_CONFIG", undefined);
  vi.stubEnv("Git_Config", undefined);
  git(root, ["config", "grep.threads", "bad"]);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(main(root, ["--staged"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining("bad numeric config value"));
});

it("blocks added sites, reads the index, ignores the owner, and demands shrinking removed sites", () => {
  const root = tempDirs.make("openclaw-test-timeout-race-");
  const { write } = fixtureFiles(root);
  const baselinePath = path.join(root, "config/test-timeout-race-baseline.txt");
  const sourcePath = path.join(root, "test/example.test.ts");
  const original = "withTestTimeout(work, 100);\n";
  write("config/test-timeout-race-baseline.txt", "test/example.test.ts\t1\n");
  write("test/example.test.ts", original);
  write("test/helpers/promise.ts", "export function withTestTimeout() {}\n");
  write("test/example.d.ts", "declare function withTestTimeout(): void;\n");
  for (const args of [["init"], ["add", "."], ["commit", "-m", "base"]]) {
    git(root, args);
  }
  const errors: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...args) => errors.push(args.join(" ")));
  vi.spyOn(console, "log").mockImplementation(() => {});
  expect(main(root, ["--base", "HEAD"])).toBe(0);

  fs.appendFileSync(sourcePath, "raceWithTimeoutResult(work, 100, null);\n");
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors.join("\n")).toContain("test/example.test.ts: 2 > 1");
  expect(errors.join("\n")).toContain("awaitGateBeforeSettlement");
  expect(errors.join("\n")).toContain("withinTest");
  expect(main(root, ["--staged"])).toBe(0);
  git(root, ["add", "test/example.test.ts"]);
  fs.writeFileSync(sourcePath, original);
  expect(main(root, ["--staged"])).toBe(1);
  git(root, ["add", "test/example.test.ts"]);

  const addedPath = path.join(root, "test/new.test.js");
  fs.writeFileSync(addedPath, "withTestTimeout(work, 100);\n");
  errors.length = 0;
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors.join("\n")).toContain("test/new.test.js: 1 > 0");
  fs.unlinkSync(addedPath);

  fs.writeFileSync(sourcePath, "export {};\n");
  errors.length = 0;
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors.join("\n")).toContain(
    "Shrink config/test-timeout-race-baseline.txt entries (or run with --prune):",
  );
  expect(main(root, ["--base", "HEAD", "--prune"])).toBe(0);
  expect(parseRatchetCounts(fs.readFileSync(baselinePath, "utf8"), baselinePath)).toEqual(
    new Map(),
  );
  expect(main(root, ["--base", "HEAD"])).toBe(0);
});
