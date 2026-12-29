import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import * as readiness from "../../packages/gateway-client/src/readiness.js";
import * as dispatchConfig from "../config/gateway-dispatch-config.js";
import * as bootstrap from "../gateway/client-bootstrap.js";
import * as client from "../gateway/client.js";
import { defaultRuntime, ExitError } from "../runtime.js";
import { registerModelsCli } from "./models-cli.js";

afterEach(() => vi.restoreAllMocks());

it.each([
  { configured: undefined, flag: [], expected: 30_000 },
  { configured: 60_000, flag: [], expected: 60_000 },
  { configured: 60_000, flag: ["--timeout", "4500"], expected: 4_500 },
])(
  "uses $expected ms for account connection and request deadlines",
  async ({ configured, flag, expected }) => {
    const url = "wss://gateway.example.test";
    vi.spyOn(dispatchConfig, "readGatewayDispatchConfigWithShellEnvFallback").mockResolvedValue({
      timeouts: configured === undefined ? {} : { "cli.models.accounts": configured },
    });
    vi.spyOn(bootstrap, "resolveGatewayClientBootstrap").mockResolvedValue({
      url,
      urlSource: "fixture",
      connectionDetails: { url, urlSource: "fixture", message: "" },
      auth: {},
    });
    const construct = vi.spyOn(client, "GatewayClient");
    const startup = vi
      .spyOn(readiness, "startGatewayClientWhenEventLoopReady")
      .mockRejectedValue(new ExitError(1));
    vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    const program = new Command().enablePositionalOptions();
    registerModelsCli(program);
    await expect(
      program.parseAsync(["models", "accounts", "list", ...flag], { from: "user" }),
    ).rejects.toBeInstanceOf(ExitError);
    expect(construct).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ requestTimeoutMs: expected }),
    );
    expect(startup).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ timeoutMs: expected }),
    );
  },
);
