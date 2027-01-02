import fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { getPluginRuntimeGatewayRequestScope } from "openclaw/plugin-sdk/plugin-runtime";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LobsterCheckpointProvenance } from "./lobster-checkpoint-provenance.js";
import {
  admitLobsterCaller,
  assertEmbeddedRouteRunsInGateway,
  authorizeSavedAnswerForCaller,
  describeCurrentCaller,
} from "./lobster-gateway-scope.js";
import { createLobsterTool } from "./lobster-tool.js";

vi.mock("openclaw/plugin-sdk/plugin-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/plugin-runtime")>()),
  getPluginRuntimeGatewayRequestScope: vi.fn(),
}));
const scopeMock = vi.mocked(getPluginRuntimeGatewayRequestScope);
const base = { isWebchatConnect: () => false };
beforeEach(() => {
  scopeMock.mockReset();
});

describe("lobster gateway scope", () => {
  it("refuses the embedded route outside a gateway request scope", () => {
    expect(() => assertEmbeddedRouteRunsInGateway()).toThrow("gateway request scope");
  });
  it("refuses a saved answer without a request scope", async () => {
    await expect(authorizeSavedAnswerForCaller()).rejects.toThrow("gateway request scope");
  });
  it("refuses a scope that has no authority checker", async () => {
    scopeMock.mockReturnValue(base);
    await expect(authorizeSavedAnswerForCaller()).rejects.toThrow("authority checker");
  });
  it("accepts the host's current-authority callback", async () => {
    const current = vi.fn(() => true);
    scopeMock.mockReturnValue({ ...base, hasCurrentClientAuthority: current });
    await expect(authorizeSavedAnswerForCaller()).resolves.toBeUndefined();
    expect(current).toHaveBeenCalled();
  });
  it("rejects authority invalidated by the host", async () => {
    scopeMock.mockReturnValue({ ...base, hasCurrentClientAuthority: () => false });
    await expect(authorizeSavedAnswerForCaller()).rejects.toThrow("no longer current");
  });
  it("propagates a revoked grant from revalidation", async () => {
    const denied = new Error("grant revoked");
    scopeMock.mockReturnValue({
      ...base,
      revalidate: async () => {
        throw denied;
      },
    });
    await expect(authorizeSavedAnswerForCaller()).rejects.toBe(denied);
  });
  it("accepts successful host revalidation", async () => {
    const revalidate = vi.fn(async () => {});
    scopeMock.mockReturnValue({ ...base, revalidate });
    await expect(authorizeSavedAnswerForCaller()).resolves.toBeUndefined();
    expect(revalidate).toHaveBeenCalledOnce();
  });
  it("checks authority again after awaited revalidation", async () => {
    let current = true;
    scopeMock.mockReturnValue({
      ...base,
      hasCurrentClientAuthority: () => current,
      revalidate: async () => {
        current = false;
      },
    });
    await expect(authorizeSavedAnswerForCaller()).rejects.toThrow("no longer current");
  });
  it("refuses an aborted request even when callbacks return success", async () => {
    const controller = new AbortController();
    controller.abort(new Error("request ended"));
    scopeMock.mockReturnValue({
      ...base,
      signal: controller.signal,
      hasCurrentClientAuthority: () => true,
    });
    await expect(authorizeSavedAnswerForCaller()).rejects.toThrow("request ended");
  });
  it("checks cancellation after awaited revalidation", async () => {
    const controller = new AbortController();
    scopeMock.mockReturnValue({
      ...base,
      signal: controller.signal,
      revalidate: async () => {
        controller.abort(new Error("request ended"));
      },
    });
    await expect(authorizeSavedAnswerForCaller()).rejects.toThrow("request ended");
  });
});

async function decide(
  provenance: LobsterCheckpointProvenance | undefined,
  agentId: string | undefined,
): Promise<void> {
  (await admitLobsterCaller(agentId)).assertCheckpoint(provenance);
}

