import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import * as dispatchConfig from "../config/gateway-dispatch-config.js";
import * as gateway from "../gateway/call.js";
import { registerLogsCli } from "./logs-cli.js";

afterEach(() => vi.restoreAllMocks());

it.each([
  { configured: undefined, flag: [], expected: 30_000 },
  { configured: 4_000, flag: [], expected: 4_000 },
  { configured: 75_000, flag: [], expected: 75_000 },
  { configured: 75_000, flag: ["--timeout", "30000"], expected: 30_000 },
  { configured: 0, flag: [], expected: 30_000 },
])(
  "sends a $expected ms one-shot request for setting $configured and flags $flag",
  async ({ configured, flag, expected }) => {
    const program = new Command();
    registerLogsCli(program);
    vi.spyOn(dispatchConfig, "readGatewayDispatchConfig").mockReturnValue({
      gateway: { callTimeoutMs: 19 },
      timeouts:
        configured === undefined ? {} : { "cli.logs-cli-gateway.parse-logs-timeout": configured },
    });
    const rpc = vi.spyOn(gateway, "callGateway").mockResolvedValue({ lines: ["line"] });
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await program.parseAsync(["logs", "--json", ...flag], { from: "user" });
    expect(rpc).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ method: "logs.tail", timeoutMs: expected }),
    );
  },
);
