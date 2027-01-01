import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as readiness from "../cli/daemon-cli/diagnostic-readiness.js";
import type { OpenClawConfig } from "../config/config.js";
import {
  reportDoctorHealthFinding,
  showDoctorHealthSummary,
} from "../flows/doctor-health-contribution.js";
import type { HealthFinding } from "../flows/health-checks.js";
import * as gatewayCall from "../gateway/call.js";
import {
  completeGatewayBootLifecycle,
  beginGatewayBootLifecycle,
  readGatewayRecentCrashesAsync,
} from "../infra/gateway-boot-lifecycle.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { checkGatewayHealth, collectGatewayHealthFindings } from "./doctor-gateway-health.js";

const mocks = vi.hoisted(() => ({
  callGateway: vi.fn(),
  buildGatewayProbeConnectionDetails: vi.fn(),
  hasActiveGatewayExecCredential: vi.fn(),
  note: vi.fn(),
}));
vi.mock("../flows/doctor-gateway-exec-credential.js", () => ({
  hasActiveGatewayExecCredential: mocks.hasActiveGatewayExecCredential,
}));
vi.mock("../daemon/service.js", () => ({
  resolveGatewayService: () => ({ readCommand: async () => null }),
}));
vi.mock("../../packages/terminal-core/src/note.js", () => ({ note: mocks.note }));

const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    cleanup();
  });
});
const reason = "gateway.installation_replaced: on-disk 2026.9.5 differs from running 2026.9.4";
const installationReplacementWarning =
  "Installation replaced: on-disk 2026.9.5 differs from running 2026.9.4; draining active work.";
const completedAtMs = Date.UTC(2026, 8, 19, 12);
const historyMessage = `Previous installation replacement (${new Date(completedAtMs).toISOString()}): ${reason}`;
const historyTitle = "Previous Gateway installation replacement";
const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
function expectFinding(findings: readonly HealthFinding[], finding: Partial<HealthFinding>) {
  expect(findings).toContainEqual(
    expect.objectContaining({ checkId: "core/doctor/gateway-health", ...finding }),
  );
}

beforeEach(async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("openclaw-doctor-replacement-"));
  mocks.callGateway.mockReset().mockResolvedValue({});
  mocks.buildGatewayProbeConnectionDetails
    .mockReset()
    .mockResolvedValue({ url: "ws://127.0.0.1:18789" });
  vi.spyOn(gatewayCall, "callGateway").mockImplementation(mocks.callGateway);
  vi.spyOn(gatewayCall, "buildGatewayProbeConnectionDetails").mockImplementation(
    mocks.buildGatewayProbeConnectionDetails,
  );
  mocks.hasActiveGatewayExecCredential.mockReset().mockResolvedValue(false);
  mocks.note.mockReset();
  const bootId = (await beginGatewayBootLifecycle(process.env, completedAtMs - 1_000)).id;
  await completeGatewayBootLifecycle(
    bootId,
    { outcome: "planned_restart", reason },
    process.env,
    completedAtMs,
  );
  await beginGatewayBootLifecycle(process.env, completedAtMs + 1_000);
});