describe("lobster checkpoint authority", () => {
  type Client = NonNullable<ReturnType<typeof getPluginRuntimeGatewayRequestScope>>["client"];
  function caller(scopes: string[], allowModelOverride = false, current = true) {
    scopeMock.mockReturnValue({
      ...base,
      hasCurrentClientAuthority: () => current,
      client: { connect: { scopes }, internal: { allowModelOverride } } as unknown as Client,
    });
  }
  const embedded = {
    version: 1 as const,
    stages: [{ provider: "embedded", command: "llm.invoke" }],
    caller: { agentId: "main", authority: ["operator.admin", "operator.write"] },
  };

  it("records the calling agent and the request's authority", () => {
    caller(["operator.write", "operator.admin", "operator.write"], true);
    expect(describeCurrentCaller(" main ")).toEqual({
      agentId: "main",
      authority: ["model-override", "operator.admin", "operator.write"],
    });
  });
  it("lets a checkpoint without LLM output resume outside a gateway request", async () => {
    await expect(decide({ version: 1, stages: [] }, undefined)).resolves.toBeUndefined();
  });
  it("treats an unrecorded checkpoint as a saved answer", async () => {
    await expect(decide(undefined, "main")).rejects.toThrow("gateway request scope");
    caller(["operator.write"]);
    await expect(decide(undefined, "main")).resolves.toBeUndefined();
  });
  it("re-checks current authority before stored remote output is consumed", async () => {
    const remote = { version: 1 as const, stages: [{ provider: "http", command: "llm.invoke" }] };
    caller(["operator.write"], false, false);
    await expect(decide(remote, "main")).rejects.toThrow("no longer current");
  });
  it("resumes embedded output for the same agent holding the same authority", async () => {
    caller(["operator.write", "operator.admin", "operator.read"]);
    await expect(decide(embedded, "main")).resolves.toBeUndefined();
  });
  it("refuses embedded output to another agent", async () => {
    caller(["operator.write", "operator.admin"]);
    await expect(decide(embedded, "other")).rejects.toThrow("produced for another agent");
  });
  it("refuses embedded output to a caller that lost authority during the pause", async () => {
    caller(["operator.write", "operator.read"]);
    await expect(decide(embedded, "main")).rejects.toThrow("no longer holds operator.admin");
  });
  it("refuses embedded output with no recorded producer", async () => {
    caller(["operator.write", "operator.admin"]);
    await expect(decide({ version: 1, stages: embedded.stages }, "main")).rejects.toThrow(
      "produced for another agent",
    );
  });
});

