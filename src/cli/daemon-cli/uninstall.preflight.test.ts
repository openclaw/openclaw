import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  lifecycleTestRuntime,
  lifecycleRuntimeLogs,
  resetLifecycleRuntimeLogs,
  resetLifecycleServiceMocks,
  service,
} from "./test-helpers/lifecycle-core-harness.js";

vi.mock("../../daemon/service.js", async (original) => ({
  ...(await original<typeof import("../../daemon/service.js")>()),
  resolveGatewayService: () => service,
}));
vi.mock("../../runtime.js", async (original) => ({
  ...(await original<typeof import("../../runtime.js")>()),
  defaultRuntime: lifecycleTestRuntime,
}));
vi.mock("./lifecycle-action-preflight.js", () => ({
  getServiceActionPreflightFailure: async () => null,
}));

const { runDaemonUninstall } = await import("./lifecycle.js");

beforeEach(() => {
  resetLifecycleServiceMocks();
  resetLifecycleRuntimeLogs();
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  for (const key of [
    "OPENCLAW_PROFILE",
    "OPENCLAW_SYSTEMD_UNIT",
    "OPENCLAW_SERVICE_KIND",
    "OPENCLAW_SUPERVISOR_MODE",
    "OPENCLAW_CONTAINER_HINT",
    "OPENCLAW_NIX_MODE",
  ]) {
    vi.stubEnv(key, "");
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("does not stop a foreign PartOf companion before default Gateway uninstall preflight", async () => {
  let foreignRunning = true;
  let definitionPresent = true;
  service.stop.mockImplementation(async () => {
    foreignRunning = false;
  });
  service.isLoaded.mockImplementation(async () => definitionPresent);
  service.uninstall.mockImplementation(async () => {
    if (foreignRunning) {
      throw new Error("clawdbot-gateway.service ownership is unverified");
    }
    definitionPresent = false;
  });

  await expect(runDaemonUninstall({ json: true })).rejects.toThrow("__exit__:1");

  expect(foreignRunning).toBe(true);
  expect(definitionPresent).toBe(true);
  expect(lifecycleRuntimeLogs.join("\n")).toContain("ownership is unverified");
  expect(service.stop).not.toHaveBeenCalled();
});

it.each(["default", "explicit", "named", "node", "darwin", "win32"])(
  "keeps the selected uninstall stop owner (%s)",
  async (selection) => {
    if (selection === "explicit") {
      vi.stubEnv("OPENCLAW_SYSTEMD_UNIT", "custom-gateway");
    } else if (selection === "named") {
      vi.stubEnv("OPENCLAW_PROFILE", "work");
    } else if (selection === "node") {
      vi.stubEnv("OPENCLAW_SERVICE_KIND", "node");
    } else if (selection === "darwin" || selection === "win32") {
      vi.spyOn(process, "platform", "get").mockReturnValue(selection);
    }
    const effects: string[] = [];
    let loaded = true;
    service.isLoaded.mockImplementation(async () => loaded);
    service.stop.mockImplementation(async () => {
      effects.push("stop");
    });
    service.uninstall.mockImplementation(async () => {
      effects.push("uninstall");
      loaded = false;
    });
    await runDaemonUninstall({ json: true });
    expect(effects).toEqual(selection === "default" ? ["uninstall"] : ["stop", "uninstall"]);
    expect(loaded).toBe(false);
    expect(lifecycleRuntimeLogs.join("\n")).toContain("uninstalled");
  },
);
