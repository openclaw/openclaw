import { runChannelPluginStartupMaintenance } from "../channels/plugins/lifecycle-startup.js";
import { resolveDoctorChannelPreviewConfig } from "../commands/doctor/shared/preview-warnings.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { HealthFinding } from "./health-checks.js";

const CHANNEL_PREVIEW_WARNINGS_CHECK_ID = "core/doctor/channel-preview-warnings";

type DoctorStartupMaintenanceRuntime = {
  error: (message: string) => void;
  log: (message: string) => void;
};

function normalizeWarningMessage(warning: string): string {
  return warning.replace(/^-\s*/, "").trim();
}

function warningPath(warning: string): string | undefined {
  return warning.match(/^\s*-?\s*(channels\.[^\s:]+)/)?.[1];
}

export async function collectChannelPreviewWarningHealthFindings(params: {
  cfg: OpenClawConfig;
  allowExec?: boolean;
}): Promise<readonly HealthFinding[]> {
  const { collectChannelDoctorPreviewWarnings } =
    await import("../commands/doctor/shared/channel-doctor.js");
  const doctorFixCommand = "openclaw doctor --fix";
  const previewConfig = await resolveDoctorChannelPreviewConfig({
    cfg: params.cfg,
    env: process.env,
    allowExec: params.allowExec,
  });
  const warnings = await collectChannelDoctorPreviewWarnings({
    cfg: previewConfig.cfg,
    doctorFixCommand,
    env: process.env,
  });
  return warnings.map((warning): HealthFinding => {
    const path = warningPath(warning);
    return Object.assign(
      {
        checkId: CHANNEL_PREVIEW_WARNINGS_CHECK_ID,
        severity: "warning",
        message: normalizeWarningMessage(warning),
      } satisfies HealthFinding,
      path ? { path } : {},
      {
        requirement: "Configured channels should not emit doctor preview warnings.",
        fixHint: `Run \`${doctorFixCommand}\` if the channel warning recommends repair, or update the affected channel config manually.`,
      },
    );
  });
}

export async function maybeRunDoctorStartupChannelMaintenance(params: {
  cfg: OpenClawConfig;
  runtime: DoctorStartupMaintenanceRuntime;
  shouldRepair: boolean;
}): Promise<void> {
  if (!params.shouldRepair) {
    return;
  }
  await runChannelPluginStartupMaintenance({
    cfg: params.cfg,
    env: process.env,
    log: {
      info: (message) => params.runtime.log(message),
      warn: (message) => params.runtime.error(message),
    },
    trigger: "doctor-fix",
    logPrefix: "doctor",
  });
}
