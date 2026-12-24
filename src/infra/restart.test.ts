import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestLaunchAgentPlist } from "../daemon/launchd-install.test-support.js";
import { decodeLaunchAgentPlistFixture } from "../daemon/launchd-plist.test-support.js";
import {
  isGatewayWorkAdmissionClosed,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import { captureFullEnv, withEnv } from "../test-utils/env.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { hasPendingGatewayRestart } from "./restart-pending.js";

const spawnSyncMock = vi.hoisted(() => vi.fn());
const spawnMock = vi.hoisted(() => vi.fn());

type SpawnOptions = { input?: string };

const launchdArgs = ["/usr/bin/node", "/state/git-install/openclaw-launcher.mjs", "gateway"];
const launchdLabel = "ai.openclaw.gateway";
const launchdPath = `/Users/test/Library/LaunchAgents/${launchdLabel}.plist`;
function convertLaunchdFixture(
  args: string[],
  input?: string,
  environment?: Record<string, string>,
) {
  const plist =
    args.at(-1) === launchdPath
      ? createTestLaunchAgentPlist({
          label: launchdLabel,
          programArguments: launchdArgs,
          environment,
        })
      : (input ?? "");
  return { status: 0, ...decodeLaunchAgentPlistFixture(plist, args[1]) };
}
function launchdPrint(args = launchdArgs, ...environment: string[]) {
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;
  return {
    status: 0,
    stdout: [
      `gui/${uid}/ai.openclaw.gateway = {`,
      `\tpath = ${launchdPath}`,
      `\tprogram = ${args[0]}`,
      "\targuments = {",
      ...args.map((arg) => `\t\t${arg}`),
      "\t}",
      "\tenvironment = {",
      "\t\tXPC_SERVICE_NAME => ai.openclaw.gateway",
      "\t\tOSLogRateLimit => 64",
      ...environment,
      "\t}",
      "}",
    ].join("\n"),
  };
}

vi.mock("node:child_process", async () => {
  const { mockNodeBuiltinModule } = await import("openclaw/plugin-sdk/test-node-mocks");
  return mockNodeBuiltinModule(
    () => vi.importActual<typeof import("node:child_process")>("node:child_process"),
    {
      spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
      spawn: (...args: unknown[]) => spawnMock(...args),
    } as Partial<typeof import("node:child_process")>,
  );
});

// mock-isolation: Keep restart path resolution in the synthetic test state directory.
vi.mock("../config/paths.js", () => ({
  resolveGatewayPort: () => 18789,
  resolveStateDir: (env: NodeJS.ProcessEnv = process.env) =>
    env.OPENCLAW_STATE_DIR ?? "/tmp/openclaw-state",
}));

const {
  consumeGatewayRestartAuthorization,
  normalizeGatewayRestartDelayMs,
  requestGatewayRestartWithSignalAdmission,
  resetGatewayRestartStateForInProcessRestart,
  scheduleGatewayRestart,
  triggerOpenClawRestart,
} = await import("./restart.js");
const { scheduleSafeGatewayRestart } = await import("./restart-coordinator.js");

const envSnapshot = captureFullEnv();

beforeEach(() => {
  spawnSyncMock.mockReset();
  spawnMock
    .mockReset()
    .mockImplementation(() => Object.assign(new EventEmitter(), { pid: 12345, unref: vi.fn() }));
});

afterEach(() => {
  resetGatewayRestartStateForInProcessRestart();
  resetGatewayWorkAdmission();
  vi.useRealTimers();
  envSnapshot.restore();
  vi.restoreAllMocks();
});

it.each([0, 37])("handles launchctl bootstrap status %s", (bootstrapStatus) => {
  mockProcessPlatform("darwin");
  withEnv(
    { VITEST: undefined, NODE_ENV: undefined, HOME: "/Users/test", OPENCLAW_PROFILE: "default" },
    () => {
      const failure = { status: 1, stdout: "" };
      spawnSyncMock.mockImplementation((command: string, args: string[], opts: SpawnOptions) => {
        if (command === "/usr/bin/plutil") {
          return convertLaunchdFixture(args, opts.input);
        }
        if (command === "launchctl" && args[0] === "print") {
          return launchdPrint();
        }
        if (command === "launchctl") {
          if (args[0] === "bootstrap") {
            return { status: bootstrapStatus };
          }
          if (args[0] === "kickstart" && args[1] !== "-k" && bootstrapStatus === 37) {
            return { status: 0, stdout: "" };
          }
        }
        return failure;
      });
      const uid = typeof process.getuid === "function" ? process.getuid() : 501;
      expect(triggerOpenClawRestart()).toEqual({ ok: true, method: "launchctl" });
      expect(
        spawnSyncMock.mock.calls
          .filter(([command, args]) => command === "launchctl" && args[0] !== "print")
          .map(([command, args]) => `${command} ${args.join(" ")}`),
      ).toEqual([
        `launchctl kickstart -k gui/${uid}/ai.openclaw.gateway`,
        `launchctl bootstrap gui/${uid} /Users/test/Library/LaunchAgents/ai.openclaw.gateway.plist`,
        ...(bootstrapStatus === 37 ? [`launchctl kickstart gui/${uid}/ai.openclaw.gateway`] : []),
      ]);
    },
  );
});

it.each(["matching", "staged arguments", "staged port", "duplicate key", "spaced key"] as const)(
  "uses the %s launchd definition for a Gateway's own restart",
  (definition) => {
    mockProcessPlatform("darwin");
    const notes = '{\n\t"group": {\n\t\t"enabled": true\n\t}\n\n}\n';
    const mapping =
      "mapping = {\n\t\tCOLOR => blue\n\t\tBuild mode => debug\n\t\tBuild mode => release\n}";
    withEnv(
      { VITEST: undefined, NODE_ENV: undefined, HOME: "/Users/test", OPENCLAW_PROFILE: "default" },
      () => {
        spawnSyncMock.mockImplementation((command: string, args: string[], opts: SpawnOptions) => {
          if (command === "/usr/bin/plutil") {
            return convertLaunchdFixture(args, opts.input, {
              "app.notes": notes,
              1: mapping,
              ...(definition === "spaced key" ? { "APP MODE": "production" } : {}),
              OPENCLAW_GATEWAY_PORT: definition === "staged port" ? "18882" : "18881",
            });
          }
          if (command === "launchctl" && args[0] === "print") {
            return launchdPrint(
              definition === "staged arguments"
                ? ["/usr/bin/node", "/checkout/dist/index.js", "gateway"]
                : launchdArgs,
              "\t\tOPENCLAW_GATEWAY_PORT => 18881",
              ...(definition === "duplicate key" ? ["\t\tOPENCLAW_GATEWAY_PORT => 18881"] : []),
              `\t\tapp.notes => ${notes}`,
              `\t\t1 => ${mapping}`,
              ...(definition === "spaced key" ? ["\t\tAPP MODE => production"] : []),
            );
          }
          return { status: 0, stdout: "" };
        });

        expect(triggerOpenClawRestart()).toEqual({ ok: true, method: "launchctl" });

        const kickstarts = spawnSyncMock.mock.calls.filter(
          ([command, args]) => command === "launchctl" && args[0] === "kickstart",
        );
        if (definition === "staged arguments" || definition === "staged port") {
          expect(kickstarts).toEqual([]);
          expect(spawnMock).toHaveBeenCalledWith(
            "/bin/sh",
            expect.arrayContaining([
              expect.stringContaining('launchctl bootout "$service_target"'),
              "openclaw-launchd-restart-handoff",
            ]),
            expect.objectContaining({ detached: true, stdio: "ignore" }),
          );
        } else {
          expect(kickstarts).toHaveLength(1);
          expect(spawnMock).not.toHaveBeenCalled();
        }
      },
    );
  },
);

it("rejects restart without signaling an embedded host that has no restart handler", () => {
  mockProcessPlatform("linux");
  const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
  const listeners = process.listeners("SIGUSR2");
  process.removeAllListeners("SIGUSR2");
  resetGatewayRestartStateForInProcessRestart();
  resetGatewayWorkAdmission();
  try {
    const result = requestGatewayRestartWithSignalAdmission("embedded-host");
    expect(result).toEqual({ status: "failed" });
    expect(killSpy).not.toHaveBeenCalled();
    expect(consumeGatewayRestartAuthorization()).toBe(false);
    expect(isGatewayWorkAdmissionClosed()).toBe(false);
  } finally {
    for (const listener of listeners) {
      process.on("SIGUSR2", listener);
    }
  }
});

it("uses the default delay when the requested delay is NaN", () => {
  expect(normalizeGatewayRestartDelayMs(Number.NaN)).toBe(2000);
});

it("does not emit an overflow-sized restart before its effective 60-second delay", async () => {
  vi.useFakeTimers();
  const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
  const restart = scheduleGatewayRestart({ delayMs: 2_147_153_648 });
  expect(restart.delayMs).toBe(60_000);
  await vi.advanceTimersByTimeAsync(59_999);
  expect(killSpy).not.toHaveBeenCalled();
});

it("carries the update ID when an update coalesces into a scheduled restart", async () => {
  vi.useFakeTimers();
  const updateRunId = "f26dc4be-a0cb-43f9-a051-c33cab975ac4";
  const emitRestart = vi.fn(() => ({ status: "failed" as const }));
  scheduleGatewayRestart({ delayMs: 1_000, reason: "config.patch", emitHooks: { emitRestart } });
  scheduleGatewayRestart({
    delayMs: 0,
    reason: "update.run",
    updateRunId,
    emitHooks: { emitRestart },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(emitRestart).toHaveBeenCalledExactlyOnceWith(
    "update.run",
    expect.objectContaining({ updateRunId }),
  );
});

it.each([500, 1500])(
  "does not guess the update ID when two runs coalesce at %i ms",
  async (delayMs) => {
    vi.useFakeTimers();
    const emitRestart = vi.fn(() => ({ status: "failed" as const }));
    const first = scheduleGatewayRestart({
      delayMs: 1000,
      reason: "update.run",
      updateRunId: "f26dc4be-a0cb-43f9-a051-c33cab975ac4",
      emitHooks: { emitRestart },
    });
    const second = scheduleGatewayRestart({
      delayMs,
      reason: "update.auto",
      updateRunId: "a9458928-40de-4a4b-beca-da9949de1cf8",
      emitHooks: { emitRestart },
    });
    await vi.advanceTimersByTimeAsync(Math.min(first.delayMs, second.delayMs));
    expect(emitRestart).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.not.objectContaining({ updateRunId: expect.any(String) }),
    );
  },
);

it.each([
  { path: "openclaw update", reason: "update.run", delayMs: 2_000, notes: 1 },
  { path: "openclaw update, due first", reason: "update.run", delayMs: 0, notes: 1 },
  { path: "openclaw update --tag", reason: "update.run", safe: true, notes: 1 },
  { path: "an automatic update", reason: "update.auto", delayMs: 2_000, notes: 1 },
  { path: "config.patch, which saved its own note", reason: "config.patch", delayMs: 0, notes: 0 },
])("sends the waiting /restart note $notes time(s) after $path", async (request) => {
  vi.useFakeTimers();
  const beforeEmit = vi.fn(async () => {});
  const emitRestart = vi.fn(() => ({ status: "failed" as const }));
  scheduleGatewayRestart({
    delayMs: 1_000,
    reason: "/restart",
    sessionKey: "agent:main:asking-chat",
    emitHooks: { beforeEmit, emitRestart },
  });
  if (request.safe) {
    scheduleSafeGatewayRestart({ reason: request.reason });
  } else {
    scheduleGatewayRestart({ delayMs: request.delayMs, reason: request.reason });
  }
  await vi.advanceTimersByTimeAsync(3_000);
  expect(beforeEmit).toHaveBeenCalledTimes(request.notes);
});

it("sends only the note of an update from the same chat that has its own", async () => {
  vi.useFakeTimers();
  const waiting = vi.fn(async () => {});
  const own = vi.fn(async () => {});
  const emitRestart = vi.fn(() => ({ status: "failed" as const }));
  const sessionKey = "agent:main:asking-chat";
  scheduleGatewayRestart({
    delayMs: 1_000,
    reason: "/restart",
    sessionKey,
    emitHooks: { beforeEmit: waiting, emitRestart },
  });
  scheduleGatewayRestart({
    delayMs: 0,
    reason: "update.run",
    sessionKey,
    emitHooks: { beforeEmit: own, emitRestart },
  });
  await vi.advanceTimersByTimeAsync(3_000);
  expect(own).toHaveBeenCalledOnce();
  expect(waiting).not.toHaveBeenCalled();
});

it("retires live recovery after a scheduled custom emission fails", async () => {
  vi.useFakeTimers();
  const afterEmitFailed = vi.fn();
  const scheduled = scheduleGatewayRestart({
    delayMs: 0,
    emitHooks: {
      emitRestart: () => ({ status: "failed" }),
      afterEmitFailed,
    },
  });
  expect(hasPendingGatewayRestart()).toBe(true);
  await vi.advanceTimersByTimeAsync(scheduled.delayMs);
  expect(afterEmitFailed).toHaveBeenCalledOnce();
  expect(hasPendingGatewayRestart()).toBe(false);
  expect(isGatewayWorkAdmissionClosed()).toBe(false);
});