describe("Doctor installation replacement diagnostics", () => {
  it.each([
    { ageMs: 0, count: 1, warns: true },
    { ageMs: 8 * 24 * 60 * 60_000, count: 1, warns: false },
    { ageMs: 2 * 24 * 60 * 60_000, count: 3, warns: true },
    { ageMs: 0, count: 1, warns: true, remote: true },
  ])(
    "reports recent or repeated crashes without marking the successor unhealthy ($ageMs/$count)",
    async ({ ageMs, count, warns, remote }) => {
      vi.stubEnv("OPENCLAW_PROFILE", "work");
      vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
      const detectedAtMs = Date.now() - ageMs;
      for (let index = 0; index < count; index++) {
        await beginGatewayBootLifecycle(process.env, detectedAtMs + index);
      }
      const cfg: OpenClawConfig = remote
        ? { gateway: { mode: "remote", remote: { url: "wss://gateway.example" } } }
        : {};
      if (remote) {
        mocks.callGateway.mockResolvedValue({
          recentCrashes: await readGatewayRecentCrashesAsync(),
        });
      }
      const findings = await collectGatewayHealthFindings({
        cfg,
        env: { ...process.env, OPENCLAW_PROFILE: "default" },
      });
      const crashFindings = findings.filter((finding) =>
        finding.message.startsWith("Gateway ended unexpectedly"),
      );
      expect(crashFindings).toHaveLength(warns ? 1 : 0);
      if (warns) {
        expect(crashFindings[0]).toMatchObject({
          severity: "warning",
          fixHint: expect.stringContaining(
            remote
              ? "Inspect `openclaw --profile default gateway call status`"
              : "Inspect `openclaw --profile default gateway status`",
          ),
        });
        const ctx = { runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() } };
        const result = await checkGatewayHealth({
          cfg,
          runtime: ctx.runtime,
          onFinding: (finding) => reportDoctorHealthFinding(ctx, finding),
        });
        expect(result.healthOk).toBe(true);
        showDoctorHealthSummary(ctx);
        const output = ctx.runtime.log.mock.calls.flat().join("\n");
        expect(output).toContain(`Gateway ended unexpectedly ${count} time(s)`);
        expect(output).toContain(
          remote
            ? "Inspect `openclaw --profile work gateway call status`"
            : "Inspect `openclaw --profile work gateway status`",
        );
        expect(ctx.runtime.error).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    { mode: "normal", profile: "work", cli: "openclaw --profile work" },
    { mode: "lint", profile: "default", cli: "openclaw --profile default" },
    { mode: "lint", profile: undefined, cli: "openclaw" },
  ])(
    "reports unavailable history with profile $profile without losing $mode health results",
    async ({ mode, profile, cli }) => {
      vi.stubEnv("OPENCLAW_PROFILE", mode === "normal" ? profile : "ambient");
      const env = { ...process.env, OPENCLAW_PROFILE: profile };
      const reported: HealthFinding[] = [];
      const scope = new AsyncWorkScope();
      const pending = scope.run(() =>
        mode === "lint"
          ? collectGatewayHealthFindings({ cfg: {}, env })
          : checkGatewayHealth({
              cfg: {},
              runtime,
              onFinding: (finding) => reported.push(finding),
            }),
      );
      scope.beginClose(new Error("History inspection deadline"));
      try {
        const result = await pending;
        expect(mode === "lint" ? result : reported).toContainEqual(
          expect.objectContaining({
            message: `${mode === "normal" ? "Gateway crashes: " : ""}Gateway crash history unavailable: History inspection deadline`,
            fixHint: `Inspect \`${cli} gateway status --deep\` using the same profile and account.`,
          }),
        );
        const message =
          "Previous installation replacement unavailable: History inspection deadline";
        if (mode === "lint") {
          expect(result).toContainEqual(expect.objectContaining({ severity: "warning", message }));
        } else {
          expect(result).toMatchObject({ healthOk: true });
          expect(reported).toContainEqual(
            expect.objectContaining({ message: `${historyTitle}: ${message}` }),
          );
        }
      } finally {
        await scope.drain();
      }
    },
  );

  it.each(["timeout", "port-held"] as const)(
    "prints one scoped next step after %s",
    async (waitOutcome) => {
      vi.stubEnv("OPENCLAW_PROFILE", "work");
      vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
      vi.spyOn(readiness, "waitForGatewayDiagnosticReadiness").mockResolvedValueOnce({
        healthy: false,
        waitOutcome,
        probeError:
          waitOutcome === "port-held"
            ? "Gateway port 18789 is held by another process. Inspect it with openclaw gateway status --deep; stop the conflicting listener or choose another Gateway port."
            : "Readiness probe expired",
        runtime: { status: "running", pid: 42 },
        portUsage: { port: 18789, status: "busy", listeners: [], hints: [] },
        staleGatewayPids: [],
      });
      const ctx = { runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() } };
      await checkGatewayHealth({
        cfg: {},
        runtime: ctx.runtime,
        onFinding: (finding) => reportDoctorHealthFinding(ctx, finding),
      });
      showDoctorHealthSummary(ctx);
      const output = ctx.runtime.log.mock.calls.flat().join("\n");
      expect(output).toContain(
        waitOutcome === "port-held"
          ? "Gateway port 18789 is held by another process. Stop the conflicting listener or choose another Gateway port."
          : "Readiness probe expired",
      );
      expect(output).toContain("openclaw --profile work gateway status --deep");
      expect(output.match(/gateway status --deep/g)).toHaveLength(1);
      expect(mocks.callGateway).not.toHaveBeenCalled();
    },
  );

  it("keeps remote status advice on the configured Gateway", async () => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
    const cfg: OpenClawConfig = {
      gateway: { mode: "remote", remote: { url: "wss://gateway.example" } },
    };
    mocks.callGateway.mockResolvedValueOnce({ runtimeVersion: "0.0.1" });
    await checkGatewayHealth({ cfg, runtime });
    expect(mocks.note).toHaveBeenCalledWith(
      expect.stringContaining("openclaw --profile work gateway call status"),
      "OpenClaw version mismatch",
    );
    mocks.callGateway.mockRejectedValueOnce(new Error("Gateway unavailable"));
    const reported: HealthFinding[] = [];
    await checkGatewayHealth({ cfg, runtime, onFinding: (finding) => reported.push(finding) });
    expectFinding(reported, {
      fixHint: expect.stringContaining("openclaw --profile work gateway call status"),
    });
  });

  it("keeps the selected profile in Gateway inspection commands after a failed probe", async () => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
    mocks.callGateway.mockRejectedValue(new Error("Gateway unavailable"));
    const reported: HealthFinding[] = [];
    await checkGatewayHealth({ cfg: {}, runtime, onFinding: (finding) => reported.push(finding) });
    expectFinding(reported, {
      fixHint: expect.stringContaining("openclaw --profile work gateway status --deep"),
    });

    const findings = await collectGatewayHealthFindings({
      cfg: {},
      env: { ...process.env, OPENCLAW_PROFILE: "default" },
    });
    expectFinding(findings, {
      fixHint: expect.stringContaining(
        "`openclaw --profile default gateway status --deep`, or run `openclaw --profile default doctor`",
      ),
    });
  });

  it.each([true, false])(
    "reports historical replacement without changing current health (reachable: %s)",
    async (reachable) => {
      if (!reachable) {
        mocks.callGateway.mockRejectedValue(new Error("Gateway unavailable"));
      }
      const result = await checkGatewayHealth({ cfg: {}, runtime });

      expect(result.healthOk).toBe(reachable);
      expect(mocks.note).toHaveBeenCalledWith(historyMessage, historyTitle);
    },
  );

  it.each(["offline", "unprepared", "exec", "replaced"])(
    "preserves lint history when the current probe is %s",
    async (probe) => {
      if (probe === "replaced") {
        mocks.callGateway.mockResolvedValue({
          installationReplacementWarning,
          modelReasoningWarning: "Model emitted hidden reasoning.",
        });
      }
      if (probe === "offline") {
        mocks.callGateway.mockRejectedValue(new Error("Gateway unavailable"));
      }
      if (probe === "unprepared") {
        mocks.buildGatewayProbeConnectionDetails.mockRejectedValue(
          new Error("Invalid Gateway URL"),
        );
      }
      if (probe === "exec") {
        mocks.hasActiveGatewayExecCredential.mockResolvedValue(true);
      }

      const findings = await collectGatewayHealthFindings({ cfg: {}, env: process.env });

      expectFinding(findings, { severity: "info", message: historyMessage });
      if (probe === "replaced") {
        expectFinding(findings, { severity: "warning", message: installationReplacementWarning });
        expectFinding(findings, {
          severity: "warning",
          message: "Model emitted hidden reasoning.",
          fixHint: "Set reasoning: true on the configured model, or choose a non-thinking model.",
        });
      } else {
        expectFinding(findings, { severity: "warning" });
      }
      if (probe === "unprepared" || probe === "exec") {
        expect(mocks.callGateway).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["normal", "lint"])(
    "does not attribute local history to remote %s checks",
    async (mode) => {
      const cfg: OpenClawConfig = {
        gateway: { mode: "remote", remote: { url: "wss://gateway.example" } },
      };
      if (mode === "lint") {
        expect(await collectGatewayHealthFindings({ cfg })).toEqual([]);
      } else {
        await checkGatewayHealth({ cfg, runtime });
        expect(mocks.note.mock.calls.map(([, title]) => title)).not.toContain(historyTitle);
      }
    },
  );
});
