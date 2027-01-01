import type { SpawnSyncOptions } from "node:child_process";
import nodeProcess from "node:process";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const originalArgs = nodeProcess.argv;
const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawnSync: spawn }));
vi.mock("node:net", () => ({
  default: {
    connect: (_: unknown, ready: () => void) => {
      queueMicrotask(ready);
      return { on() {}, end() {} };
    },
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  nodeProcess.argv = originalArgs;
  vi.unstubAllEnvs();
  vi.resetModules();
});

function pairing(
  destination: "direct" | "success" | "offline" | "noIntro" | "typeError" | "rawOutput" | "qrError",
  userTemp = "/var/folders/test/T/",
) {
  vi.stubEnv("IOS_SIM", undefined);
  vi.stubEnv("MOBILEBUILDMCP_SOCKET", undefined);
  nodeProcess.argv = ["node", "pair", "--app", "."];
  vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("pair failed");
  });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const taps: string[] = [];
  const button = (label: string, ref = label) => ({
    role: "button",
    label,
    ref,
    actions: ["tap"],
    state: { enabled: true },
  });
  const ok = (stdout = "") => ({ status: 0, stdout });
  const uiTmpDirs = new Set<string | undefined>();
  spawn.mockImplementation((command: string, args: string[], opts?: SpawnSyncOptions) => {
    if (command === "/usr/bin/getconf") {
      return ok(`${userTemp}\n`);
    }
    if (command === "node") {
      if (args.includes("qr") && destination === "qrError") {
        return {
          status: 1,
          stdout: "private-fixture",
          stderr:
            'Pairing setup requires gateway.auth.mode "token" or "password"; current mode is "none".',
        };
      }
      return ok(args.includes("qr") ? "private-fixture" : "19031");
    }
    if (command === "xcrun" && args[1] === "create") {
      return ok("sim");
    }
    if (command !== "mobilebuildmcp" || args[0] !== "ui-automation") {
      return ok();
    }
    uiTmpDirs.add((opts?.env ?? process.env).TMPDIR);
    if (args[1] === "wait-for-ui" && destination === "rawOutput") {
      return { status: 1, stderr: JSON.stringify({ data: { capture: "private-screen" } }) };
    }
    if (args[1] === "type-text" && destination === "typeError") {
      return {
        status: 1,
        stderr: `Error: Cannot type ${args[args.indexOf("--text") + 1]}\nprivate-screen`,
      };
    }
    if (args[1] === "tap") {
      const ref = args[args.indexOf("--element-ref") + 1];
      if (!ref) {
        throw new Error("missing tap target");
      }
      taps.push(ref);
    }
    if (args[1] !== "wait-for-ui" && args[1] !== "snapshot-ui") {
      return ok();
    }
    const connected = taps.includes("staged") && destination !== "offline";
    const success = connected && destination === "success" && !taps.includes("Go to Chat");
    const elements: {
      role: string;
      label?: string;
      ref?: string;
      identifier?: string;
      state?: { enabled: boolean; visible?: boolean };
      actions?: string[];
    }[] = [
      button("Connect", "background"),
      {
        role: "text-field",
        identifier: "chat-message-input",
        state: { enabled: connected, visible: true },
        actions: connected ? ["typeText"] : [],
      },
    ];
    if (!taps.includes("Continue")) {
      if (destination !== "noIntro") {
        elements.push(button("Continue"));
      }
    } else if (!taps.includes("Connect Manually")) {
      elements.push(button("Connect Manually"));
    } else if (!taps.includes("Apply")) {
      if (args.includes("minimal")) {
        return ok("code|typeText|text-field|Enter setup code||\nApply|tap|button|Apply||");
      }
      elements.push(button("Apply"));
    } else if (!taps.includes("staged")) {
      elements.push(
        { role: "other", label: "Setup Link" },
        button("Connect", "staged"),
        button("Use Manual Setup"),
      );
    } else if (success) {
      elements.push(button("Go to Chat"));
    }
    const matches = elements.filter(
      (e) => "label" in e && e.label === args[args.indexOf("--label") + 1],
    );
    if (args[1] === "wait-for-ui" && matches.length !== 1) {
      return {
        status: 1,
        stdout: JSON.stringify({
          didError: true,
          error: "Daemon auto-start failed: connect EINVAL",
          data: { capture: "private-screen" },
        }),
      };
    }
    return ok(JSON.stringify({ data: { capture: { elements }, waitMatch: { matches } } }));
  });
  return { taps, log, error, uiTmpDirs, run: () => import("../../scripts/ios-sim-pair.mts") };
}

