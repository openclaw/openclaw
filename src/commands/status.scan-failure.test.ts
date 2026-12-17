import { beforeEach, expect, it, vi } from "vitest";
import * as terminal from "../../packages/terminal-core/src/safe-text.js";
import { formatGatewayServiceInstallationDrift } from "../cli/daemon-cli/shared.js";
import { inspectGatewayServiceInstallationDrift } from "../daemon/service-layout.js";
import type { GatewayServiceReadOptions } from "../daemon/service-types.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import * as manifest from "../infra/package-json.js";
import * as paths from "../infra/path-existence.js";
import { statusJsonCommand } from "./status-json.js";
import { statusCommand } from "./status.command.js";

const mocks = vi.hoisted(() => ({
  scan: vi.fn(),
  overview: vi.fn(),
  readCommand: vi.fn(),
  stateProbe: vi.fn(),
  node: vi.fn(),
}));
vi.mock("./node-runtime-diagnostics.js", () => ({ collectNodeRuntimeFindings: async () => [] }));
vi.mock("./status.scan.js", () => ({ scanStatus: mocks.scan }));
vi.mock("./status.scan.fast-json.js", () => ({ scanStatusJsonFast: mocks.scan }));
// mock-isolation: Inject scan failures without starting live status or database probes.
vi.mock("./status.scan-overview.ts", () => ({
  collectStatusScanOverview: mocks.overview,
  prepareStatusSummaryFromOverview: vi.fn(),
}));
vi.mock("../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/service.js")>()),
  resolveGatewayService: () =>
    createMockGatewayService({
      readCommand: mocks.readCommand,
      hasInstalledDefinition: mocks.stateProbe,
      isLoaded: mocks.stateProbe,
      readRuntime: mocks.stateProbe,
    }),
}));
vi.mock("../daemon/node-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/node-service.js")>()),
  resolveNodeService: mocks.node,
}));
vi.mock("../infra/openclaw-root.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/openclaw-root.js")>()),
  resolveOpenClawPackageRoot: async () => "/prefix-b/lib/node_modules/openclaw",
}));
vi.mock("../daemon/service-layout.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/service-layout.js")>()),
  inspectGatewayServiceInstallationDrift: vi.fn(async () => ({
    serviceRoot: "/prefix-a/lib/node_modules/openclaw",
    activeRoot: "/prefix-b/lib/node_modules/openclaw",
    serviceVersion: "2026.9.4",
    activeVersion: "2026.9.17",
  })),
}));
vi.mock("../cli/daemon-cli/shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/daemon-cli/shared.js")>()),
  formatGatewayServiceInstallationDrift: vi.fn(() => `\u001b[2J${installationDrift}`),
}));

const installationDrift =
  "Gateway service targets a different OpenClaw install: /prefix-a/lib/node_modules/openclaw (2026.9.4); active CLI: /prefix-b/lib/node_modules/openclaw (2026.9.17). Run `openclaw doctor --fix` or `openclaw gateway install --force` from the active CLI.";

beforeEach(() => vi.clearAllMocks());

it.each([
  ["text", false],
  ["fast JSON", false],
  ["all", false],
  ["text", true],
  ["fast JSON", true],
  ["all", true],
] as const)(
  "preserves schema refusal (%s, service inspection unavailable=%s)",
  async (mode, unavailable) => {
    using clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const timeoutMs = mode === "fast JSON" ? 2345 : undefined;
    const original = new Error(
      "OpenClaw agent database /state/agents/main/agent.sqlite uses schema version 19; stop active agents and run openclaw doctor --fix to upgrade it to schema version 32 before using it.",
    );
    const refuse = async () => {
      clock.mockReturnValue(345);
      throw original;
    };
    mocks.scan.mockImplementation(refuse);
    mocks.overview.mockImplementation(refuse);
    if (unavailable) {
      mocks.readCommand.mockRejectedValue(new Error("native service inspection unavailable"));
    } else {
      mocks.readCommand.mockImplementation(async (_, options: GatewayServiceReadOptions) => {
        options.onCommandInspection?.({
          kind: "present",
          systemdReadTarget: {
            scope: "system",
            unitName: "selected.service",
            unitPath: "/etc/systemd/system/selected.service",
          },
        });
        return { programArguments: [], environment: { OPENCLAW_GATEWAY_PORT: "19876" } };
      });
    }
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
    const result =
      mode === "fast JSON"
        ? statusJsonCommand({ timeoutMs }, runtime)
        : statusCommand({ all: mode === "all", timeoutMs }, runtime);
    await expect(result).rejects.toBe(original);
    expect(mocks.stateProbe).not.toHaveBeenCalled();
    expect(mocks.readCommand).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ timeoutMs: timeoutMs === undefined ? 5000 : 2000 }),
    );
    expect(mocks.node).not.toHaveBeenCalled();
    expect(runtime.log).not.toHaveBeenCalled();
    if (unavailable) {
      expect(runtime.error).not.toHaveBeenCalled();
    } else {
      expect(formatGatewayServiceInstallationDrift).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          OPENCLAW_GATEWAY_PORT: "19876",
          OPENCLAW_SYSTEMD_UNIT: "selected.service",
        }),
        expect.anything(),
      );
      expect(runtime.error).toHaveBeenCalledExactlyOnceWith(installationDrift);
    }
  },
);

it.each(["service", "layout", "drift", "sanitization"])(
  "stops after late %s even before the timer runs",
  async (stage) => {
    using clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const original = new Error("Offline maintenance");
    mocks.scan.mockRejectedValueOnce(original);
    mocks.readCommand.mockImplementationOnce(async () => {
      if (stage === "service") {
        clock.mockReturnValue(5000);
      }
      return {
        programArguments:
          stage === "service" || stage === "layout" ? ["node", "/service/index.js", "gateway"] : [],
      };
    });
    using lookup = vi.spyOn(manifest, "readPackageName").mockResolvedValue(null);
    using realpath = vi.spyOn(paths, "realpathOrResolve").mockImplementation(async (path) => {
      clock.mockReturnValue(900);
      return path;
    });
    using sanitize = vi.spyOn(terminal, "sanitizeTerminalText");
    if (stage === "sanitization") {
      sanitize.mockImplementationOnce((text) => {
        clock.mockReturnValue(900);
        return text;
      });
    } else if (stage === "drift") {
      vi.mocked(inspectGatewayServiceInstallationDrift).mockImplementationOnce(async () => {
        clock.mockReturnValue(900);
        return { activeRoot: "/active", serviceRoot: "/service" };
      });
    }
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
    const timeoutMs = stage === "service" ? undefined : 900;
    await expect(statusCommand({ deep: true, timeoutMs }, runtime)).rejects.toBe(original);
    expect(realpath).toHaveBeenCalledTimes(stage === "layout" ? 1 : 0);
    expect(lookup).not.toHaveBeenCalled();
    expect(inspectGatewayServiceInstallationDrift).toHaveBeenCalledTimes(
      stage === "drift" || stage === "sanitization" ? 1 : 0,
    );
    expect(formatGatewayServiceInstallationDrift).toHaveBeenCalledTimes(
      stage === "sanitization" ? 1 : 0,
    );
    expect(runtime.error).not.toHaveBeenCalled();
  },
);
