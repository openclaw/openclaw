import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultRuntime } from "../../runtime.js";

const callGatewayFromCli = vi.hoisted(() => vi.fn());
vi.mock("../gateway-rpc.js", async () => {
  const actual = await vi.importActual<typeof import("../gateway-rpc.js")>("../gateway-rpc.js");
  return { ...actual, callGatewayFromCli };
});
const { registerCronAddCommand } = await import("./register.cron-add.js");

const stored = {
  id: "job-1",
  name: "first",
  description: "old text",
  agentId: "main",
  sessionTarget: "isolated",
  sessionKey: "agent:main:one",
  wakeMode: "now",
};

function reply(result: Record<string, unknown>) {
  callGatewayFromCli.mockImplementation(async (method: string) =>
    method === "cron.add" ? result : { enabled: true },
  );
}

async function add(args: readonly string[]) {
  const program = new Command().exitOverride();
  registerCronAddCommand(program);
  await program.parseAsync(["add", "--every", "1m", "--message", "hello", ...args], {
    from: "user",
  });
}

const warnings = () => vi.mocked(defaultRuntime.error).mock.calls.flat().join("\n");
const keyed = ["--declaration-key", "report", "--agent", "main"];
const sameOptions = [
  ...keyed,
  "--name",
  "first",
  "--description",
  "old text",
  "--wake",
  "now",
  "--session",
  "isolated",
  "--session-key",
  "agent:main:one",
];

beforeEach(() => {
  callGatewayFromCli.mockReset();
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("automations add with an existing declaration key", () => {
  it.each([true, false])("names the options left unapplied (updated: %s)", async (updated) => {
    reply({ created: false, updated, job: stored });

    await add([
      ...keyed,
      "--name",
      "second",
      "--description",
      "new text",
      "--wake",
      "next-heartbeat",
      "--session",
      "session:other",
      "--session-key",
      "agent:main:two",
      "--agent",
      "ops",
      "--keep-after-run",
    ]);

    expect(warnings()).toContain(
      "Not applied to the existing automation job-1: --name, --description, --wake, --session, --session-key, --agent.",
    );
    expect(warnings()).toContain("openclaw automations edit job-1");
    expect(defaultRuntime.writeJson).toHaveBeenCalledWith({
      created: false,
      updated,
      job: stored,
    });
  });

  it.each([
    ["--keep-after-run", true],
    ["--delete-after-run", false],
  ])("reports %s when the stored value differs", async (flag, deleteAfterRun) => {
    reply({ created: false, updated: false, job: { ...stored, deleteAfterRun } });

    await add([...sameOptions, flag]);

    expect(warnings()).toContain(`job-1: ${flag}.`);
  });

  it("stays quiet when the options match the stored job", async () => {
    reply({ created: false, updated: true, job: stored });

    await add([...sameOptions, "--keep-after-run"]);

    expect(defaultRuntime.error).not.toHaveBeenCalled();
  });

  it("ignores defaults the caller did not pass", async () => {
    reply({
      created: false,
      updated: true,
      job: { ...stored, sessionTarget: "main", wakeMode: "next-heartbeat" },
    });

    await add([...keyed, "--name", "first"]);

    expect(defaultRuntime.error).not.toHaveBeenCalled();
  });

  it("accepts --session current as stored without a session key", async () => {
    reply({ created: false, updated: false, job: stored });

    await add([...keyed, "--name", "first", "--session", "current"]);

    expect(defaultRuntime.error).not.toHaveBeenCalled();
  });

  it("accepts --session current without a session key on a job stored as current", async () => {
    reply({ created: false, updated: false, job: { ...stored, sessionTarget: "current" } });

    await add([...keyed, "--name", "first", "--session", "current"]);

    expect(defaultRuntime.error).not.toHaveBeenCalled();
  });

  it("reports a differing positional name", async () => {
    reply({ created: false, updated: false, job: stored });

    await add(["second", ...keyed]);

    expect(warnings()).toContain("job-1: --name.");
  });

  it("accepts --session current as stored with a session key", async () => {
    reply({ created: false, updated: false, job: { ...stored, sessionTarget: "current" } });

    await add(
      [...keyed, "--name", "first", "--session", "current"].concat([
        "--session-key",
        "agent:main:one",
      ]),
    );

    expect(defaultRuntime.error).not.toHaveBeenCalled();
  });

  it("stays quiet without a declaration key", async () => {
    reply(stored);

    await add(["--agent", "main", "--name", "second"]);

    expect(defaultRuntime.error).not.toHaveBeenCalled();
  });

  it("stays quiet when the job is new", async () => {
    reply({ created: true, job: stored });

    await add([...keyed, "--name", "second"]);

    expect(defaultRuntime.error).not.toHaveBeenCalled();
  });
});
