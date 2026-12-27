import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { TelegramUserbotDriver } from "./userbot-driver.runtime.js";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn,
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  spawn.mockReset();
});

function launch() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: vi.fn(),
  });
  spawn.mockReturnValue(child);
  const starting = TelegramUserbotDriver.start({
    chatId: "-1001",
    driverEnv: {},
    role: "primary",
    userDriverPath: "user-driver.py",
    leaseHealth: { assertHealthy() {}, whenUnhealthy: new Promise<Error>(() => {}) },
    onUpdate() {},
  });
  return { child, starting };
}

it("uses the configured budget for both Python startup and the parent ready timer", async () => {
  vi.stubEnv("OPENCLAW_TIMEOUTS", '{"plugin.qa-lab.telegram.userbot.ready":140000}');
  vi.useFakeTimers();
  const { child, starting } = launch();
  const failed = expect(starting).rejects.toThrow("did not become ready within 140000ms");
  expect(spawn).toHaveBeenCalledWith(
    "python3",
    expect.arrayContaining(["--timeout-ms", "140000"]),
    expect.anything(),
  );
  await vi.advanceTimersByTimeAsync(139_999);
  expect(child.stdin.writableEnded).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(child.stdin.writableEnded).toBe(true);
  Object.assign(child, { exitCode: 0 });
  child.emit("exit", 0, null);
  await failed;
});

it("allows each configured exit wait but still requires confirmation after killing", async () => {
  vi.stubEnv(
    "OPENCLAW_TIMEOUTS",
    JSON.stringify({
      "plugin.qa-lab.telegram.userbot.close": 7_500,
      "plugin.qa-lab.telegram.userbot.terminate": 1_200,
      "plugin.qa-lab.telegram.userbot.kill": 3_000,
    }),
  );
  vi.useFakeTimers();
  const { child, starting } = launch();
  child.stdout.write('{"type":"ready","chatId":-1001,"user":{"id":100}}\n');
  const driver = await starting;
  const closed = driver.close();
  let ended = false;
  const failed = expect(closed)
    .rejects.toThrow("process exit is unconfirmed")
    .then(() => {
      ended = true;
    });
  await vi.advanceTimersByTimeAsync(7_499);
  expect(child.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
  await vi.advanceTimersByTimeAsync(1_199);
  expect(child.kill).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
  await vi.advanceTimersByTimeAsync(2_999);
  expect(ended).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await failed;
});