describe("lobster tool admission", () => {
  type Client = NonNullable<ReturnType<typeof getPluginRuntimeGatewayRequestScope>>["client"];
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  const servers: Server[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
  });

  function setup() {
    const dir = tempDirs.make("openclaw-lobster-admission-");
    const workflow = async (steps: string[]) => {
      const filePath = path.join(dir, "admission.json");
      await fs.writeFile(
        filePath,
        JSON.stringify({
          name: "admission",
          steps: steps.map((pipeline, index) => ({ id: `step${index}`, pipeline })),
        }),
      );
      return filePath;
    };
    vi.stubEnv("LOBSTER_CACHE_DIR", path.join(dir, "cache"));
    vi.stubEnv("LOBSTER_STATE_DIR", path.join(dir, "state"));
    for (const key of [
      "LOBSTER_LLM_PROVIDER",
      "OPENCLAW_URL",
      "CLAWD_URL",
      "LOBSTER_PI_LLM_ADAPTER_URL",
      "LOBSTER_LLM_ADAPTER_URL",
      "LOBSTER_LLM_FORCE_REFRESH",
      "LLM_TASK_FORCE_REFRESH",
    ]) {
      vi.stubEnv(key, undefined);
    }
    const host = {
      scopes: ["operator.write"],
      current: true,
      controller: new AbortController(),
    };
    const revalidate = vi.fn(async () => {});
    const hasCurrentClientAuthority = vi.fn(() => host.current);
    scopeMock.mockImplementation(() => ({
      ...base,
      revalidate,
      hasCurrentClientAuthority,
      signal: host.controller.signal,
      client: { connect: { scopes: [...host.scopes] } } as unknown as Client,
    }));
    const complete = vi.fn(async () => ({ text: "{}" }));
    const api = createTestPluginApi({
      id: "lobster",
      name: "lobster",
      source: "test",
      runtime: {
        version: "test",
        subagent: { complete },
      } as unknown as OpenClawPluginApi["runtime"],
      resolvePath: (p) => p,
    });
    const tool = createLobsterTool(api, { callerAgentId: "main" });
    const details = (result: { details: unknown }) =>
      result.details as {
        ok: boolean;
        status?: string;
        requiresApproval?: { resumeToken?: string };
      };
    return {
      host,
      workflow,
      revalidate,
      hasCurrentClientAuthority,
      complete,
      run: async (pipeline: string) =>
        details(await tool.execute("run", { action: "run", pipeline })),
      resume: async (token: string) =>
        details(await tool.execute("resume", { action: "resume", token, approve: true })),
      hostChecks: () => ({
        revalidate: revalidate.mock.calls.length,
        current: hasCurrentClientAuthority.mock.calls.length,
      }),
    };
  }

  async function endpoint() {
    let calls = 0;
    const server = createServer((req, res) => {
      calls += 1;
      req.resume();
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({ ok: true, result: { output: { format: "json", text: "{}", data: {} } } }),
      );
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    servers.push(server);
    const address = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${address.port}`, calls: () => calls };
  }

  const embedded = (prompt: string) => `llm.invoke --provider embedded --prompt ${prompt}`;
  const http = (prompt: string) => `llm.invoke --provider http --prompt ${prompt}`;

  function tokenOf(envelope: { requiresApproval?: { resumeToken?: string } }): string {
    const token = envelope.requiresApproval?.resumeToken;
    if (!token) {
      throw new Error("expected an approval checkpoint");
    }
    return token;
  }

  it("checks the host once when a resume starts, not again before each later stage", async () => {
    const t = setup();
    const paused = await t.run(
      `${embedded("a")} | approve --emit --prompt go | ${embedded("b")} | ${embedded("c")}`,
    );
    const token = tokenOf(paused);
    const atPause = t.hostChecks();
    await expect(t.resume(token)).resolves.toMatchObject({ ok: true, status: "ok" });
    expect(t.complete).toHaveBeenCalledTimes(3);
    expect(t.revalidate.mock.calls.length - atPause.revalidate).toBe(1);
    expect(t.hasCurrentClientAuthority.mock.calls.length - atPause.current).toBe(1);
  });

  it("checks the host once when a run starts, however many saved answers it returns", async () => {
    const t = setup();
    const e = await endpoint();
    vi.stubEnv("LOBSTER_LLM_ADAPTER_URL", e.url);
    const pipeline = await t.workflow([http("one"), http("two")]);
    await t.run(pipeline);
    expect(e.calls()).toBe(2);
    const atStart = t.hostChecks();
    await expect(t.run(pipeline)).resolves.toMatchObject({ ok: true, status: "ok" });
    expect(e.calls()).toBe(2);
    expect(t.revalidate.mock.calls.length - atStart.revalidate).toBe(1);
    expect(t.hasCurrentClientAuthority.mock.calls.length - atStart.current).toBe(1);
  });

  it("serves no saved answer to a run whose caller lost authority before it started", async () => {
    const t = setup();
    const e = await endpoint();
    vi.stubEnv("LOBSTER_LLM_ADAPTER_URL", e.url);
    await t.run(http("revoked"));
    t.host.current = false;
    await expect(t.run(http("revoked"))).rejects.toThrow("no longer current");
    expect(e.calls()).toBe(1);
  });

  it("refuses a resume by a caller without the producer's authority before consuming it", async () => {
    const t = setup();
    t.host.scopes = ["operator.admin", "operator.write"];
    const token = tokenOf(await t.run(`${embedded("admin")} | approve --emit --prompt keep`));
    t.host.scopes = ["operator.write"];
    await expect(t.resume(token)).rejects.toThrow("no longer holds operator.admin");
    t.host.scopes = ["operator.admin", "operator.write"];
    await expect(t.resume(token)).resolves.toMatchObject({ ok: true, status: "ok" });
    expect(t.complete).toHaveBeenCalledOnce();
  });

  it("stops a run whose request is stopped after it started", async () => {
    const t = setup();
    t.complete.mockImplementationOnce(async () => {
      t.host.controller.abort(new Error("access removed"));
      return { text: "{}" };
    });
    await expect(t.run(`${embedded("first")} | ${embedded("second")}`)).rejects.toThrow();
    expect(t.complete).toHaveBeenCalledOnce();
  });
});
