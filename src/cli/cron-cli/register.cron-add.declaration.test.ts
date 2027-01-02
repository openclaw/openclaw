import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { redactSensitiveText } from "../../logging/redact.js";
import { defaultRuntime } from "../../runtime.js";

const callGatewayFromCli = vi.hoisted(() => vi.fn());
vi.mock("../gateway-rpc.js", async () => {
  const actual = await vi.importActual<typeof import("../gateway-rpc.js")>("../gateway-rpc.js");
  return { ...actual, callGatewayFromCli };
});
const { registerCronAddCommand } = await import("./register.cron-add.js");
const { registerCronCli } = await import("./register.js");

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

  const bare = { id: "job-1", name: "first", sessionTarget: "isolated", wakeMode: "now" };

  it("reports options the job has no stored value for", async () => {
    reply({ created: false, updated: false, job: bare });

    await add([
      "--declaration-key",
      "report",
      "--name",
      "first",
      "--agent",
      "main",
      "--description",
      "new text",
      "--session-key",
      "agent:main:two",
    ]);

    expect(warnings()).toContain("job-1: --description, --session-key, --agent.");
  });

  it.each([
    ["--description=", "--description"],
    ["--session-key=", "--clear-session-key"],
    ["--agent=", "--clear-agent"],
    ["--wake=", "--wake now"],
  ])("reports %s as %s when it would change the job", async (option, hint) => {
    reply({ created: false, updated: false, job: { ...stored, wakeMode: "next-heartbeat" } });

    await add(["--declaration-key", "report", "--name", "first", option]);

    expect(warnings()).toContain(`job-1: ${hint}.`);
  });

  it.each(["--description=", "--session-key=", "--agent=", "--wake="])(
    "stays quiet for %s when there is nothing to clear",
    async (option) => {
      reply({ created: false, updated: false, job: bare });

      await add(["--declaration-key", "report", "--name", "first", option]);

      expect(warnings()).not.toContain("Not applied");
    },
  );

  it("asks for the same Gateway flags without printing their values", async () => {
    reply({ created: false, updated: false, job: stored });

    await add([...keyed, "--name", "second", "--port", "19001", "--token", "fixture-secret"]);

    expect(warnings()).toContain("and the same Gateway port, token you used here to: openclaw");
    expect(warnings()).not.toContain("19001");
    expect(warnings()).not.toContain("fixture-secret");
  });

  it.each([["--token"], ["--password"], ["--url", "--port", "--token", "--password"]])(
    "keeps the warning readable after log redaction with %s",
    async (...flags) => {
      reply({ created: false, updated: false, job: stored });

      await add([...keyed, "--name", "second", ...flags.flatMap((flag) => [flag, "19001"])]);

      expect(redactSensitiveText(warnings())).toBe(warnings());
    },
  );

  it("includes Gateway flags passed before the add subcommand", async () => {
    reply({ created: false, updated: false, job: stored });
    const program = new Command().exitOverride();
    registerCronCli(program);

    await program.parseAsync(
      [
        "automations",
        "--url",
        "ws://127.0.0.1:19001",
        "add",
        "--every",
        "1m",
        "--message",
        "hi",
      ].concat(keyed, ["--name", "second"]),
      { from: "user" },
    );

    expect(warnings()).toContain("and the same Gateway url you used here to: openclaw");
    expect(warnings()).not.toContain("19001");
  });

  it("names the session target add resolved when edit would save another", async () => {
    reply({ created: false, updated: false, job: { ...stored, sessionTarget: "main" } });

    await add([...keyed, "--name", "first", "--session", "current"]);

    expect(warnings()).toContain("job-1: --session isolated.");
  });

  it.each(["daily report", "-x"])("keeps the job id %s out of the edit command", async (id) => {
    reply({ created: false, updated: false, job: { ...stored, id } });

    await add([...keyed, "--name", "second"]);

    expect(warnings()).toContain(
      "openclaw automations edit, with the job id last, as one argument",
    );
    expect(warnings()).toContain(`Job id: ${id}`);
    expect(warnings()).not.toContain(`automations edit ${id}`);
  });

  it("names the isolated target when the session key is cleared on a current job", async () => {
    reply({ created: false, updated: false, job: { ...stored, sessionTarget: "current" } });

    await add([...keyed, "--name", "first", "--session", "current", "--session-key="]);

    expect(warnings()).toContain("job-1: --session isolated, --clear-session-key.");
  });

  it.each([{ job: { name: "first" } }, { job: { ...stored, id: " " } }, { job: "job-1" }])(
    "stays quiet when the reply has no usable job id (%j)",
    async (result) => {
      reply({ created: false, updated: true, ...result });

      await add([...keyed, "--name", "second"]);

      expect(warnings()).not.toContain("Not applied");
    },
  );

  it("prints the job id without terminal control characters", async () => {
    reply({ created: false, updated: false, job: { ...stored, id: "job-1\u001b[2J" } });

    await add([...keyed, "--name", "second"]);

    expect(warnings()).toContain("existing automation job-1: --name.");
    expect(warnings()).not.toContain("\u001b[2J");
  });

  it("stays quiet when the job is new", async () => {
    reply({ created: true, job: stored });

    await add([...keyed, "--name", "second"]);

    expect(defaultRuntime.error).not.toHaveBeenCalled();
  });
});
