import { beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { RuntimeEnv } from "../runtime.js";
import { agentCliCommand } from "./agent-via-gateway.js";
import { gatewaySuccessReply, remoteGatewayConfig } from "./agent-via-gateway.test-support.js";

const callGateway = vi.hoisted(() => vi.fn());
const config = vi.hoisted((): { current: Partial<OpenClawConfig> } => ({ current: {} }));

// mock-isolation: the CLI must dispatch with this fixture config, not the operator's.
vi.mock("../config/gateway-dispatch-config.js", () => ({
  readGatewayDispatchConfig: () => config.current,
  readGatewayDispatchConfigWithShellEnvFallback: async () => config.current,
}));
// mock-isolation: Gateway dispatch fixtures control runtime config without loading operator state.
vi.mock("../config/io.js", () => ({
  getRuntimeConfig: () => config.current,
  captureRuntimeConfigAsyncReader: () => async () => config.current,
  loadConfig: () => config.current,
}));
// mock-isolation: the fixture plays the Gateway's agent connection.
vi.mock("../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  callGateway,
}));

const runtime: RuntimeEnv = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("OPENCLAW_GATEWAY_URL", "");
  callGateway.mockResolvedValue(gatewaySuccessReply("done"));
});

const hostDefaults = { agents: { defaults: { timeoutSeconds: 600 } } };

it.each([
  {
    label: "the Gateway, not the CLI host's config",
    cfg: hostDefaults,
    opts: { sessionKey: "agent:main:incident-42" },
  },
  {
    label: "a remote Gateway's config",
    cfg: { ...remoteGatewayConfig, ...hostDefaults },
    opts: { agent: "ops", sessionKey: "incident-42" },
  },
  {
    label: "a registered subagent's own timeout",
    cfg: hostDefaults,
    opts: { sessionKey: "agent:main:subagent:child-run" },
  },
])("leaves the run deadline to $label without --timeout", async ({ cfg, opts }) => {
  config.current = { session: { mainKey: "main" }, ...cfg };
  await agentCliCommand({ message: "hi", ...opts }, runtime);

  // The Gateway resolves the default as for every other turn; a CLI value would shadow it.
  expect(callGateway).toHaveBeenCalledOnce();
  expect(callGateway.mock.calls[0]?.[0]).toMatchObject({ method: "agent" });
  expect(callGateway.mock.calls[0]?.[0].params.timeout).toBeUndefined();
});
