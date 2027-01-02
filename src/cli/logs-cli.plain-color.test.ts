import { Chalk } from "chalk";
import { describe, expect, it, vi } from "vitest";
import {
  buildGatewayConnectionDetails,
  callGatewayFromCli,
  captureStderrWrites,
  runLogsCli,
  useLogsCliTestHarness,
} from "./logs-cli.test-harness.js";

vi.mock("../../packages/terminal-core/src/theme.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../packages/terminal-core/src/theme.js")>();
  const styled = new Chalk({ level: 1 });
  return {
    ...actual,
    isRich: () => true,
    theme: { ...actual.theme, error: styled.red, warn: styled.yellow, muted: styled.gray },
  };
});

describe("registerLogsCli forced-color diagnostics", () => {
  useLogsCliTestHarness();

  it("keeps reconnect notices and terminal errors plain during --follow", async () => {
    const { defaultRuntime } = await import("../runtime.js");
    const stderrWrites = captureStderrWrites();
    vi.mocked(defaultRuntime.exit).mockReturnValue(undefined);
    const url = "ws://127.0.0.1:1";
    buildGatewayConnectionDetails.mockReturnValue({ url, urlSource: "cli", message: "" });
    callGatewayFromCli
      .mockRejectedValueOnce(new Error("gateway closed (1006): connection lost"))
      .mockResolvedValueOnce({ file: "/tmp/openclaw.log", cursor: 0, size: 0, lines: [] })
      .mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:1"));

    await runLogsCli([
      "logs",
      "--plain",
      "--follow",
      "--interval",
      "1",
      "--url",
      url,
      "--timeout",
      "100",
    ]);

    const stderr = stderrWrites.join("");
    expect(stderr).toContain("[logs] gateway disconnected, reconnecting");
    expect(stderr).toContain("[logs] gateway reconnected");
    expect(stderr).toContain("ECONNREFUSED");
    expect(stderr).toContain("Hint: run");
    expect(stderr).not.toContain("\u001b[");
    expect(defaultRuntime.exit).toHaveBeenCalledWith(1, { resetStream: undefined });
  });
});
