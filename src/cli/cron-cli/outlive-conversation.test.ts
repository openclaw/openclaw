import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CronJob } from "../../cron/types.js";
import { defaultRuntime } from "../../runtime.js";

const callGatewayFromCli = vi.hoisted(() => vi.fn());
vi.mock("../gateway-rpc.js", async () => {
  const actual = await vi.importActual<typeof import("../gateway-rpc.js")>("../gateway-rpc.js");
  return { ...actual, callGatewayFromCli };
});
const { registerCronAddCommand } = await import("./register.cron-add.js");
const { registerCronEditCommand } = await import("./register.cron-edit.js");
const { printCronShow } = await import("./shared.js");

async function run(args: readonly string[]) {
  const program = new Command().exitOverride();
  registerCronAddCommand(program);
  registerCronEditCommand(program);
  await program.parseAsync([...args], { from: "user" });
}
const add = ["add", "--name", "fixture", "--agent", "main", "--every", "1m", "--message", "hello"];

beforeEach(() => {
  callGatewayFromCli.mockReset().mockResolvedValue({ ok: true });
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it("sends --outlive-conversation as outliveConversation on add, and nothing without it", async () => {
  await run([...add, "--outlive-conversation"]);
  expect(callGatewayFromCli).toHaveBeenCalledWith(
    "cron.add",
    expect.anything(),
    expect.objectContaining({ outliveConversation: true }),
  );
  callGatewayFromCli.mockClear();
  await run(add);
  expect(callGatewayFromCli.mock.calls[0]?.[2]).not.toHaveProperty("outliveConversation");
});

it.each([
  [["--outlive-conversation"], { outliveConversation: true }],
  [["--no-outlive-conversation"], { outliveConversation: false }],
])("patches %j on edit", async (args, patch) => {
  await run(["edit", "job-1", ...args]);
  expect(callGatewayFromCli).toHaveBeenCalledWith("cron.update", expect.anything(), {
    id: "job-1",
    patch,
  });
});

it("shows the opt-in in the automation detail", () => {
  const logs: string[] = [];
  const job: CronJob = {
    id: "job-1",
    name: "fixture",
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "main",
    wakeMode: "next-heartbeat",
    payload: { kind: "systemEvent", text: "hello" },
    outliveConversation: true,
    state: {},
  };
  printCronShow(job, { log: (line) => logs.push(String(line)), error: () => {}, exit: () => {} });
  expect(logs).toContain("outlive conversation: yes");
});
