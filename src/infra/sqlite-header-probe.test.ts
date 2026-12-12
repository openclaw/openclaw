import childProcess from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { shortenHomePath } from "../utils.js";
import {
  probeSqliteDatabaseHeaders,
  runWithLeaseBoundSqliteHeaderProbe,
} from "./sqlite-header-probe.js";
import { injectHeaderReadFailure } from "./sqlite-header-probe.test-support.js";
import { createUpdateErrorFact } from "./update-failure-facts.js";
import { preparePublicUpdateFailureIdentifiers } from "./update-failure-public-identifiers.js";
import { prepareUpdateFailureReport } from "./update-failure-report-prepare.js";
import { failedUpdateRun } from "./update-failure-report.test-support.js";

await preparePublicUpdateFailureIdentifiers();

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each(["EBUSY", "EPERM"])(
  "retries transient Windows %s reads without losing SQLite classification",
  async (code) => {
    const directory = tempDirs.make("sqlite-header-probe-");
    const candidate = path.join(directory, "candidate.db");
    await fs.writeFile(candidate, "SQLite format 3\0");
    const trace = await injectHeaderReadFailure(directory, candidate, code, 2);
    expect(probeSqliteDatabaseHeaders([candidate]).get(candidate)).toBe(true);
    expect(await trace()).toEqual({ reads: 3, delays: [50, 100] });
  },
);

it.each([
  ["EBUSY", "win32", 3],
  ["EPERM", "win32", 3],
  ["EACCES", "win32", 1],
  ["EIO", "win32", 1],
  ["EBUSY", "linux", 1],
] as const)("names the path and %s on %s after bounded reads", async (code, platform, reads) => {
  const directory = tempDirs.make("sqlite-header-probe-");
  vi.stubEnv("OPENCLAW_HOME", directory);
  const candidate = path.join(directory, "unreadable.db");
  await fs.writeFile(candidate, "SQLite format 3\0");
  const trace = await injectHeaderReadFailure(directory, candidate, code, 100, platform);
  let failure: unknown;
  try {
    probeSqliteDatabaseHeaders([candidate]);
  } catch (error) {
    failure = error;
  }
  if (!(failure instanceof Error)) {
    throw new Error("Expected an unreadable-source failure");
  }
  expect(failure.message).toContain(shortenHomePath(candidate));
  expect(failure.message).toContain(code);
  expect(failure.cause).toMatchObject({ code, path: candidate, errno: -4082 });
  expect(await trace()).toEqual({ reads, delays: reads === 3 ? [50, 100] : [] });
});

it.each(["ENOENT", "ELOOP"])("keeps %s classification without retrying", async (code) => {
  const directory = tempDirs.make("sqlite-header-probe-");
  const candidate = path.join(directory, "missing-or-link.db");
  await fs.writeFile(candidate, "SQLite format 3\0");
  const trace = await injectHeaderReadFailure(directory, candidate, code, 100);
  expect(probeSqliteDatabaseHeaders([candidate]).get(candidate)).toBe(false);
  expect(await trace()).toEqual({ reads: 1, delays: [] });
});

const child = { pid: 1, output: [], stderr: "" };
const answered = (...answers: boolean[]) => ({
  ...child,
  stdout: JSON.stringify(answers),
  status: 0,
  signal: null,
});
const failed = (code: string) => ({
  ...child,
  stdout: "",
  status: null,
  signal: "SIGTERM" as const,
  error: Object.assign(new Error(`spawnSync node ${code}`), { code }),
});

it.each([
  ["ETIMEDOUT", /timed out while checking 4097 backup paths.*alternative-manual/u],
  ["ENOENT", /Check that the backup worker can run and the source files are readable/u],
] as const)("refuses an incomplete inventory on %s", (code, message) => {
  const failure = failed(code);
  vi.spyOn(childProcess, "spawnSync")
    .mockReturnValueOnce(answered(...Array.from({ length: 4096 }, () => false)))
    .mockReturnValue(failure);
  const paths = Array.from({ length: 4097 }, (_, index) => `/backup/file-${index}`);
  expect(() => probeSqliteDatabaseHeaders([...paths, paths[0]!])).toThrowError(
    expect.objectContaining({ cause: failure.error, message: expect.stringMatching(message) }),
  );
});