it.each(["direct", "success"] as const)(
  "confirms the staged endpoint and opens chat via %s",
  async (destination) => {
    const pair = pairing(destination);
    await pair.run();
    expect(pair.taps).toEqual([
      "Continue",
      "Connect Manually",
      "Apply",
      "staged",
      ...(destination === "success" ? ["Go to Chat"] : []),
    ]);
    expect(pair.log).toHaveBeenLastCalledWith("sim");
  },
);

it.each([
  ["/tmp/short", "/tmp/short"],
  [`/tmp/${"é".repeat(40)}`, "/var/folders/test/T/"],
])("keeps the daemon socket within the macOS byte limit for %s", async (tmpdir, expected) => {
  vi.stubEnv("TMPDIR", tmpdir);
  vi.stubEnv("TEMP", tmpdir);
  const pair = pairing("direct");
  await pair.run();
  expect([...pair.uiTmpDirs]).toEqual([expected]);
  expect(process.env.TMPDIR).toBe(tmpdir);
});

it("fails instead of accepting a disabled composer behind onboarding", async () => {
  const pair = pairing("offline");
  let now = 0;
  vi.spyOn(Date, "now").mockImplementation(() => (now += 30000));
  await expect(pair.run()).rejects.toThrow("pair failed");
  expect(pair.error).toHaveBeenCalledWith(expect.stringContaining("chat-message-input"));
  expect(pair.taps.at(-1)).toBe("staged");
  expect(pair.log).not.toHaveBeenCalled();
});

it("reports the step and daemon error without echoing UI output and deletes its simulator", async () => {
  vi.stubEnv("TMPDIR", `/tmp/${"a".repeat(90)}`);
  vi.stubEnv("TEMP", process.env.TMPDIR);
  const pair = pairing("noIntro");
  await expect(pair.run()).rejects.toThrow("pair failed");
  expect(pair.error).toHaveBeenCalledWith(
    'ios:sim:pair: mobilebuildmcp ui-automation wait-for-ui failed at Continue: Daemon auto-start failed: connect EINVAL\nTry: TMPDIR="$(/usr/bin/getconf DARWIN_USER_TEMP_DIR)" mobilebuildmcp daemon start',
  );
  expect(spawn).toHaveBeenCalledWith("xcrun", ["simctl", "delete", "sim"]);
});

it("redacts the setup code from a tool error", async () => {
  const pair = pairing("typeError");
  await expect(pair.run()).rejects.toThrow("pair failed");
  expect(pair.error).toHaveBeenCalledWith(
    "ios:sim:pair: mobilebuildmcp ui-automation type-text failed at Enter setup code: Cannot type [redacted]",
  );
});

it("keeps an unrecognized one-line snapshot out of the failed step", async () => {
  const pair = pairing("rawOutput");
  await expect(pair.run()).rejects.toThrow("pair failed");
  expect(pair.error).toHaveBeenCalledWith(
    "ios:sim:pair: mobilebuildmcp ui-automation wait-for-ui failed at Continue: exit 1",
  );
});

it.each(["", `/tmp/${"a".repeat(90)}`])(
  "stops before pairing when the macOS temporary directory is unusable: %s",
  async (dir) => {
    vi.stubEnv("TMPDIR", `/tmp/${"a".repeat(90)}`);
    vi.stubEnv("TEMP", process.env.TMPDIR);
    const pair = pairing("direct", dir);
    await expect(pair.run()).rejects.toThrow("short private temporary directory");
    expect(pair.uiTmpDirs.size).toBe(0);
  },
);

it("preserves the QR command's plain auth diagnostic without its stdout", async () => {
  const pair = pairing("qrError");
  await expect(pair.run()).rejects.toThrow("pair failed");
  expect(pair.error).toHaveBeenCalledWith(
    'ios:sim:pair: node openclaw.mjs --profile failed at setup code: Pairing setup requires gateway.auth.mode "token" or "password"; current mode is "none".',
  );
});

it("sets up the behavior profile without looking up a daemon directory", async () => {
  const dir = tempDirs.make(`ios-behavior-${"a".repeat(70)}-`);
  vi.stubEnv("TMPDIR", dir);
  vi.stubEnv("TEMP", dir);
  vi.stubEnv("MOBILEBUILDMCP_SOCKET", undefined);
  nodeProcess.argv = ["node", "behavior", "--setup"];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
  spawn.mockReset().mockReturnValue({ status: 0, stdout: "" });
  await expect(import("../../scripts/ios-behavior.mts")).rejects.toThrow("exit 0");
  expect(spawn).toHaveBeenCalledExactlyOnceWith(
    "node",
    ["openclaw.mjs", "--profile", "ios-ux", "config", "set", "--batch-file", expect.any(String)],
    expect.anything(),
  );
});
