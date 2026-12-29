import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import * as readiness from "../../packages/gateway-client/src/readiness.js";
import { GatewayClient } from "../gateway/client.js";
import { defaultRuntime, ExitError } from "../runtime.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { registerLogsCli } from "./logs-cli.js";

afterEach(() => vi.restoreAllMocks());

it("does not shorten an explicit follow deadline during gateway startup", async () => {
  await withOpenClawTestState(
    {
      label: "logs-startup-timeout",
      env: {
        OPENCLAW_GATEWAY_URL: undefined,
        OPENCLAW_GATEWAY_TOKEN: undefined,
        OPENCLAW_GATEWAY_PASSWORD: undefined,
        OPENCLAW_HANDSHAKE_TIMEOUT_MS: undefined,
        OPENCLAW_TEST_HANDSHAKE_TIMEOUT_MS: undefined,
      },
    },
    async (state) => {
      await state.writeConfig({ gateway: { auth: { mode: "none" }, callTimeoutMs: 1234 } });
      const socketStart = vi.spyOn(GatewayClient.prototype, "start").mockImplementation(() => {
        throw new Error("unexpected socket start");
      });
      const startup = vi
        .spyOn(readiness, "startGatewayClientWhenEventLoopReady")
        .mockRejectedValue(new Error("stopped at startup"));
      vi.spyOn(process.stderr, "write").mockReturnValue(true);
      vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
        throw new ExitError(code);
      });
      const program = new Command();
      registerLogsCli(program);
      await expect(
        program.parseAsync(["logs", "--json", "--follow", "--timeout", "75000"], { from: "user" }),
      ).rejects.toBeInstanceOf(ExitError);
      expect(socketStart).not.toHaveBeenCalled();
      expect(startup).toHaveBeenCalledTimes(1);
      expect(startup.mock.calls[0]?.[1]?.timeoutMs).toBe(75_000);
    },
  );
});
