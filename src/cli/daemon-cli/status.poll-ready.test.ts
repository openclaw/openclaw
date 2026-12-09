import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Command } from "commander";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliRuntimeCapture } from "../test-runtime-capture.js";
import { addGatewayServiceCommands } from "./register-service-commands.js";

const { defaultRuntime, runtimeLogs, runtimeErrors, resetRuntimeCapture } =
  createCliRuntimeCapture();
vi.mock("../../runtime.js", () => ({ defaultRuntime }));
// mock-isolation: the CLI must not inspect the host's service, configuration, or update jobs.
const owner = vi.fn();
const activeRun = vi.fn();
const manager = vi.fn();
vi.mock("../../infra/gateway-owner-lease.read.js", () => ({
  readGatewayOwnerLeaseFromDatabase: owner,
}));
vi.mock("../../infra/update-run-read.kernel.js", () => ({ readActiveUpdateRun: activeRun }));
vi.mock("../../infra/update-run-read-admission.js", () => ({
  withUpdateRunRead: (read: (db: object) => boolean) => read({ db: {} }),
}));
vi.mock("../../infra/ocm-update-client.js", () => ({ resolveOcmUpdateManager: manager }));
vi.mock("./status.config.js", () => ({
  readDaemonStatusConfig: () => ({ cfg: {}, summary: { valid: true } }),
}));

describe("gateway status --require-ready", () => {
  let code = 200;
  let body: string;
  let port: number;
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? "");
    res.writeHead(code).end(body);
  });
  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    vi.unstubAllEnvs();
  });
  beforeEach(() => {
    vi.stubEnv("OPENCLAW_GATEWAY_URL", "");
    code = 200;
    body = '{"ready":true}';
    requests.length = 0;
    resetRuntimeCapture();
    owner.mockReset().mockReturnValue({ state: "live" });
    activeRun.mockReset();
    manager.mockReset();
  });

  it.each([
    "ready",
    "starting",
    "draining",
    "paused",
    "updating",
    "managed update",
    "unknown owner",
    "unreadable update state",
    "unexpected listener",
  ])("%s", async (state) => {
    if (["starting", "draining", "paused"].includes(state)) {
      code = 503;
      body = JSON.stringify({
        ready: false,
        failing: [state === "starting" ? "startup-sidecars" : "gateway-draining"],
      });
    } else if (state === "updating") {
      activeRun.mockReturnValue({ status: "running" });
    } else if (state === "managed update") {
      manager.mockResolvedValue({ status: async () => ({ status: "running" }) });
    } else if (state === "unknown owner") {
      owner.mockReturnValue(undefined);
    } else if (state === "unreadable update state") {
      activeRun.mockImplementation(() => {
        throw new Error("private diagnostic");
      });
    } else if (state === "unexpected listener") {
      body = "private diagnostic, not Gateway JSON";
    }
    const cli = new Command("gateway");
    addGatewayServiceCommands(cli);
    const run = cli.parseAsync(["status", "--require-ready", "--port", String(port)], {
      from: "user",
    });
    if (state === "ready") {
      await run;
    } else {
      await expect(run).rejects.toThrow("__exit__:1");
    }
    expect(runtimeLogs).toEqual([state === "ready" ? "ready" : "not-ready"]);
    expect(runtimeErrors).toEqual([]);
    expect(requests).toEqual(["/readyz"]);
  });
});