const unreadable = {
  ...child,
  stdout: "",
  status: 3,
  signal: null,
  stderr: JSON.stringify({ code: "EACCES", path: "/Users/jdoe/acme/state/openclaw.sqlite" }),
};

it.each([
  [failed("ETIMEDOUT"), "backup-sqlite-probe-timeout", "headers timed out (ETIMEDOUT)"],
  [unreadable, "backup-sqlite-probe-failed", "Check read access to the state directory"],
] as const)(
  "publishes the backup probe's fixed sentence, never its path: %$",
  async (result, code, sentence) => {
    vi.spyOn(childProcess, "spawnSync").mockReturnValue(result);
    let failure: unknown;
    try {
      probeSqliteDatabaseHeaders(["/Users/jdoe/acme/state/openclaw.sqlite"]);
    } catch (error) {
      failure = error;
    }
    const { body } = await prepareUpdateFailureReport(
      failedUpdateRun({
        steps: [
          {
            step: "package-update",
            status: "failed",
            exitCode: 1,
            failureFacts: [createUpdateErrorFact("package-update", failure, {})],
          },
        ],
      }),
      { env: {}, stateDir: "/report-test-state" },
    );
    expect(body).toContain(`(${code})`);
    expect(body).toContain(sentence);
    expect(body).not.toMatch(/jdoe|acme/u);
  },
);

it("gives a lone path on a busy host a deadline sized for slow hardware", () => {
  const spawn = vi.spyOn(childProcess, "spawnSync").mockImplementation((_cmd, _args, options) => {
    const batch = JSON.parse(String((options as { input?: string }).input)) as string[];
    const needed = 30_000;
    return (options?.timeout ?? 0) < needed
      ? failed("ETIMEDOUT")
      : answered(...batch.map(() => true));
  });
  expect(probeSqliteDatabaseHeaders(["/backup/only.db"])).toEqual(
    new Map([["/backup/only.db", true]]),
  );
  expect(spawn).toHaveBeenCalledTimes(1);
});

it("splits a batch that misses its deadline so slow storage still gets an answer", () => {
  const spawn = vi.spyOn(childProcess, "spawnSync").mockReturnValueOnce(failed("ETIMEDOUT"));
  spawn.mockReturnValueOnce(failed("ETIMEDOUT")).mockReturnValueOnce(answered(false, true));
  spawn.mockReturnValueOnce(answered(false)).mockReturnValueOnce(answered(false, true));
  const paths = ["/backup/a", "/backup/b.db", "/backup/c", "/backup/d", "/backup/e.db"];
  const expected = new Map(paths.map((pathname) => [pathname, pathname.endsWith("db")]));
  expect(probeSqliteDatabaseHeaders(paths)).toEqual(expected);
  expect(spawn.mock.calls.map(([, , options]) => options?.timeout)).toEqual([
    10_000, 10_000, 10_000, 60_000, 10_000,
  ]);
});

it("bounds the time spent recovering from missed deadlines", () => {
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  const start = performance.now();
  vi.spyOn(childProcess, "spawnSync").mockImplementation((_cmd, _args, options) => {
    const batch = JSON.parse(String((options as { input?: string }).input)) as string[];
    const takes = batch.length > 1 ? Number.POSITIVE_INFINITY : 50_000;
    const timeout = options?.timeout ?? 0;
    vi.advanceTimersByTime(Math.min(takes, timeout));
    return takes > timeout ? failed("ETIMEDOUT") : answered(...batch.map(() => true));
  });
  const paths = Array.from({ length: 8 }, (_, index) => `/backup/file-${index}`);
  expect(() => probeSqliteDatabaseHeaders(paths)).toThrowError(
    expect.objectContaining({
      code: "backup-sqlite-probe-timeout",
      cause: expect.objectContaining({ message: expect.stringMatching(/budget exhausted/u) }),
    }),
  );
  expect(performance.now() - start).toBeLessThanOrEqual(300_000);
});

