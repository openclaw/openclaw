import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { note } from "../../packages/terminal-core/src/note.js";
import { formatCliCommand } from "../cli/command-format.js";
import { resolveIsNixMode, resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasConfiguredSecretInput } from "../config/types.secrets.js";
import {
  findStaleOpenClawUpdateLaunchdJobs,
  isLaunchAgentEnabled,
  isLaunchAgentLoaded,
  launchAgentPlistExists,
  resolveLaunchAgentLabel,
} from "../daemon/launchd.js";
import { mergeGatewayServiceEnv } from "../daemon/service-env-merge.js";
import { resolveGatewayService } from "../daemon/service.js";
import { formatErrorMessage } from "../infra/errors.js";
import { redactSupportDiagnosticLine } from "../logging/diagnostic-support-redaction.js";
import { runExec } from "../process/exec.js";
import { shortenHomePath } from "../utils.js";
import type { DoctorPrompter } from "./doctor-prompter.js";
import {
  confirmDoctorServiceRepair,
  hasOperatorDisabledGateway,
} from "./doctor-service-repair-policy.js";

const DOCTOR_LAUNCHCTL_TIMEOUT_MS = 5_000;

function collectMacLaunchAgentOverrideWarning(): string | null {
  if (process.platform !== "darwin") {
    return null;
  }
  const markerPath = path.join(resolveStateDir(), "disable-launchagent");
  if (!fs.existsSync(markerPath)) {
    return null;
  }

  const displayMarkerPath = shortenHomePath(markerPath);
  return [
    `- LaunchAgent writes are disabled via ${displayMarkerPath}.`,
    "- To restore default behavior:",
    `  rm ${displayMarkerPath}`,
  ].join("\n");
}

async function isDisabledMacGateway(env: NodeJS.ProcessEnv): Promise<boolean> {
  return (
    process.platform === "darwin" &&
    (await launchAgentPlistExists(env)) &&
    !(await isLaunchAgentLoaded({ env })) &&
    !(await isLaunchAgentEnabled({ env }))
  );
}

export async function offerToStartDisabledMacGateway(prompter: DoctorPrompter) {
  const { canPrompt, shouldRepair, updateInProgress } = prompter.repairMode;
  if (!canPrompt || shouldRepair || updateInProgress) {
    return;
  }
  // Repairs have finished. Offer to start only the Gateway that is still intentionally off.
  if (
    (await hasOperatorDisabledGateway(process.env)) &&
    (await isDisabledMacGateway(process.env)) &&
    (await prompter.confirmRuntimeRepair({
      message: "The Gateway is off. Turn it back on?",
      initialValue: false,
      requiresInteractiveConfirmation: true,
    }))
  ) {
    const { runDaemonStart } = await import("../cli/daemon-cli/lifecycle.js");
    await runDaemonStart();
  }
}

/** Diagnose persistent disablement without starting the service during maintenance. */
export async function noteMacDisabledGatewayLaunchAgent(env: NodeJS.ProcessEnv = process.env) {
  if (!(await isDisabledMacGateway(env))) {
    return;
  }
  const label = resolveLaunchAgentLabel(env);
  const labelEnv = env.OPENCLAW_LAUNCHD_LABEL?.trim() ? `OPENCLAW_LAUNCHD_LABEL=${label} ` : "";
  const start = `${labelEnv}${formatCliCommand("openclaw gateway start", env)}`;
  if (await hasOperatorDisabledGateway(env)) {
    note(`You turned the Gateway off. To start it again, run ${start}.`, "Gateway (macOS)");
    return;
  }
  note(
    [
      `Gateway LaunchAgent ${label} is installed but unloaded and disabled in launchd.`,
      "A terminated update helper can leave it disabled across logins. Doctor does not automatically re-enable it.",
      `After verifying the installation is safe to run, use ${start} to re-enable and start it. Keep the same state/config overrides.`,
      `If an update was interrupted or installation safety is uncertain, run ${formatCliCommand("openclaw update", env)} or ${formatCliCommand("openclaw doctor", env)} and ${formatCliCommand("openclaw triage", env)} before starting it.`,
    ].join("\n"),
    "Gateway (macOS)",
  );
}

