import {
  buildClawHubTrustErrorDetails,
  ErrorCodes,
  errorShape,
  validateSkillsInstallParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { retainMutationAuthority } from "../../infra/mutation-authority.js";
import { getOrCreatePromise } from "../../shared/lazy-promise.js";
import { installSkillFromClawHub } from "../../skills/lifecycle/clawhub.js";
import { installSkill } from "../../skills/lifecycle/install.js";
import { installUploadedSkillArchive } from "../../skills/lifecycle/upload-install.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { captureGatewayClientUploadCommitGuard } from "../upload-policy.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import { resolveSkillsAgentWorkspace } from "./skills-workspace-handler.js";
import { defineValidatedGatewayHandler } from "./validation.js";

type ClawHubInstallResult = Awaited<ReturnType<typeof installSkillFromClawHub>>;

const clawHubInstallsInFlight = new Map<string, Promise<ClawHubInstallResult>>();

export const handleSkillsInstall = defineValidatedGatewayHandler(
  "skills.install",
  validateSkillsInstallParams,
  async (request) => {
    const { params: p, respond, context, client } = request;
    if ("source" in p && p.source === "plugin") {
      const origin = p.agentId ? resolveSkillsAgentWorkspace(p, context) : undefined;
      if (origin && !origin.ok) {
        respond(false, undefined, origin.error);
        return;
      }
      const cfg = origin?.cfg ?? context.getRuntimeConfig();
      const authority = readGatewayRequestMutationAuthority(request);
      try {
        const { installPluginSkillDependency } = await import("../../plugins/dependency-skills.js");
        const result = await installPluginSkillDependency({
          source: p.plugin,
          digest: p.digest,
          installId: p.installId,
          config: cfg,
          timeoutMs: p.timeoutMs,
          beforePersistentApply: () => authority.assertCurrent(),
        });
        respond(
          result.ok,
          result,
          result.ok ? undefined : errorShape(ErrorCodes.UNAVAILABLE, result.message),
        );
      } catch (error) {
        if (error instanceof SessionMutationAuthorizationChangedError) {
          respond(false, undefined, error.error);
          return;
        }
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.UNAVAILABLE,
            error instanceof Error ? error.message : "Plugin dependency installation failed.",
          ),
        );
      }
      return;
    }
    const resolved = resolveSkillsAgentWorkspace(p, context);
    if (!resolved.ok) {
      respond(false, undefined, resolved.error);
      return;
    }
    const { cfg, workspaceDir: workspaceDirRaw } = resolved;
    if ("source" in p && p.source === "clawhub") {
      const input = {
        workspaceDir: workspaceDirRaw,
        slug: p.slug,
        version: p.version,
        force: Boolean(p.force),
        logger: context.logGateway,
        config: cfg,
      };
      const key = JSON.stringify([
        input.workspaceDir,
        input.slug,
        input.version ?? null,
        input.force,
      ]);
      const result = await getOrCreatePromise(
        clawHubInstallsInFlight,
        key,
        () => installSkillFromClawHub(input),
        { evictOnSettled: true },
      );
      const errorDetails = result.ok ? undefined : buildClawHubTrustErrorDetails(result);
      respond(
        result.ok,
        result.ok
          ? {
              ok: true,
              message: `Installed ${result.slug}@${result.version}`,
              stdout: "",
              stderr: "",
              code: 0,
              slug: result.slug,
              version: result.version,
              targetDir: result.targetDir,
              ...(result.warning ? { warning: result.warning } : {}),
            }
          : result,
        result.ok
          ? undefined
          : errorShape(
              ErrorCodes.UNAVAILABLE,
              result.error,
              errorDetails ? { details: errorDetails } : undefined,
            ),
      );
      return;
    }
    if ("source" in p && p.source === "upload") {
      const uploadGuard = captureGatewayClientUploadCommitGuard({
        method: "skills.install",
        requestParams: p,
        client,
        context,
      });
      const assertCommitAllowed = uploadGuard ? retainMutationAuthority(uploadGuard) : undefined;
      try {
        const result = await installUploadedSkillArchive({
          uploadId: p.uploadId,
          slug: p.slug,
          force: Boolean(p.force),
          sha256: p.sha256,
          timeoutMs: p.timeoutMs,
          workspaceDir: workspaceDirRaw,
          config: cfg,
          log: context.logGateway,
          beforePersistentApply: assertCommitAllowed,
        });
        if (result.ok) {
          respond(true, result, undefined);
          return;
        }
        assertCommitAllowed?.();
        const errorCode =
          result.errorKind === "invalid-request"
            ? ErrorCodes.INVALID_REQUEST
            : ErrorCodes.UNAVAILABLE;
        respond(
          false,
          { ok: false, error: result.error, errorCode },
          errorShape(errorCode, result.error),
        );
      } catch (error) {
        if (!(error instanceof SessionMutationAuthorizationChangedError)) {
          throw error;
        }
        respond(false, undefined, error.error);
      }
      return;
    }
    const result = await installSkill({
      workspaceDir: workspaceDirRaw,
      agentId: resolved.agentId,
      skillName: p.name,
      installId: p.installId,
      timeoutMs: p.timeoutMs,
      config: cfg,
    });
    respond(
      result.ok,
      result,
      result.ok ? undefined : errorShape(ErrorCodes.UNAVAILABLE, result.message),
    );
  },
);
