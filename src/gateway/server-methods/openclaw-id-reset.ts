import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { isOpenClawIdEnabled } from "../../shared/openclaw-id-policy.js";
import type { ResetImpact } from "../../shared/openclaw-id-reset.js";
import { resolveOpenClawIdClientChannel } from "../openclaw-id/channel.js";
import { resetSchedulePreview } from "../openclaw-id/reset-schedule-preview.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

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
  const authority = readGatewayRequestMutationAuthority(opts);
  const live = await service.liveAuthority();
  if (!live?.reset.available()) {
    refuse(opts, "not_available", "Reset remote access needs OpenClaw ID v2 with Discovery");
    return;
  }
  const { action } = opts.params;
  try {
    switch (action) {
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
        authority.assertCurrent();
        opts.respond(true, await live.reset.start(() => authority.assertCurrent()));
        return;
      case "status":
        {
          const status = live.reset.status();
          const unknownCommands =
            status.state === "published" ? await service.unknownCommands() : undefined;
          const error =
            status.state === "publication_pending" && service.stopUnconfirmed()
              ? "Work that remote access started may still be running. OpenClaw keeps trying to stop it. You can also stop it in its chat."
              : undefined;
          opts.respond(true, {
            ...status,
            ...(unknownCommands ? { unknownCommands } : {}),
            ...(error ? { error } : {}),
          });
        }
        return;
      case "cancel":
        authority.assertCurrent();
        opts.respond(true, { cancelled: live.reset.cancel() });
        return;
      default:
        refuse(opts, "malformed", `unknown action ${String(action)}`);
    }
  } catch (error) {
    refuse(opts, "failed", error instanceof Error ? error.message : String(error));
  }
}
