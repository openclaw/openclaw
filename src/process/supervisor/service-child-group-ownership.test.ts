import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
const { census, definitelyDead, directory, readStat, readlink, darwinCommand, nativeDarwinCensus } =
  vi.hoisted(() => ({
    census: vi.fn(),
    nativeDarwinCensus: vi.fn(),
    definitelyDead: vi.fn(),
    directory: vi.fn(),
    readStat: vi.fn(),
    readlink: vi.fn(),
    darwinCommand: vi.fn(),
  }));
vi.mock("../darwin-process-inspection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../darwin-process-inspection.js")>()),
  readDarwinProcessCensus: nativeDarwinCensus,
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: census,
  execFile: vi.fn(),
}));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  readdirSync: directory,
  readFileSync: readStat,
  readlinkSync: readlink,
}));
vi.mock("node:fs/promises", () => ({
  default: {
    readdir: async (file: string) => directory(file),
    readFile: async (file: string, encoding: string) => readStat(file, encoding),
    readlink: async (file: string) => readlink(file),
  },
}));
vi.mock("../../shared/pid-alive.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../shared/pid-alive.js")>()),
  isPidDefinitelyDead: definitelyDead,
  isPidDefinitelyDeadAsync: async (pid: number) => definitelyDead(pid),
}));
import {
  findEscapedDescendants,
  hasLiveOwnedProcessGroupMembers,
  isProcessGroupGoneByCensus,
  isProcessGroupGoneByCensusAsync,
  readLinuxProcessGroupMembersAsync,
  readProcessGroupMembers,
} from "./service-child-group-ownership.js";

const owner = process.pid;
const bunDescriptor = Object.getOwnPropertyDescriptor(process.versions, "bun");
const getuidDescriptor = Object.getOwnPropertyDescriptor(process, "getuid");
let rows: Map<number, string | Error>;
let commands: Map<number, string | Error>;
let identities: Map<number, string | Error>;
function stat(pid: number, group: number, state = "S", name = "worker", ppid = 1) {
  return `${pid} (${name}) ${state} ${ppid} ${group} 0 0`;
}
const inspect = () => [...readProcessGroupMembers(1_000, { readDarwinCommand: darwinCommand })];
function darwinCensus(
  members: Array<{
    pid: number;
    pgid: number;
    ppid?: number;
    state: string;
    owner?: "same" | "different" | "unknown";
  }>,
) {
  mockProcessPlatform("darwin");
  nativeDarwinCensus.mockReturnValue(members);
}

beforeEach(() => {
  Object.defineProperty(process.versions, "bun", { configurable: true, value: undefined });
  Object.defineProperty(process, "getuid", { configurable: true, value: () => 1000 });
  census.mockReset().mockReturnValue({ error: new Error("ps is unavailable") });
  definitelyDead.mockReset().mockReturnValue(false);
  darwinCommand.mockReset();
  nativeDarwinCensus.mockReset().mockReturnValue([]);
  rows = new Map([[owner, stat(owner, owner)]]);
  commands = new Map([[owner, "openclaw-doctor\0"]]);
  identities = new Map();
  readlink.mockReset().mockImplementation(() => String(owner));
  directory.mockReset().mockImplementation(() => ["self", ...Array.from(rows.keys(), String)]);
  readStat.mockReset().mockImplementation((file: string) => {
    const match = /^\/proc\/(\d+)\/(stat|cmdline|status)$/.exec(file);
    const source =
      match?.[2] === "cmdline" ? commands : match?.[2] === "status" ? identities : rows;
    const value = match ? source.get(Number(match[1])) : undefined;
    if (value === undefined || value instanceof Error) {
      throw value ?? new Error(`Unexpected fixture read: ${file}`);
    }
    return value;
  });
  mockProcessPlatform("linux");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const [target, key, descriptor] of [
    [process.versions, "bun", bunDescriptor],
    [process, "getuid", getuidDescriptor],
  ] as const) {
    if (descriptor) {
      Object.defineProperty(target, key, descriptor);
    } else {
      Reflect.deleteProperty(target, key);
    }
  }
});

