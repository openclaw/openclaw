import fs from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExtraGatewayService, GatewayServiceInventory } from "../daemon/inspect.js";
import { createCoreHealthChecks } from "./doctor-core-checks.js";

const mocks = vi.hoisted(() => ({
  detectExtraGatewayServiceIssues: vi.fn<() => Promise<GatewayServiceInventory>>(),
}));
vi.mock("../commands/doctor-gateway-services.js", () => ({
  detectExtraGatewayServiceIssues: mocks.detectExtraGatewayServiceIssues,
}));
const runtime = { log() {}, error() {}, exit() {} };
const check = createCoreHealthChecks().find(
  (entry) => entry.id === "core/doctor/gateway-services/extra",
)!;

function service(
  platform: ExtraGatewayService["platform"],
  label: string,
  scope: ExtraGatewayService["scope"] = "user",
  legacy = true,
): ExtraGatewayService {
  const detail = platform === "linux" ? `unit: /home/test/.config/systemd/user/${label}` : label;
  return { platform, label, scope, legacy, detail };
}

afterEach(() => vi.restoreAllMocks());
beforeEach(() => mocks.detectExtraGatewayServiceIssues.mockClear());

it.each([
  [true, false],
  [false, false],
  [false, true],
] as const)(
  "reports inventory with verified cleanup (dryRun=%s, empty=%s)",
  async (dryRun, empty) => {
    vi.spyOn(await import("../daemon/launchd-exec.js"), "execLaunchctl").mockResolvedValue({
      code: 113,
      stderr: "Could not find service",
      stdout: "",
      termination: "exit",
    });
    vi.spyOn(await import("../infra/path-existence.js"), "realpathOrResolve").mockImplementation(
      async (file) => file,
    );
    vi.spyOn(await import("../infra/package-json.js"), "readPackageName").mockResolvedValue(
      "clawdbot",
    );
    vi.spyOn(await import("../daemon/systemd-exec.js"), "isSystemctlAvailable").mockResolvedValue(
      false,
    );
    vi.spyOn(
      await import("../daemon/systemd-service-files.js"),
      "readSystemdServiceExecStart",
    ).mockResolvedValue({
      sourcePath: "/home/test/.config/systemd/user/clawdbot-gateway.service",
      programArguments: ["/usr/bin/node", "/opt/node_modules/clawdbot/dist/entry.js", "gateway"],
    });
    vi.spyOn(fs, "access").mockResolvedValue(undefined);
    mocks.detectExtraGatewayServiceIssues.mockResolvedValue({
      services: empty
        ? []
        : [
            service("linux", "custom-gateway.service", "user", false),
            {
              ...service("darwin", "com.clawdbot.gateway"),
              sourcePath: "/Users/test/Library/LaunchAgents/com.clawdbot.gateway.plist",
            },
            service("darwin", "missing-plist"),
            {
              ...service("linux", "clawdbot-gateway.service"),
              sourcePath: "/home/test/.config/systemd/user/clawdbot-gateway.service",
            },
            service("win32", "Clawdbot Gateway"),
            { ...service("linux", "clawdbot-gateway-custom.service"), marker: "clawdbot" },
            service("linux", "clawdbot-system.service", "system"),
            service("darwin", "ai.clawdbot.system", "system"),
          ],
      errors: [{ source: "unreadable.service", message: "Service path could not be inspected." }],
    });
    const ctx = { mode: "fix" as const, runtime, cfg: {}, deep: true, dryRun };
    const findings = await check.detect(ctx);
    const result = await check.repair?.(ctx, findings);
    expect(findings.at(-1)).toMatchObject({
      target: "unreadable.service",
      severity: "warning",
      message: expect.stringContaining("Service path could not be inspected."),
    });
    if (empty) {
      expect(findings).toHaveLength(1);
    } else {
      expect(findings[0]).toMatchObject({
        severity: "info",
        fixHint: expect.stringContaining("Run a single gateway"),
      });
      expect(findings[1]).toMatchObject({
        severity: "warning",
        fixHint: expect.stringContaining("confirm supported cleanup"),
      });
    }
    expect(result).toEqual({
      status: dryRun ? "repaired" : "skipped",
      ...(dryRun ? {} : { reason: "legacy doctor gateway service contribution owns cleanup" }),
      changes: [],
      effects: empty
        ? []
        : [
            {
              kind: "service",
              action: "would-remove-legacy-gateway-service",
              target: "com.clawdbot.gateway",
              dryRunSafe: false,
            },
            {
              kind: "file",
              action: "would-remove-legacy-gateway-service-file",
              target: "/home/test/.config/systemd/user/clawdbot-gateway.service",
              dryRunSafe: false,
            },
            {
              kind: "file",
              action: "would-remove-legacy-gateway-backup",
              target: "/home/test/.config/systemd/user/clawdbot-gateway.service.bak",
              dryRunSafe: false,
            },
          ],
    });
  },
);
