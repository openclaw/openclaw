import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { isJobEnabled } from "../../cron/service/jobs-scheduling.js";
import { isOpenClawIdEnabled } from "../../shared/openclaw-id-policy.js";
import type { ResetImpact } from "../../shared/openclaw-id-reset.js";
import { resolveOpenClawIdClientChannel } from "../openclaw-id/channel.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export function resetSchedulePreview(
  counts: { enabled: number; disabled: number } | null,
  jobs: readonly { enabled: boolean }[] | undefined,
): ResetImpact["scheduledWork"] {
  if (!counts || !jobs) {
    return null;
  }
  const active = jobs.filter(isJobEnabled).length;
  if (active < counts.enabled || jobs.length - active < counts.disabled) {
    return null;
  }
  return { suspended: counts.enabled, retained: active - counts.enabled };
}

function refuse(opts: GatewayRequestHandlerOptions, code: string, detail: string) {
  opts.respond(
    false,
    undefined,
    errorShape(ErrorCodes.INVALID_REQUEST, detail, { details: { code } }),
  );
}

/** Full reset of remote trust. Only the computer running this claw can start or follow one. */
export async function handleOpenClawIdReset(opts: GatewayRequestHandlerOptions): Promise<void> {
  const service = opts.context.openclawIdService;
  if (!isOpenClawIdEnabled(opts.context.getRuntimeConfig().gateway?.openclawId) || !service) {
    opts.respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "OpenClaw ID is off"));
    return;
  }
  if (resolveOpenClawIdClientChannel(opts.client) !== "local_operator") {
    refuse(opts, "not_local", "Reset remote access only works on the computer running this claw");
    return;
  }
  const live = await service.liveAuthority();
  if (!live?.reset.available()) {
    refuse(opts, "not_available", "Reset remote access needs OpenClaw ID v2 with Discovery");
    return;
  }
  const params =
    opts.params && typeof opts.params === "object" ? (opts.params as Record<string, unknown>) : {};
  try {
    switch (params.action) {
      case "preview": {
        const impact = await service.resetImpact("local_operator");
        if ("ok" in impact && !impact.ok) {
          refuse(opts, impact.code ?? "refused", impact.detail ?? "Reset preview refused");
          return;
        }
        const preview: ResetImpact = {
          ...impact,
          scheduledWork: resetSchedulePreview(
            impact.scheduledWork,
            opts.context.cron.getLoadedJobs(),
          ),
        };
        opts.respond(true, { impact: preview });
        return;
      }
      case "start":
        opts.respond(true, await live.reset.start());
        return;
      case "status":
        opts.respond(true, live.reset.status());
        return;
      case "cancel":
        opts.respond(true, { cancelled: live.reset.cancel() });
        return;
      default:
        refuse(opts, "malformed", `unknown action ${String(params.action)}`);
    }
  } catch (error) {
    refuse(opts, "failed", error instanceof Error ? error.message : String(error));
  }
}