async function collectMacStaleOpenClawUpdateLaunchdJobsWarning(): Promise<string | null> {
  if (process.platform !== "darwin") {
    return null;
  }
  const baseEnv = process.env;
  const service = resolveGatewayService();
  const command = await service.readCommand(baseEnv).catch(() => null);
  const scanEnv = mergeGatewayServiceEnv(baseEnv, command);
  let jobs: Awaited<ReturnType<typeof findStaleOpenClawUpdateLaunchdJobs>>;
  try {
    jobs = await findStaleOpenClawUpdateLaunchdJobs(scanEnv);
  } catch (error) {
    const detail = redactSupportDiagnosticLine(formatErrorMessage(error), {
      env: scanEnv,
      stateDir: resolveStateDir(scanEnv),
    });
    return `Could not inspect stale OpenClaw updater launchd jobs: ${detail}; interrupted-update leftovers were NOT checked. Check launchctl availability and rerun ${formatCliCommand("openclaw doctor", baseEnv)}.`;
  }
  if (jobs.length === 0) {
    return null;
  }

  return [
    "- Stale OpenClaw updater launchd job(s) detected.",
    ...jobs.map((job) => {
      const exitStatus =
        job.lastExitStatus !== undefined ? `, last exit ${job.lastExitStatus}` : "";
      const pid = job.pid !== undefined ? `, pid ${job.pid}` : "";
      return `- ${job.label}${pid}${exitStatus}`;
    }),
    "- Fix after confirming no update is running:",
    "  launchctl remove <label>",
    `  ${formatCliCommand("openclaw gateway restart")}`,
  ].join("\n");
}

async function launchctlGetenv(name: string): Promise<string | undefined> {
  try {
    const result = await runExec("/bin/launchctl", ["getenv", name], {
      logOutput: false,
      timeoutMs: DOCTOR_LAUNCHCTL_TIMEOUT_MS,
    });
    return normalizeOptionalString(result.stdout);
  } catch {
    return undefined;
  }
}

async function collectMacLaunchctlGatewayEnvOverrideWarning(
  cfg: OpenClawConfig,
): Promise<string | null> {
  if (process.platform !== "darwin") {
    return null;
  }
  if (
    ![
      cfg.gateway?.auth?.token,
      cfg.gateway?.auth?.password,
      cfg.gateway?.remote?.token,
      cfg.gateway?.remote?.password,
    ].some((credential) => hasConfiguredSecretInput(credential, cfg.secrets?.defaults))
  ) {
    return null;
  }

  const envToken = await launchctlGetenv("OPENCLAW_GATEWAY_TOKEN");
  const envPassword = await launchctlGetenv("OPENCLAW_GATEWAY_PASSWORD");
  if (!envToken && !envPassword) {
    return null;
  }

  return [
    "- Host-wide launchctl gateway auth overrides detected.",
    "- Current managed Gateway installs do not need these values unless config intentionally references the env var.",
    envToken
      ? "- `OPENCLAW_GATEWAY_TOKEN` is set; explicit environment URL or node-host targets can use a different token than gateway.auth.token."
      : undefined,
    envPassword
      ? "- `OPENCLAW_GATEWAY_PASSWORD` is set; explicit environment URL or node-host targets can use a different password than gateway.auth.password."
      : undefined,
    "- Clear overrides and restart the app/gateway:",
    envToken ? "  launchctl unsetenv OPENCLAW_GATEWAY_TOKEN" : undefined,
    envPassword ? "  launchctl unsetenv OPENCLAW_GATEWAY_PASSWORD" : undefined,
  ]
    .filter((line): line is string => Boolean(line))
    .join("\n");
}

export async function noteMacGatewayPlatformWarnings(
  cfg: OpenClawConfig,
  prompter?: DoctorPrompter,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (process.platform !== "darwin") {
    return;
  }
  for (const warning of await collectGatewayPlatformWarnings(cfg)) {
    note(warning, "Gateway (macOS)");
  }
  if (resolveIsNixMode(env) || cfg.gateway?.mode === "remote") {
    return;
  }
  const { inspectLaunchAgentEnvironmentQuotes } =
    await import("../daemon/launchd-service-files.js");
  const { withGatewayServiceOperationLock } = await import("../daemon/service-operation-lock.js");
  const { resolveNodeServiceIdentityEnvironment } = await import("../daemon/constants.js");
  for (const [kind, serviceEnv] of [
    ["gateway", env],
    ["node", { ...env, ...resolveNodeServiceIdentityEnvironment(env) }],
  ] as const) {
    try {
      await withGatewayServiceOperationLock(serviceEnv, async (assertCurrent) => {
        const inspected = await inspectLaunchAgentEnvironmentQuotes(serviceEnv);
        if (!inspected) {
          return;
        }
        note(
          `${inspected.filePath}: values have wrapping double quotes (${inspected.keys.join(", ")}). These may be legacy corruption or intentional data. Run interactive ${formatCliCommand("openclaw doctor", env)} to review removal; values are never displayed.`,
          "Service environment",
        );
        if (
          !prompter ||
          !(await confirmDoctorServiceRepair(prompter, {
            message: `Back up ${kind} service env and remove one outer double-quote pair from ${inspected.keys.join(", ")}? Only approve if these quotes are unintended.`,
            initialValue: false,
            requiresInteractiveConfirmation: true,
          }))
        ) {
          return;
        }
        const backup = await inspected.repair(assertCurrent);
        note(
          `Repaired ${inspected.keys.join(", ")}. Backup: ${backup}. Restart with ${formatCliCommand(`openclaw ${kind} restart`, env)} to apply. If your shell inherited the quoted values, correct it before reinstalling.`,
          "Service environment",
        );
      });
    } catch {
      note(
        `Could not inspect or repair the ${kind} service env. Existing files and any .quotes-*.bak recovery copy were retained; check permissions and rerun doctor.`,
        "Service environment",
      );
    }
  }
}

