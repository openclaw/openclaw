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
  RestartSteps: "0",
  RestartMode: "normal",
  KillMode: "mixed",
  KillSignal: "15",
  RestartKillSignal: "15",
  SendSIGHUP: "no",
  RemainAfterExit: "no",
  ExitType: "main",
  StartLimitBurst: "10",
  StartLimitIntervalUSec: "5min",
  JobTimeoutUSec: "infinity",
  JobRunningTimeoutUSec: "infinity",
  BoundBy: "",
  ConsistsOf: "",
  RequiredBy: "",
  RequisiteOf: "",
  PropagatesStopTo: "",
  DropInPaths: "",
  Requires: "app.slice basic.target",
  Wants: "network-online.target",
  Requisite: "",
  BindsTo: "",
  Upholds: "",
  OnSuccess: "",
  OnFailure: "",
  SuccessAction: "none",
  FailureAction: "none",
};
const reply = (properties: Record<string, string>) => ({
  status: 0,
  stdout: Object.entries(properties)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n"),
});

function exit(code: number) {
  const before = process.listeners("exit");
  restartSystemdUserUnitOnCleanExit(750);
  const added = process.listeners("exit").filter((listener) => !before.includes(listener));
  expect(spawnSync).not.toHaveBeenCalled();
  for (const listener of added) {
    process.removeListener("exit", listener);
    listener(code);
  }
}

const restartCalls = () => spawnSync.mock.calls.filter(([, args]) => args.includes("try-restart"));

const sigterm = () => process.listeners("SIGTERM");

describe("restartSystemdUserUnitOnCleanExit", () => {
  let sigtermListeners: ReturnType<typeof sigterm>;
  beforeEach(() => {
    vi.spyOn(process, "uptime").mockReturnValue(300);
    sigtermListeners = sigterm();
    readFileSync.mockReset().mockReturnValue(userCgroup(`${UNIT}/gateway`));
    spawnSync.mockReset().mockReturnValue(reply(generated));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const listener of sigterm()) {
      if (!sigtermListeners.includes(listener)) {
        process.removeListener("SIGTERM", listener);
      }
    }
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
          "--property=MainPID,Restart,RestartUSec,RestartPreventExitStatus,RestartSteps,RestartMode,KillMode,KillSignal,RestartKillSignal,SendSIGHUP,RemainAfterExit,ExitType,ExecStop,ExecStopPost,BoundBy,ConsistsOf,RequiredBy,RequisiteOf,PropagatesStopTo,DropInPaths,Requires,Wants,Requisite,BindsTo,Upholds,OnSuccess,OnFailure,SuccessAction,FailureAction,StartLimitBurst,StartLimitIntervalUSec,JobTimeoutUSec,JobRunningTimeoutUSec",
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
      expect(call[2]).toMatchObject({ timeout: 750, killSignal: "SIGKILL" });
    }
  });

  it("keeps handling SIGTERM from the restart job until the process is gone", () => {
    const during: number[] = [];
    spawnSync.mockImplementation(() => {
      during.push(process.listenerCount("SIGTERM"));
      return reply(generated);
    });
    exit(0);
    const handled = sigtermListeners.length + 1;
    expect(during).toEqual([handled, handled]);
    expect(process.listenerCount("SIGTERM")).toBe(handled);
  });

  it("does nothing on a failed exit", () => {
    exit(1);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it.each([
    ["has no burst limit", { StartLimitBurst: "0", StartLimitIntervalUSec: "1h" }],
    ["has no limit window", { StartLimitIntervalUSec: "0" }],
  ])("restarts right away when the unit %s", (_name, override) => {
    spawnSync.mockReturnValue(reply({ ...generated, ...override }));
    exit(0);
    expect(restartCalls()).toHaveLength(1);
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
    ["backs off in steps", { RestartSteps: "5" }],
    ["restarts directly", { RestartMode: "direct" }],
    ["stops with another signal", { KillSignal: "2" }],
    ["restarts with SIGKILL", { RestartKillSignal: "9" }],
    ["also sends SIGHUP", { SendSIGHUP: "yes" }],
    ["stays active after exit", { RemainAfterExit: "yes" }],
    ["waits for its whole cgroup to exit", { ExitType: "cgroup" }],
    ["runs a hook after it stops", { ExecStopPost: "{ path=/bin/true ; argv[]=/bin/true }" }],
    ["runs a stop hook", { ExecStop: "{ path=/bin/true ; argv[]=/bin/true ; ignore_errors=no }" }],
    ["has a unit bound to it", { BoundBy: "openclaw-companion.service" }],
    ["has a unit that is part of it", { ConsistsOf: "openclaw-companion.service" }],
    ["has a unit that requires it", { RequiredBy: "openclaw-companion.service" }],
    ["has a unit that needs it active", { RequisiteOf: "openclaw-companion.service" }],
    ["passes its stop on to a unit", { PropagatesStopTo: "openclaw-companion.service" }],
    ["signals its whole control group", { KillMode: "control-group" }],
    ["starts a unit on success", { OnSuccess: "cleanup.service" }],
    ["starts a unit on failure", { OnFailure: "report.service" }],
    ["has a success action", { SuccessAction: "exit" }],
    ["has a failure action", { FailureAction: "reboot" }],
    ["has a drop-in", { DropInPaths: "/home/u/.config/systemd/user/x.service.d/a.conf" }],
    ["requires a custom unit", { Requires: "app.slice basic.target prepare.service" }],
    ["wants a custom unit", { Wants: "network-online.target prepare.service" }],
    ["is bound to another unit", { BindsTo: "prepare.service" }],
    ["has a job deadline", { JobTimeoutUSec: "5s" }],
    ["has a running job deadline", { JobRunningTimeoutUSec: "5s" }],
    ["does not report a job deadline", { JobTimeoutUSec: "" }],
    ["may still be inside its start limit window", { StartLimitIntervalUSec: "5min 1s" }],
    ["never closes its start limit window", { StartLimitIntervalUSec: "infinity" }],
    ["does not report its start limit", { StartLimitIntervalUSec: "" }],
  ])("leaves the unit alone when it %s", (_name, override) => {
    spawnSync.mockReturnValue(reply({ ...generated, ...override }));
    exit(0);
    expect(spawnSync).toHaveBeenCalledOnce();
    expect(restartCalls()).toHaveLength(0);
  });

  it("accepts a manager too old to know stepped backoff or restart modes", () => {
    const { RestartSteps: _steps, RestartMode: _mode, ExitType: _type, ...older } = generated;
    spawnSync.mockReturnValue(reply(older));
    exit(0);
    expect(restartCalls()).toHaveLength(1);
  });

  it.each(["KillSignal", "RestartKillSignal", "SendSIGHUP", "RemainAfterExit"])(
    "leaves the unit alone when %s is not reported",
    (property) => {
      spawnSync.mockReturnValue(
        reply(Object.fromEntries(Object.entries(generated).filter(([key]) => key !== property))),
      );
      exit(0);
      expect(restartCalls()).toHaveLength(0);
    },
  );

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