it("spends one recovery budget across top-level batches and ignores wall-clock steps", () => {
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  const start = performance.now();
  const lastTimeouts: number[] = [];
  vi.spyOn(childProcess, "spawnSync").mockImplementation((_cmd, _args, options) => {
    const batch = JSON.parse(String((options as { input?: string }).input)) as string[];
    const timeout = options?.timeout ?? 0;
    // Batches of 512 or more miss; smaller ones answer after 9 s, a lone path after 50 s.
    const takes =
      batch.length >= 512 ? Number.POSITIVE_INFINITY : batch.length > 1 ? 9_000 : 50_000;
    if (batch.length === 1) {
      lastTimeouts.push(timeout);
    }
    vi.advanceTimersByTime(Math.min(takes, timeout));
    vi.setSystemTime(Date.now() - 60_000);
    return takes > timeout ? failed("ETIMEDOUT") : answered(...batch.map(() => true));
  });
  const paths = Array.from({ length: 4097 }, (_, index) => `/backup/file-${index}`);
  expect(() => probeSqliteDatabaseHeaders(paths)).toThrowError(
    expect.objectContaining({ code: "backup-sqlite-probe-timeout" }),
  );
  expect(lastTimeouts.at(-1)).toBeLessThanOrEqual(10_000);
  expect(performance.now() - start).toBeLessThanOrEqual(300_000);
});

it("passes whole milliseconds to spawnSync when the budget balance is fractional", () => {
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  const spawn = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => {
    clock += 295_996.125;
    return failed("ETIMEDOUT");
  });
  expect(() => probeSqliteDatabaseHeaders(["/backup/a", "/backup/b"])).toThrowError(
    expect.objectContaining({ code: "backup-sqlite-probe-timeout" }),
  );
  expect(spawn.mock.calls.at(1)?.[2]?.timeout).toBe(4_003);
});

it("counts parent-side time between children against the recovery budget", () => {
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  const parse = JSON.parse;
  vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
    if (text === "[true]") {
      clock += 400_000;
    }
    return parse(text, reviver);
  });
  const spawn = vi.spyOn(childProcess, "spawnSync").mockImplementation((_cmd, _args, options) => {
    const batch = JSON.parse(String((options as { input?: string }).input)) as string[];
    return batch.length > 1 ? failed("ETIMEDOUT") : answered(true);
  });
  expect(() => probeSqliteDatabaseHeaders(["/backup/a", "/backup/b"])).toThrowError(
    expect.objectContaining({
      code: "backup-sqlite-probe-timeout",
      cause: expect.objectContaining({ message: expect.stringMatching(/budget exhausted/u) }),
    }),
  );
  expect(spawn).toHaveBeenCalledTimes(2);
});

it("keeps every child at 10 s for a caller that renews a lease between probes", () => {
  const spawn = vi.spyOn(childProcess, "spawnSync").mockReturnValue(failed("ETIMEDOUT"));
  expect(() =>
    runWithLeaseBoundSqliteHeaderProbe(() => probeSqliteDatabaseHeaders(["/backup/a"])),
  ).toThrowError(expect.objectContaining({ code: "backup-sqlite-probe-timeout" }));
  expect(spawn.mock.calls.map(([, , options]) => options?.timeout)).toEqual([10_000]);
});

it("does not call a source read ETIMEDOUT a missed probe deadline", () => {
  vi.spyOn(childProcess, "spawnSync").mockReturnValue({
    ...child,
    stdout: "",
    status: 3,
    signal: null,
    stderr: JSON.stringify({ code: "ETIMEDOUT", path: "/backup/nfs.db" }),
  });
  expect(() => probeSqliteDatabaseHeaders(["/backup/nfs.db"])).toThrowError(
    expect.objectContaining({
      code: "backup-sqlite-probe-failed",
      message: expect.stringMatching(/could not be read \(ETIMEDOUT\)/u),
    }),
  );
});
