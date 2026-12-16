import {
  ErrorCodes,
  errorShape,
  validateUpdateRunParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { formatInstallOwnerMessage, readInstallOwner } from "../../infra/install-owner.js";
import { resolveOcmUpdateManager } from "../../infra/ocm-update-client.js";
import { resolveOpenClawPackageRoot } from "../../infra/openclaw-root.js";
import { tryProcessCwd } from "../../infra/safe-cwd.js";
import { normalizeUpdateChannel } from "../../infra/update-channels.js";
import { inspectImmutableInstall } from "../../infra/update-immutable-install.js";
import { updateInstallationMismatch } from "../../update/installation-identity.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
import { assertValidParams } from "./validation.js";

export async function admitGatewayUpdateRequest(
  request: GatewayRequestHandlerOptions,
  installedRoot?: string | null,
) {
  const { params, respond, context } = request;
  if (!assertValidParams(params, validateUpdateRunParams, "update.run", respond)) {
    return null;
  }
  if (params.checkout && installedRoot) {
    const mismatch = await updateInstallationMismatch(params.checkout, installedRoot);
    if (mismatch) {
      respond(true, {
        runId: null,
        ok: false,
        code: "installation-mismatch",
        message: mismatch,
        result: { status: "skipped", reason: "installation-mismatch" },
      });
      return null;
    }
  }
  const authority = readGatewayRequestMutationAuthority(request);
  const root = await resolveOpenClawPackageRoot({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
    cwd: tryProcessCwd(),
  });
  const installOwner = await readInstallOwner(root);
  if (installOwner) {
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, formatInstallOwnerMessage(installOwner), {
        details: { reason: "host-owned-install", installOwner },
        retryable: false,
      }),
    );
    return null;
  }
  if (root && (await inspectImmutableInstall(root))) {
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, IMMUTABLE_UPDATE_GUIDANCE, {
        details: { reason: "immutable-native-updater-required" },
        retryable: false,
      }),
    );
    return null;
  }
  const channel = params.requester?.channel;
  const manager =
    !channel || isInternalMessageChannel(channel) ? await resolveOcmUpdateManager() : null;
  if (!manager?.canStart) {
    return params;
  }
  if (params.target) {
    respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        "This OCM version does not support an explicit Git update target.",
      ),
    );
    return null;
  }
  if (params.acceptCapabilities) {
    respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        "OCM owns this update and cannot apply capability consent. Run the update without --accept-capabilities.",
      ),
    );
    return null;
  }
  const run = await manager.start(authority.assertCurrent, {
    requested: params.channel,
    configured: normalizeUpdateChannel(context.getRuntimeConfig().update?.channel),
  });
  if (!run) {
    const message =
      "OCM cannot apply the selected update channel while preserving this installation type.";
    if (!params.channel) {
      throw new Error(message);
    }
    // An explicit switch needs a definitive no-run response to restore the saved channel.
    respond(true, {
      runId: null,
      ok: false,
      code: "ocm-channel-unsupported",
      message,
      result: { status: "skipped", reason: "ocm-channel-unsupported" },
    });
    return null;
  }
  respond(true, {
    runId: run.runId,
    ok: run.status === "running" || run.status === "succeeded" || run.status === "skipped",
    result: {
      status:
        run.status === "running" || run.status === "skipped"
          ? "skipped"
          : run.status === "succeeded"
            ? "ok"
            : "error",
      reason: run.reason,
    },
    ...(run.status === "running" ? { handoff: { status: "started" } } : {}),
    message: "OCM owns this update. Use the Update status view to follow its progress and result.",
  });
  return null;
}

const IMMUTABLE_UPDATE_GUIDANCE =
  "Run openclaw update as the root installation owner outside the Gateway service cgroup. Native immutable activation requires an explicitly enabled adoption record; use openclaw update recover --root <installation-root> for retained recovery. Gateway update.run cannot acquire that external updater authority.";
