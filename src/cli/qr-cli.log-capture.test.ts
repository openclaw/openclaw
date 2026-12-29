import fs from "node:fs/promises";
import { Command } from "commander";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { enableConsoleCapture } from "../logging/console.js";
import { readConfiguredLogTail } from "../logging/log-tail.js";
import { createSuiteLogPathTracker } from "../logging/log-test-helpers.js";
import { flushLogger, resetLogger, setLoggerOverride } from "../logging/logger.js";
import { loggingState } from "../logging/state.js";
import {
  captureConsoleSnapshot,
  restoreConsoleSnapshot,
  type ConsoleSnapshot,
} from "../logging/test-helpers/console-snapshot.js";
import { encodePairingSetupCode } from "../pairing/setup-code.js";

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  callGateway: vi.fn(),
  issueDevicePairSetupBootstrapToken: vi.fn(async () => ({
    token: "synthetic-qr-bootstrap",
    expiresAtMs: 123,
    setupId: "synthetic-setup",
  })),
}));

// mock-isolation: The output boundary uses synthetic configuration and issuance results.
vi.mock("../config/config.js", async () => {
  const { createTestConfigReadMocks } = await import("../commands/test-runtime-config-helpers.js");
  return createTestConfigReadMocks(mocks, "loadConfig");
});
// mock-isolation: Synthetic issuance keeps real bootstrap credentials and state outside the log fixture.
vi.mock("../infra/device-bootstrap.js", () => ({
  issueDevicePairSetupBootstrapToken: mocks.issueDevicePairSetupBootstrapToken,
}));
// mock-isolation: Return synthetic join credentials without contacting an operator Gateway.
vi.mock("./gateway-rpc.js", () => ({ callGatewayFromCliWithTransport: mocks.callGateway }));

const { registerQrCli } = await import("./qr-cli.js");
const { runDevicesJoinCodeCommand } = await import("./devices-cli-join.js");
const logs = createSuiteLogPathTracker("openclaw-qr-log-");
const setupCode = encodePairingSetupCode({
  url: "ws://127.0.0.1:18789",
  bootstrapToken: "synthetic-qr-bootstrap",
  expiresAtMs: 123,
});
const joinUrl = "https://gateway.example.test/prefix/j/abcdefghijklmnopqrstuv";
let snapshot: ConsoleSnapshot;

function resetCaptureState() {
  loggingState.consolePatched = false;
  loggingState.forceConsoleToStderr = false;
  loggingState.rawConsole = null;
  resetLogger();
}

beforeAll(() => logs.setup());
beforeEach(() => {
  snapshot = captureConsoleSnapshot();
  resetCaptureState();
  vi.stubEnv("OPENCLAW_TEST_RUNTIME_LOG", "1");
  vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "");
  vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", "");
  mocks.loadConfig.mockReturnValue({
    gateway: {
      bind: "custom",
      customBindHost: "127.0.0.1",
      auth: { mode: "token", token: "synthetic" },
    },
  });
  mocks.callGateway.mockResolvedValue({
    joinUrl,
    command: `npx openclaw connect ${joinUrl}`,
    serviceCommand: `openclaw connect ${joinUrl} --service`,
    installedCommand: `openclaw connect ${joinUrl}`,
  });
});
afterEach(() => {
  restoreConsoleSnapshot(snapshot);
  resetCaptureState();
  setLoggerOverride(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(() => logs.cleanup());

describe("pairing command output with console capture", () => {
  it.each([
    { name: "QR", args: [], secret: setupCode, qr: true },
    { name: "setup-code-only", args: ["--setup-code-only"], secret: setupCode, qr: false },
    { name: "JSON", args: ["--json"], secret: setupCode, qr: false },
    { name: "join-code", args: null, secret: joinUrl, qr: false },
  ])("keeps $name credentials on stdout", async ({ args, secret, qr }) => {
    const file = logs.nextPath();
    setLoggerOverride({ level: "info", file });
    console.log = vi.fn();
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    enableConsoleCapture();
    console.log("ordinary diagnostic is captured");
    if (args === null) {
      await runDevicesJoinCodeCommand({});
    } else {
      const program = new Command();
      registerQrCli(program);
      await program.parseAsync(["qr", ...args], { from: "user" });
    }
    await flushLogger();
    const raw = await fs.readFile(file, "utf8");
    const tail = (await readConfiguredLogTail({ limit: 500 })).lines.join("\n");
    for (const output of [raw, tail]) {
      expect(output).toContain("ordinary diagnostic is captured");
      expect(output).not.toContain(secret);
      expect(output).not.toMatch(/[▀▄█]/u);
    }
    const printed = stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(printed).toContain(secret);
    if (qr) {
      expect(printed).toMatch(/[▀▄█]/u);
    }
  });
});