const foreignPid = owner + 1;
const unusualName = "worker ) (with\nname";
const gone = Object.assign(new Error("gone"), { code: "ENOENT" });
const denied = Object.assign(new Error("denied"), { code: "EACCES" });
it.each([
  ["uninterruptible member", foreignPid, stat(foreignPid, owner, "D", unusualName), true, false],
  ["live zombie threads", foreignPid, stat(foreignPid, owner, "Z"), true, false],
  ["dead zombie", foreignPid, stat(foreignPid, owner, "Z"), false, true],
  ["foreign group", foreignPid, stat(foreignPid, foreignPid), false, false],
  ["disappearing PID", foreignPid, gone, false, false],
  ["missing owner", owner, undefined, undefined, false],
  ["wrong group", owner, stat(owner, foreignPid), undefined, false],
  ["malformed stat", foreignPid, "invalid stat", undefined, false],
  ["inaccessible row", foreignPid, denied, undefined, false],
  ["inaccessible directory", owner, null, undefined, false],
] as const)("observes Linux ownership without ps: %s", (name, pid, row, expected, dead) => {
  if (row === undefined) {
    rows.delete(pid);
  } else if (row === null) {
    directory.mockImplementation(() => {
      throw denied;
    });
  } else {
    rows.set(pid, row);
  }
  definitelyDead.mockReturnValue(dead);
  expect(hasLiveOwnedProcessGroupMembers()).toBe(expected);
  expect(census).not.toHaveBeenCalled();
  if (name.includes("zombie")) {
    expect(definitelyDead).toHaveBeenCalledExactlyOnceWith(foreignPid);
  }
});

const targetGroup = foreignPid + 10;
it.each([
  ["live member", stat(foreignPid, targetGroup, "S"), false, false, false],
  ["zombie with live threads", stat(foreignPid, targetGroup, "Z"), false, true, false],
  ["dead zombie only", stat(foreignPid, targetGroup, "Z"), true, true, true],
  ["member of another group only", stat(foreignPid, foreignPid, "S"), false, false, true],
  ["unreadable member row", denied, false, false, false],
] as const)(
  "confirms a denied group probe from the Linux census: %s",
  async (_name, row, dead, checksLiveness, expected) => {
    rows.set(foreignPid, row);
    definitelyDead.mockReturnValue(dead);
    for (const observe of [isProcessGroupGoneByCensus, isProcessGroupGoneByCensusAsync]) {
      definitelyDead.mockClear();
      expect(await observe(targetGroup)).toBe(expected);
      expect(definitelyDead).toHaveBeenCalledTimes(checksLiveness ? 1 : 0);
      expect(census).not.toHaveBeenCalled();
    }
  },
);

it("keeps a group alive when /proc is not this PID namespace's or the census fails", async () => {
  readlink.mockReturnValue("1");
  expect(isProcessGroupGoneByCensus(targetGroup)).toBe(false);
  expect(await isProcessGroupGoneByCensusAsync(targetGroup)).toBe(false);
  expect(directory).not.toHaveBeenCalled();
  readlink.mockImplementation(() => {
    throw denied;
  });
  expect(isProcessGroupGoneByCensus(targetGroup)).toBe(false);
  expect(await isProcessGroupGoneByCensusAsync(targetGroup)).toBe(false);
  readlink.mockReturnValue(String(owner));
  directory.mockImplementation(() => {
    throw denied;
  });
  expect(isProcessGroupGoneByCensus(targetGroup)).toBe(false);
  expect(await isProcessGroupGoneByCensusAsync(targetGroup)).toBe(false);
});

