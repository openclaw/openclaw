import nodeProcess from "node:process";
import { afterEach, expect, it, vi } from "vitest";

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

function pairing(destination: "direct" | "success" | "offline" | "noIntro") {
  vi.stubEnv("IOS_SIM", undefined);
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
  spawn.mockImplementation((command: string, args: string[]) => {
    if (command === "node") {
      return ok(args.includes("qr") ? "private-fixture" : "19031");
    }
    if (command === "xcrun" && args[1] === "create") {
      return ok("sim");
    }
    if (command !== "mobilebuildmcp" || args[0] !== "ui-automation") {
      return ok();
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
      return { status: 1, stderr: "private-fixture" };
    }
    return ok(JSON.stringify({ data: { capture: { elements }, waitMatch: { matches } } }));
  });
  return { taps, log, error, run: () => import("../../scripts/ios-sim-pair.mts") };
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

it("fails instead of accepting a disabled composer behind onboarding", async () => {
  const pair = pairing("offline");
  let now = 0;
  vi.spyOn(Date, "now").mockImplementation(() => (now += 30000));
  await expect(pair.run()).rejects.toThrow("pair failed");
  expect(pair.error).toHaveBeenCalledWith(expect.stringContaining("chat-message-input"));
  expect(pair.taps.at(-1)).toBe("staged");
  expect(pair.log).not.toHaveBeenCalled();
});

it("names the failed step without echoing UI output and deletes its own simulator", async () => {
  const pair = pairing("noIntro");
  await expect(pair.run()).rejects.toThrow("pair failed");
  expect(pair.error).toHaveBeenCalledWith(
    "ios:sim:pair: mobilebuildmcp ui-automation wait-for-ui failed at Continue",
  );
  expect(spawn).toHaveBeenCalledWith("xcrun", ["simctl", "delete", "sim"]);
});
