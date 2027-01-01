import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isBrowserMachineOutput } from "../../cli-output-mode.js";
import {
  getBrowserCliRuntimeCapture,
  mockBrowserCliRuntime,
  mockBrowserGateway,
} from "./browser-cli.test-support.js";

const gateway = mockBrowserGateway();
const capture = getBrowserCliRuntimeCapture();
const runtime = mockBrowserCliRuntime();
const { registerBrowserCli } = await import("./browser-cli.js");

async function run(command: string, positionalOptions = true) {
  const args = command.split(" ");
  const program = new Command().name("openclaw");
  if (positionalOptions) {
    program.enablePositionalOptions();
  }
  registerBrowserCli(program, ["node", "openclaw", ...args]);
  await program.parseAsync(args, { from: "user" });
  return gateway.mock.calls.at(-1);
}

describe("registerBrowserCli lazy browser subcommands", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    gateway.mockReset().mockResolvedValue({ ok: true });
    capture.resetRuntimeCapture();
    runtime.writeJson.mockClear();
    runtime.exit.mockClear();
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["storage session get key", true],
    ["extension uninstall-host --json", true],
    ["status", false],
    ["cookies set", false],
    ["--log-level debug evaluate", true],
  ] as const)("detects machine output for %s", (args, machine) => {
    expect(
      isBrowserMachineOutput({ argv: ["node", "openclaw", "browser", ...args.split(" ")] }),
    ).toBe(machine);
  });

  it.each([
    [1_000, 1_000],
    [60_000, 10_000],
  ])("limits the deep browser doctor snapshot with --timeout %i", async (timeout, expected) => {
    gateway.mockResolvedValueOnce({ status: { enabled: true, running: true }, checks: [] });
    gateway.mockResolvedValueOnce({ profiles: [] });
    gateway.mockResolvedValueOnce({ tabs: [] });
    gateway.mockResolvedValueOnce({ format: "ai", snapshot: "ok" });
    const call = await run("browser --json --timeout " + timeout + " doctor --deep", false);
    expect(call?.[2]).toMatchObject({
      path: "/snapshot",
      query: { format: "aria", limit: "25" },
      timeoutMs: expected,
      timeoutSource: "explicit",
    });
  });

  it("keeps explicit Gateway and wait URLs under their separate owners", async () => {
    const call = await run("browser --url ws://127.0.0.1:18789 wait --url **/done");
    expect(call?.[1]).toMatchObject({ url: "ws://127.0.0.1:18789" });
    expect(call?.[2]).toMatchObject({ path: "/act", body: { kind: "wait", url: "**/done" } });
  });

  it.each([
    ["default parent", undefined, undefined],
    ["action override only", undefined, 120_000],
    ["explicit parent equal to Commander default", 30_000, 90_000],
    ["explicit parent above saved proxy", 75_000, 90_000],
  ] as const)(
    "prints the evaluation result and keeps the %s deadline in its own field",
    async (_label, parent, action) => {
      vi.stubEnv(
        "OPENCLAW_TIMEOUTS",
        JSON.stringify({
          "plugin.browser.evaluate": 90_000,
          "plugin.browser.proxy.request": 30_000,
        }),
      );
      const reply = { ok: true, result: 42 };
      gateway.mockResolvedValueOnce(reply);
      const call = await run(
        [
          "browser --json",
          ...(parent === undefined ? [] : [`--timeout ${parent}`]),
          "evaluate --fn 41+1",
          ...(action === undefined ? [] : [`--timeout-ms ${action}`]),
        ].join(" "),
      );
      expect(call?.[2]).toMatchObject({ method: "POST", path: "/act", body: { kind: "evaluate" } });
      expect(call?.[2].body?.timeoutMs).toBe(action);
      expect(call?.[2].timeoutMs).toBe(parent ?? (action ?? 90_000) * 2 + 6_250);
      expect(call?.[2]).toHaveProperty(
        "timeoutSource",
        parent === undefined ? "inferred" : "explicit",
      );
      expect(call?.[1].timeout).toBe(String((parent ?? (action ?? 90_000) * 2 + 6_250) + 130_000));
      expect(runtime.writeJson).toHaveBeenCalledExactlyOnceWith(reply);
    },
  );

  it.each(["resize 800 600", "set viewport 800 600", "navigate https://example.test"])(
    "does not promote the default request timeout for %s",
    async (command) => {
      const call = await run("browser --json " + command);
      expect(call?.[2]).toMatchObject({ timeoutMs: 30_000, timeoutSource: "inferred" });
    },
  );

  it.each([
    ["navigate https://example.test", { "plugin.browser.navigation": 90_000 }, 95_000, "inferred"],
    [
      "navigate https://example.test",
      {
        "plugin.browser.navigation": 90_000,
        "plugin.browser.navigation.max": 40_000,
        "plugin.browser.transport-grace": 700,
      },
      40_700,
      "inferred",
    ],
    [
      "--timeout 30000 navigate https://example.test",
      { "plugin.browser.navigation": 90_000 },
      30_000,
      "explicit",
    ],
    ["tabs", {}, 45_000, "inferred"],
    ["tabs", { "plugin.browser.cli.management": 10_000 }, 10_000, "explicit"],
    ["tab select 1", { "plugin.browser.cli.management": 45_000 }, 45_000, "explicit"],
    ["tab new", { "plugin.browser.client.open-tab": 90_000 }, 95_000, "inferred"],
    [
      "open https://example.test",
      { "plugin.browser.cli.management": 10_000, "plugin.browser.client.open-tab": 90_000 },
      10_000,
      "explicit",
    ],
    ["status", { "plugin.browser.cli.management": 150_000 }, 150_000, "explicit"],
    ["--timeout 30000 tabs", { "plugin.browser.cli.management": 10_000 }, 30_000, "explicit"],
    ["dialog --accept", { "plugin.browser.download": 1_000 }, 125_000, "inferred"],
    ["waitfordownload report.pdf", { "plugin.browser.download": 1_000 }, 6_000, "inferred"],
  ] as const)(
    "distinguishes request limits from estimates for %s with %j",
    async (args, settings, timeoutMs, timeoutSource) => {
      vi.stubEnv(
        "OPENCLAW_TIMEOUTS",
        JSON.stringify({ ...settings, "plugin.browser.proxy.request": 90_000 }),
      );
      const call = await run("browser --json " + args);
      expect(gateway).toHaveBeenCalledOnce();
      expect(call?.[2]).toMatchObject({ timeoutMs, timeoutSource });
      const watchdog = timeoutSource === "inferred" ? Math.max(timeoutMs, 90_000) : timeoutMs;
      expect(call?.[1].timeout).toBe(String(watchdog + 130_000));
      expect(runtime.writeJson).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["remote default", "wss://gateway.example.test", undefined, undefined, 255_000, false],
    ["explicit loopback", "ws://127.0.0.1:18789", undefined, undefined, 255_000, false],
    ["matching proxy allowance", "wss://gateway.example.test", 600_000, undefined, 730_000, true],
    ["long request override", "wss://gateway.example.test", undefined, 600_000, 730_000, true],
    ["short request override", "wss://gateway.example.test", 600_000, 30_000, 160_000, false],
  ] as const)(
    "bounds a 270-second download with the %s",
    async (_label, url, proxy, timeout, watchdog, success) => {
      if (proxy !== undefined) {
        vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "plugin.browser.proxy.request": proxy }));
      }
      const reply = { ok: true, download: { path: "fixture.pdf" } };
      gateway.mockImplementationOnce(async (_method, opts) => {
        if (Number(opts.timeout) < 270_000) {
          throw new Error("Gateway timeout");
        }
        return reply;
      });
      const pending = run(
        [
          "browser --url " + url + " --json",
          ...(timeout === undefined ? [] : ["--timeout " + timeout]),
          "waitfordownload fixture.pdf",
        ].join(" "),
      );
      if (success) {
        await pending;
        expect(runtime.writeJson).toHaveBeenCalledExactlyOnceWith(reply);
      } else {
        await expect(pending).rejects.toThrow("__exit__:1");
        expect(capture.runtimeErrors).toContainEqual(expect.stringContaining("Gateway timeout"));
        expect(runtime.writeJson).not.toHaveBeenCalled();
      }
      expect(gateway).toHaveBeenCalledOnce();
      const call = gateway.mock.calls[0];
      expect(call?.[1]).toMatchObject({ url, timeout: String(watchdog) });
      expect(call?.[2]).toMatchObject({
        method: "POST",
        path: "/wait/download",
        timeoutMs: timeout ?? 125_000,
        timeoutSource: timeout === undefined ? "inferred" : "explicit",
      });
    },
  );

  it("accepts trailing profile and timeout options after lazy loading", async () => {
    gateway.mockResolvedValueOnce({ tabs: [] });
    const call = await run("browser tabs --browser-profile remote --timeout 60000");
    expect(call?.[2]).toMatchObject({
      path: "/tabs",
      query: { profile: "remote" },
      timeoutMs: 60000,
    });
  });

  it("preserves parent options before a nested lazy leaf", async () => {
    const call = await run(
      "browser --timeout 60000 --browser-profile work --json cookies set session abc --url https://example.com",
    );
    expect(call?.[2]).toMatchObject({
      path: "/cookies/set",
      query: { profile: "work" },
      timeoutMs: 60000,
    });
    expect(capture.runtimeLogs.map((line) => JSON.parse(line))).toEqual([{ ok: true }]);
    expect(runtime.exit).not.toHaveBeenCalled();
  });

  it("eagerly registers usable browser commands", async () => {
    vi.stubEnv("OPENCLAW_DISABLE_LAZY_SUBCOMMANDS", "1");
    const program = new Command().name("openclaw").enablePositionalOptions();
    registerBrowserCli(program, ["node", "openclaw", "browser", "--help"]);
    await vi.dynamicImportSettled();
    await program.parseAsync(
      "browser --json cookies set session abc --url https://example.com".split(" "),
      { from: "user" },
    );
    expect(gateway.mock.calls.at(-1)?.[2]).toMatchObject({ path: "/cookies/set" });
  });
});
