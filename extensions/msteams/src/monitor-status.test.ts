import { createServer } from "node:http";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import {
  createConfig,
  createRuntime,
  updateMSTeamsConfig,
} from "./monitor-lifecycle.test-helpers.js";
import {
  loadMSTeamsSdkWithAuth,
  resetMSTeamsMonitorMocks,
  routeState,
} from "./monitor-lifecycle.test-support.js";
import { monitorMSTeamsProvider } from "./monitor.js";

describe("Microsoft Teams monitor status", () => {
  afterEach(resetMSTeamsMonitorMocks);

  it("keeps malformed activity content out of the webhook error log", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const abort = new AbortController();
    const task = monitorMSTeamsProvider({
      cfg: createConfig(),
      runtime: createRuntime(),
      abortSignal: abort.signal,
    });
    try {
      await routeState.ready.promise;
      const route = routeState.routes[0];
      if (!route) {
        throw new Error("Missing Teams route");
      }
      await using server = createServer((req, res) => {
        void route.handler(req, res);
      });
      const port = await listenOnLoopback(server);
      const post = (body: string) =>
        fetch(`http://127.0.0.1:${port}/api/messages`, {
          method: "POST",
          headers: { authorization: "Bearer fixture", "content-type": "application/json" },
          body,
        });
      const activity = JSON.stringify({ type: "message", text: "example-meeting-note" });
      const bad = await post(activity.slice(0, -1));
      expect(bad.status).toBe(400);
      expect(await bad.text()).not.toContain("example-meeting-note");
      const good = await post(activity);
      await good.text();
      expect(good.status).toBe(200);
      expect(inspect(logged.mock.calls, { depth: null }).includes("example-meeting-note")).toBe(
        false,
      );
    } finally {
      abort.abort();
      logged.mockRestore();
      vi.unstubAllEnvs();
      await task;
    }
  });

  it("publishes ready after registration and stopped after shutdown", async () => {
    const abort = new AbortController();
    const statusSink = vi.fn();
    const task = monitorMSTeamsProvider({
      cfg: createConfig(),
      runtime: createRuntime(),
      abortSignal: abort.signal,
      statusSink,
    });
    try {
      await routeState.ready.promise;
      expect(statusSink.mock.calls.map(([patch]) => patch)).toEqual([
        {
          lifecycle: "ready",
          running: true,
          connected: true,
          lastConnectedAt: expect.any(Number),
          lastError: null,
          terminalDisconnect: undefined,
        },
      ]);
    } finally {
      abort.abort();
      await task;
    }
    expect(statusSink.mock.calls.map(([patch]) => patch.lifecycle)).toEqual(["ready", "stopped"]);
    expect(statusSink).toHaveBeenLastCalledWith({
      lifecycle: "stopped",
      running: false,
      connected: false,
    });
  });

  it.each([
    { enabled: false, appId: "app-id", error: "Microsoft Teams provider is disabled" },
    { enabled: true, appId: "", error: "Microsoft Teams credentials are not configured" },
  ])("reports blocked before SDK startup: $error", async ({ enabled, appId, error }) => {
    const cfg = createConfig();
    updateMSTeamsConfig(cfg, {
      accounts: { support: { enabled, appId, appPassword: "" } },
    });
    const statusSink = vi.fn();
    await monitorMSTeamsProvider({
      cfg,
      accountId: "support",
      runtime: createRuntime(),
      statusSink,
    });
    expect(statusSink).toHaveBeenCalledExactlyOnceWith({
      lifecycle: "blocked",
      running: true,
      terminalDisconnect: true,
      lastError: error,
    });
    expect(loadMSTeamsSdkWithAuth).not.toHaveBeenCalled();
    expect(routeState.routes).toEqual([]);
  });
});
