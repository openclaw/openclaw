import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restartSystemdUserUnitOnCleanExit } from "./systemd-restart-on-exit.js";

const { readFileSync, spawnSync } = vi.hoisted(() => ({
  readFileSync: vi.fn(),
  spawnSync: vi.fn(),
}));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  readFileSync,
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawnSync,
}));

const userCgroup = (leaf: string) =>
  `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${leaf}\n`;
const UNIT = "openclaw-gateway.service";
const generated = {
  MainPID: String(process.pid),
  Restart: "always",
  RestartUSec: "5s",
  RestartPreventExitStatus: "78",
};
const reply = (properties: Record<string, string>) => ({
  status: 0,
  stdout: Object.entries(properties)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n"),
});

function exit(code: number) {
  const before = process.listeners("exit");
  restartSystemdUserUnitOnCleanExit();
  const added = process.listeners("exit").filter((listener) => !before.includes(listener));
  expect(spawnSync).not.toHaveBeenCalled();
  for (const listener of added) {
    process.removeListener("exit", listener);
    listener(code);
  }
}

const restartCalls = () => spawnSync.mock.calls.filter(([, args]) => args.includes("try-restart"));

describe("restartSystemdUserUnitOnCleanExit", () => {
  let sigtermListeners: number;
  beforeEach(() => {
    sigtermListeners = process.listenerCount("SIGTERM");
    readFileSync.mockReset().mockReturnValue(userCgroup(`${UNIT}/gateway`));
    spawnSync.mockReset().mockReturnValue(reply(generated));
  });
  afterEach(() => {
    expect(process.listenerCount("SIGTERM")).toBe(sigtermListeners);
  });

  it("try-restarts its own user unit without waiting or replacing a pending stop", () => {
    exit(0);
    expect(spawnSync.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      [
        "systemctl",
        [
          "--user",
          "--no-ask-password",
          "show",
          "--property=MainPID,Restart,RestartUSec,RestartPreventExitStatus",
          "--",
          UNIT,
        ],
      ],
      [
        "systemctl",
        ["--user", "--no-ask-password", "--no-block", "--job-mode=fail", "try-restart", "--", UNIT],
      ],
    ]);
    for (const call of spawnSync.mock.calls) {
      expect(call[2]).toMatchObject({ timeout: 500, killSignal: "SIGKILL" });
    }
  });

  it("keeps a SIGTERM listener only while systemctl runs", () => {
    const during: number[] = [];
    spawnSync.mockImplementation(() => {
      during.push(process.listenerCount("SIGTERM"));
      return reply(generated);
    });
    exit(0);
    expect(during).toEqual([sigtermListeners + 1, sigtermListeners + 1]);
  });

  it("does nothing on a failed exit", () => {
    exit(1);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it.each([
    ["a system unit", `0::/system.slice/${UNIT}\n`],
    ["a scope", userCgroup("session.scope")],
    ["no service", "0::/\n"],
  ])("does not query %s", (_name, membership) => {
    readFileSync.mockReturnValue(membership);
    exit(0);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it.each([
    ["is not the unit's main process", { MainPID: "1" }],
    ["does not always restart", { Restart: "on-failure" }],
    ["has its own shorter delay", { RestartUSec: "100ms" }],
    ["has its own longer delay", { RestartUSec: "20s" }],
    ["has an unreadable delay", { RestartUSec: "" }],
    ["prevents restart after success", { RestartPreventExitStatus: "78 0" }],
  ])("leaves the unit alone when it %s", (_name, override) => {
    spawnSync.mockReturnValue(reply({ ...generated, ...override }));
    exit(0);
    expect(spawnSync).toHaveBeenCalledOnce();
    expect(restartCalls()).toHaveLength(0);
  });

  it.each([
    ["refuses", { status: 1, stdout: "" }],
    ["times out", { status: null, stdout: "", error: new Error("ETIMEDOUT") }],
  ])("leaves the restart to systemd when systemctl %s", (_name, result) => {
    spawnSync.mockReturnValue(result);
    exit(0);
    expect(restartCalls()).toHaveLength(0);
  });

  it.each(["cgroup read", "systemctl spawn"])(
    "does not fail the exit when the %s throws",
    (step) => {
      const failing = step === "cgroup read" ? readFileSync : spawnSync;
      failing.mockImplementation(() => {
        throw new Error("unavailable");
      });
      expect(() => exit(0)).not.toThrow();
    },
  );
});