export async function collectGatewayPlatformWarnings(
  cfg: OpenClawConfig,
): Promise<readonly string[]> {
  if (process.platform === "linux") {
    if (cfg.gateway?.mode === "remote" || resolveIsNixMode()) {
      return [];
    }
    const { auditGatewayServiceConfig, SERVICE_AUDIT_CODES } =
      await import("../daemon/service-audit.js");
    // Unit-only audit keeps effective settings and file fallback at their owner;
    // no executable or Gateway credentials need to be resolved for this check.
    const audit = await auditGatewayServiceConfig({ env: process.env, command: null });
    return audit.issues
      .filter(
        (issue) =>
          issue.code === SERVICE_AUDIT_CODES.systemdKillModeControlGroup ||
          issue.code === SERVICE_AUDIT_CODES.systemdKillModeProcessOrNone ||
          issue.repair === "host",
      )
      .map((issue) =>
        issue.repair === "host"
          ? `${issue.message} (${issue.detail})`
          : [
              issue.detail ? `${issue.message} (${issue.detail})` : issue.message,
              // Structured Doctor keeps this second line in fixHint, so triage
              // message truncation cannot discard the supported repair command.
              `Run ${formatCliCommand("openclaw gateway install --force")} only after verification; inspect drop-ins separately.`,
            ].join("\n"),
      );
  }
  return [
    collectMacLaunchAgentOverrideWarning(),
    await collectMacStaleOpenClawUpdateLaunchdJobsWarning(),
    await collectMacLaunchctlGatewayEnvOverrideWarning(cfg),
  ].filter((warning): warning is string => Boolean(warning));
}

export function noteStartupOptimizationHints(env: NodeJS.ProcessEnv = process.env) {
  const platform = process.platform;
  if (platform === "win32") {
    return;
  }
  const arch = os.arch();
  const totalMemBytes = os.totalmem();
  const isArmHost = arch === "arm" || arch === "arm64";
  const isLowMemoryLinux =
    platform === "linux" && totalMemBytes > 0 && totalMemBytes <= 8 * 1024 ** 3;
  const isStartupTuneTarget = platform === "linux" && (isArmHost || isLowMemoryLinux);
  if (!isStartupTuneTarget) {
    return;
  }

  const compileCache = normalizeOptionalString(env.NODE_COMPILE_CACHE) ?? "";
  const disableCompileCache = normalizeOptionalString(env.NODE_DISABLE_COMPILE_CACHE) ?? "";
  const noRespawn = normalizeOptionalString(env.OPENCLAW_NO_RESPAWN) ?? "";
  const lines: string[] = [];

  if (!compileCache) {
    lines.push(
      "- NODE_COMPILE_CACHE is not set; repeated CLI runs can be slower on small hosts (Raspberry Pi/VM).",
    );
  } else if (/^\/(?:private\/)?tmp(?:\/|$)/.test(compileCache)) {
    lines.push(
      "- NODE_COMPILE_CACHE points to /tmp; use /var/tmp so cache survives reboots and warms startup reliably.",
    );
  }

  if (disableCompileCache) {
    lines.push("- NODE_DISABLE_COMPILE_CACHE is set; startup compile cache is disabled.");
  }

  if (noRespawn !== "1") {
    lines.push(
      "- OPENCLAW_NO_RESPAWN is not set to 1; set it when you want routine gateway restarts to stay in-process instead of handing off to a managed supervisor.",
    );
  }

  if (lines.length === 0) {
    return;
  }

  const suggestions = [
    "- Suggested env for low-power hosts:",
    "  export NODE_COMPILE_CACHE=/var/tmp/openclaw-compile-cache",
    "  mkdir -p /var/tmp/openclaw-compile-cache",
    "  export OPENCLAW_NO_RESPAWN=1",
    disableCompileCache ? "  unset NODE_DISABLE_COMPILE_CACHE" : undefined,
  ].filter((line): line is string => Boolean(line));

  note([...lines, ...suggestions].join("\n"), "Startup optimization");
}
