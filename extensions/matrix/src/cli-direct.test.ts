import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerMatrixDirectCommands } from "./cli-direct.js";

const mocks = vi.hoisted(() => ({
  inspect: vi.fn(),
  repair: vi.fn(),
  resolved: vi.fn(),
  started: vi.fn(),
  log: vi.fn(),
  account: vi.fn((accountId: string) => ({ accountId, cfg })),
  admit: vi.fn(({ runLocal }: { runLocal: () => Promise<unknown> }) => runLocal()),
}));
const exitCode = process.exitCode;
const cfg = { channels: { matrix: { encryption: true } } };
const client = {};

vi.mock("openclaw/plugin-sdk/cli-state-owner", () => ({ runWithLocalStateOwner: mocks.admit }));
vi.mock("./matrix/actions/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./matrix/actions/client.js")>()),
  withResolvedActionClient: mocks.resolved,
  withStartedActionClient: mocks.started,
}));
vi.mock("./matrix/direct-management.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./matrix/direct-management.js")>()),
  inspectMatrixDirectRooms: mocks.inspect,
  repairMatrixDirectRooms: mocks.repair,
}));
vi.mock("./cli-shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cli-shared.js")>()),
  resolveMatrixCliAccountContext: mocks.account,
}));

const room = {
  roomId: "!dm:example.org",
  source: "account-data",
  strict: true,
  joinedMembers: null,
};
const inspection = {
  selfUserId: "@bot:example.org",
  remoteUserId: "@peer:example.org",
  mappedRoomIds: ["!dm:example.org"],
  mappedRooms: [{ ...room, explicit: true }],
  discoveredStrictRoomIds: [],
  activeRoomId: "!dm:example.org",
};

async function run(name: string, ...args: string[]) {
  const program = new Command();
  registerMatrixDirectCommands(program);
  await program.parseAsync(
    ["direct", name, "--account", "ops", "--user-id", "@peer:example.org", ...args],
    { from: "user" },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(mocks.log);
  for (const mock of [mocks.resolved, mocks.started]) {
    mock.mockImplementation(async (_opts, operation) => operation(client));
  }
  mocks.inspect.mockResolvedValue(inspection);
  mocks.repair.mockResolvedValue({
    ...inspection,
    createdRoomId: null,
    changed: true,
    directContentBefore: {},
    directContentAfter: { "@peer:example.org": ["!dm:example.org"] },
  });
});
afterEach(() => {
  process.exitCode = exitCode;
  mocks.account.mockReset();
  vi.restoreAllMocks();
});

it.each(["inspect", "repair"])("%s handles account errors in JSON and text", async (name) => {
  const action = name === "inspect" ? "inspection" : "repair";
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const failure = new Error("\x1b[31munknown account\x1b[0m");
  mocks.account.mockImplementation(() => {
    throw failure;
  });
  await expect(run(name, "--json")).rejects.toBe(failure);
  await run(name);
  expect(error).toHaveBeenCalledExactlyOnceWith(`Direct room ${action} failed: unknown account`);
  expect(process.exitCode).toBe(1);
});

it("skips account resolution when the Gateway owns state", async () => {
  mocks.admit.mockRejectedValueOnce(new Error("owner refused"));
  await expect(run("inspect", "--json")).rejects.toThrow("owner refused");
  expect(mocks.account).not.toHaveBeenCalled();
});

it.each(["inspect", "repair"] as const)("%s client lifecycle and projection", async (name) => {
  const repair = name === "repair";
  vi.spyOn(process.stdout, "write").mockImplementation(mocks.log);
  await run(name, repair ? "--verbose" : "--json");
  expect(repair ? mocks.started : mocks.resolved).toHaveBeenCalledWith(
    { accountId: "ops", cfg },
    expect.any(Function),
  );
  expect(repair ? mocks.resolved : mocks.started).not.toHaveBeenCalled();
  expect(repair ? mocks.repair : mocks.inspect).toHaveBeenCalledWith({
    client,
    remoteUserId: "@peer:example.org",
    ...(repair ? { encrypted: true } : {}),
  });
  expect(repair ? mocks.inspect : mocks.repair).not.toHaveBeenCalled();
  if (!repair) {
    const result = JSON.parse(mocks.log.mock.calls[0]?.[0]);
    expect(result).toMatchObject({ accountId: "ops" });
    expect(result.mappedRooms).toEqual([room]);
    expect(result).not.toHaveProperty("encrypted");
  } else {
    expect(mocks.log.mock.calls).toEqual(
      expect.arrayContaining([
        ["Encrypted room creation: enabled"],
        ["Created room: none"],
        ["m.direct updated: yes"],
        ['m.direct after: ["!dm:example.org"]'],
      ]),
    );
  }
});
