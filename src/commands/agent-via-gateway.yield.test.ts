import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentCliCommand } from "./agent-via-gateway.js";

const { loadConfig, callGateway } = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  callGateway: vi.fn(),
}));

vi.mock("../config/gateway-dispatch-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/gateway-dispatch-config.js")>()),
  readGatewayDispatchConfig: loadConfig,
  readGatewayDispatchConfigWithShellEnvFallback: loadConfig,
}));
vi.mock("../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/call.js")>()),
  callGateway,
  isGatewayCredentialsRequiredError: vi.fn(),
  isGatewayExplicitAuthRequiredError: vi.fn(),
  isGatewayTransportError: vi.fn(),
  randomIdempotencyKey: () => "idem-1",
}));

let exitCode: NodeJS.Process["exitCode"];
beforeEach(() => {
  exitCode = process.exitCode;
  vi.clearAllMocks();
  vi.stubEnv("OPENCLAW_GATEWAY_URL", "");
  loadConfig.mockReturnValue({ agents: { entries: { main: {} } } });
});
afterEach(() => {
  process.exitCode = exitCode;
  vi.unstubAllEnvs();
});

it.each([false, true])(
  "keeps yielded acknowledgment scoped to text output (json=%s)",
  async (json) => {
    const response = {
      status: "ok",
      result: { payloads: [], meta: { yieldAcknowledgment: "  Child is running.  " } },
    };
    callGateway.mockResolvedValue(response);
    const jsonRuntime = {
      log: vi.fn(),
      error: vi.fn(),
      exit: vi.fn(),
      writeJson: vi.fn(),
      writeStdout: vi.fn(),
    };
    await agentCliCommand({ message: "hi", agent: "main", json }, jsonRuntime);
    if (json) {
      expect(jsonRuntime.log).not.toHaveBeenCalled();
      expect(jsonRuntime.writeJson).toHaveBeenCalledExactlyOnceWith(response, 2);
    } else {
      expect(jsonRuntime.log).toHaveBeenCalledExactlyOnceWith("Child is running.");
    }
  },
);