it("permits a longer configured census but keeps a shorter caller deadline", () => {
  vi.stubEnv(
    "OPENCLAW_TIMEOUTS",
    JSON.stringify({
      "process.service-child-group-ownership.has-live-owned-process-group-members": 3000,
    }),
  );
  let now = 0;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  readStat.mockImplementation(() => {
    now += 1200;
    return stat(owner, owner);
  });
  try {
    expect(hasLiveOwnedProcessGroupMembers()).toBe(false);
    expect(hasLiveOwnedProcessGroupMembers(100)).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("does not report an empty Linux group after its existing census budget expires", async () => {
  let now = 0;
  let budget = 50;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  readStat.mockImplementation(() => {
    now = budget + 1;
    return stat(owner, owner);
  });
  expect(hasLiveOwnedProcessGroupMembers(50)).toBeUndefined();
  now = 0;
  await expect(readLinuxProcessGroupMembersAsync(50).next()).rejects.toThrow(
    "Process group census exceeded its deadline",
  );
  budget = 1_000;
  for (const observe of [isProcessGroupGoneByCensus, isProcessGroupGoneByCensusAsync]) {
    now = 0;
    expect(await observe(targetGroup)).toBe(false);
  }
  expect(census).not.toHaveBeenCalled();
});

it("continues the Linux census past a process reaped during its stat read", () => {
  rows.set(foreignPid, stat(foreignPid, -1, "X", "true", 0));
  const child = foreignPid + 1;
  rows.set(child, stat(child, owner));
  expect(hasLiveOwnedProcessGroupMembers()).toBe(true);
  rows.delete(child);
  expect(hasLiveOwnedProcessGroupMembers()).toBe(false);
});

const ownerRow = { pid: owner, pgid: owner, state: "S" };
it.each([
  ["live", [ownerRow, { pid: owner + 2, pgid: owner, state: "D" }], true],
  ["zombie with flags", [ownerRow, { pid: owner + 2, pgid: owner, state: "Z+" }], false],
  ["enumeration failure", new Error("enumeration failed"), undefined],
  ["invalid native layout", new Error("layout mismatch"), undefined],
  ["missing owner", [], undefined],
  ["wrong group", [{ ...ownerRow, pgid: owner + 1 }], undefined],
  [
    "observer only and foreign group",
    [ownerRow, { pid: owner + 2, pgid: owner + 2, state: "S" }],
    false,
  ],
  ["observer and member", [ownerRow, { pid: owner + 2, pgid: owner, state: "S" }], true],
] as const)(
  "observes Darwin ownership excluding the current observer: %s",
  (_name, members, expected) => {
    mockProcessPlatform("darwin");
    if (members instanceof Error) {
      nativeDarwinCensus.mockImplementation(() => {
        throw members;
      });
    } else {
      nativeDarwinCensus.mockReturnValue(members);
    }
    expect(hasLiveOwnedProcessGroupMembers()).toBe(expected);
    expect(directory).not.toHaveBeenCalled();
    expect(readStat).not.toHaveBeenCalled();
    expect(census).toHaveBeenCalledOnce();
  },
);

it("confirms a lone Darwin group owner without inspecting unrelated processes", () => {
  mockProcessPlatform("darwin");
  census.mockReturnValue({ status: 0, stdout: `${owner}\n` });
  expect(hasLiveOwnedProcessGroupMembers()).toBe(false);
  expect(nativeDarwinCensus).not.toHaveBeenCalled();
});

it("checks escaped Darwin descendants against current parent and group membership", () => {
  const root = owner + 1;
  const escaped = owner + 2;
  const helper = owner + 3;
  const unrelated = owner + 4;
  const nested = owner + 5;
  const returned = owner + 6;
  darwinCensus([
    ownerRow,
    { pid: root, ppid: owner, pgid: owner, state: "S" },
    { pid: helper, ppid: owner, pgid: owner, state: "S" },
    { pid: escaped, ppid: root, pgid: escaped, state: "S" },
    { pid: nested, ppid: escaped, pgid: escaped, state: "S" },
    { pid: unrelated, ppid: helper, pgid: unrelated, state: "S" },
    { pid: returned, ppid: root, pgid: owner, state: "S" },
  ]);
  for (const pids of [[owner, root, helper], [escaped, unrelated, returned], [nested], []]) {
    census.mockReturnValueOnce({ status: pids.length ? 0 : 1, stdout: pids.join("\n") });
  }
  expect(findEscapedDescendants(root)).toEqual([{ pid: escaped }, { pid: nested }]);
  expect(nativeDarwinCensus).toHaveBeenCalledExactlyOnceWith(expect.any(Number), [
    owner,
    root,
    helper,
    escaped,
    unrelated,
    returned,
    nested,
  ]);
});

it.each([
  ["parent lookup", 1_900, 0, 100],
  ["native validation", 1_900, 0, 100],
  ["parent lookup", 2_000, 0, null],
  ["native validation", 2_000, 0, null],
  ["parent lookup", 1_999.5, 0, null],
  ["parent lookup", 1_900, 100, 100],
  ["parent lookup", 100, 0, 1_000],
  ["parent lookup", 200, 0, 250, 250],
  ["native validation", 300, 0, 1_500, 1_500],
  ["native validation", 400, 0, 1_600, 3_000],
] as const)(
  "shares Darwin discovery time with fallback after %s (%i + %i ms)",
  (failure, elapsed, fallbackElapsed, expectedTimeout, configured?: number) => {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({ "process.service-child-group-ownership.process-rows": configured }),
    );
    mockProcessPlatform("darwin");
    const root = owner + 1;
    const escaped = owner + 2;
    const helper = owner + 3;
    const unrelated = owner + 4;
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    nativeDarwinCensus.mockImplementation(() => {
      now = elapsed;
      throw new Error("native validation failed");
    });
    census.mockImplementation((bin: string, args: string[]) => {
      if (bin === "/bin/ps") {
        now += fallbackElapsed;
        return {
          status: 0,
          stdout: [
            `${owner} 1 ${owner} S anchor`,
            `${root} ${owner} ${owner} S node root`,
            `${escaped} ${root} ${escaped} S node escaped`,
            `${helper} ${owner} ${helper} S helper`,
            `${unrelated} ${helper} ${unrelated} S unrelated`,
          ].join("\n"),
        };
      }
      if (args[1] === "-g") {
        return { status: 0, stdout: `${owner}\n${root}` };
      }
      if (failure === "parent lookup") {
        now = elapsed;
        return { error: new Error("parent lookup failed") };
      }
      return args[2] === String(root)
        ? { status: 0, stdout: String(escaped) }
        : { status: 1, stdout: "" };
    });

    expect(findEscapedDescendants(root)).toEqual(
      expectedTimeout !== null && elapsed + fallbackElapsed < 2_000
        ? [{ pid: escaped, command: "node escaped" }]
        : undefined,
    );
    const fallbackCalls = census.mock.calls.filter(([bin]) => bin === "/bin/ps");
    expect(fallbackCalls.map((call) => call[2].timeout)).toEqual(
      expectedTimeout === null ? [] : [expectedTimeout],
    );
  },
);

it("keeps unavailable Darwin descendants distinct from an empty owned group", () => {
  mockProcessPlatform("darwin");
  census.mockReturnValue({ error: new Error("process discovery unavailable") });
  expect(findEscapedDescendants(owner + 1)).toBeUndefined();
  census.mockReturnValue({ status: 0, stdout: "" });
  expect(findEscapedDescendants(owner + 1)).toBeUndefined();
  census.mockReturnValue({ status: 0, stdout: String(owner) });
  expect(findEscapedDescendants(owner + 1)).toEqual([]);
});

it("preserves Linux command argument boundaries and process ancestry in command mode", () => {
  const argv = ["node", "/app with spaces/openclaw.mjs", "doctor", "--profile", "two words"];
  rows.set(owner, stat(owner, owner + 1, "S", unusualName, owner + 2));
  commands.set(owner, `${argv.join("\0")}\0`);
  expect(inspect()).toEqual([
    { pid: owner, pgid: owner + 1, state: "S", command: { ppid: owner + 2, argv } },
  ]);
});

it("joins Darwin ancestry and relative ownership to exact native command facts", () => {
  const argv = ["node", "/app with spaces/openclaw.mjs", "doctor"];
  const foreign = { argvUnavailable: true, executable: "/sbin/launchd", owner: "different" };
  darwinCensus([
    { pid: owner, pgid: owner, state: "S", ppid: 1, owner: "same" },
    { pid: 1, pgid: 1, state: "S", ppid: 0, owner: "different" },
    { pid: 2, pgid: 2, state: "S", ppid: 0, owner: "different" },
    { pid: owner + 1, pgid: owner, state: "S", ppid: 1, owner: "unknown" },
    { pid: owner + 3, pgid: owner, state: "R", ppid: owner, owner: "same" },
  ]);
  darwinCommand.mockImplementation((pid: number, relativeOwner: string) =>
    pid === owner
      ? { argv }
      : pid === 1
        ? foreign
        : pid === 2
          ? { argvUnavailable: true, owner: relativeOwner }
          : undefined,
  );
  expect(inspect()).toEqual([
    { pid: owner, pgid: owner, state: "S", command: { ppid: 1, argv, owner: "same" } },
    { pid: 1, pgid: 1, state: "S", command: { ppid: 0, ...foreign } },
    {
      pid: 2,
      pgid: 2,
      state: "S",
      command: { ppid: 0, owner: "different", argvUnavailable: true },
    },
  ]);
  expect(census).not.toHaveBeenCalled();
});

it.each([
  { status: "Uid:\t1000\t0\t0\t0\n", uid: 1000 },
  { status: "Uid:\t1000\t1000\t1000\t1000\nUid:\t2000\t2000\t2000\t2000\n", uid: undefined },
  { status: "Uid:\t1000\t1000\t1000\n", uid: undefined },
  { status: "Uid:\t4294967296\t0\t0\t0\n", uid: undefined },
  { status: "Name:\tworker\n", uid: undefined },
])("retains only valid Linux ownership UID evidence ($uid)", ({ status, uid }) => {
  identities.set(owner, status);
  const [observation] = readProcessGroupMembers(1_000, { readDarwinCommand: darwinCommand });
  expect(observation?.command?.uid).toBe(uid);
  expect(observation?.command).toMatchObject({ argv: ["openclaw-doctor"] });
});

it.each([1000, 2000, undefined])(
  "keeps denied Linux arguments uncertain unless the credential UIDs are foreign (%s)",
  (uid) => {
    if (uid !== undefined) {
      identities.set(owner, `Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    }
    commands.set(owner, Object.assign(new Error("denied"), { code: "EACCES" }));
    if (uid === 2000) {
      expect(inspect()).toMatchObject([{ command: { ppid: 1, argvUnavailable: true, uid } }]);
    } else {
      expect(inspect).toThrow(`Could not classify PID ${owner}`);
    }
  },
);

it("does not turn native Darwin inspection failures into an empty census", () => {
  darwinCensus([{ pid: owner, pgid: owner, state: "S", ppid: 1, owner: "same" }]);
  darwinCommand.mockImplementation(() => {
    throw new Error("native process inspection unavailable");
  });
  expect(inspect).toThrow("native process inspection unavailable");
});

it("uses the native census in Darwin Bun when sandboxed ps cannot execute", () => {
  mockProcessPlatform("darwin");
  Object.defineProperty(process.versions, "bun", { configurable: true, value: "1.4.3" });
  nativeDarwinCensus.mockReturnValue([
    { pid: owner, ppid: 1, pgid: owner, state: "R", owner: "same" },
    { pid: owner + 1, ppid: owner, pgid: owner, state: "Z", owner: "same" },
  ]);
  expect(hasLiveOwnedProcessGroupMembers()).toBe(false);
  darwinCommand.mockReturnValue({ argv: ["openclaw", "doctor"] });
  expect(inspect()).toEqual([
    {
      pid: owner,
      pgid: owner,
      state: "R",
      command: { ppid: 1, argv: ["openclaw", "doctor"], owner: "same" },
    },
    {
      pid: owner + 1,
      pgid: owner,
      state: "Z",
      command: { ppid: owner, argv: [], owner: "same" },
    },
  ]);
  expect(census).not.toHaveBeenCalled();
  expect(darwinCommand).toHaveBeenCalledExactlyOnceWith(owner, "same");
});

it("does not request Node Darwin arguments for kernel tasks or zombie states with flags", () => {
  darwinCensus([
    { pid: 0, pgid: 0, state: "R", ppid: 0, owner: "different" },
    { pid: owner, pgid: owner, state: "Z+", ppid: 1, owner: "same" },
  ]);
  expect(inspect()).toEqual([
    { pid: 0, pgid: 0, state: "R", command: { ppid: 0, argv: [], owner: "different" } },
    { pid: owner, pgid: owner, state: "Z+", command: { ppid: 1, argv: [], owner: "same" } },
  ]);
  expect(darwinCommand).not.toHaveBeenCalled();
});
