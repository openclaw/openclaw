import { normalizeOptionalString as resolveOptionalStringParam } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  validateAgentsCreateParams,
  validateAgentsDeleteParams,
  validateAgentsUpdateParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { validateAgentIdInput } from "../../agents/agent-create.js";
import { AgentCreationAccessError, creationAccess } from "../../agents/agent-creation-access.js";
import { AgentSharedStoreOwnerError } from "../../agents/agent-delete-databases.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import {
  createAgentIdentityConfig,
  normalizeIdentityForFile,
  sanitizeAgentIdentityLine,
} from "../../agents/identity-file.js";
import { resolveAgentIdentity } from "../../agents/identity.js";
import { getAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import { DEFAULT_IDENTITY_FILENAME, ensureAgentWorkspace } from "../../agents/workspace.js";
import { applyAgentConfig } from "../../commands/agents.config.js";
import {
  AgentDeletionTargetsPendingError,
  assertAgentDeletionTargetsUnchanged,
} from "../../config/agent-workspace-roster-transition.js";
import {
  attachRuntimeConfigWriteApplication,
  createRuntimeConfigWriteApplication,
} from "../../config/runtime-write-application.js";
import { resolveAgentMainSessionKey } from "../../config/sessions/main-session.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { redactToolDetail } from "../../logging/redact.js";
import {
  captureGatewayRootWorkAdmissionContinuationScope,
  runWithGatewayDetachedWorkContinuation,
} from "../../process/gateway-work-admission.js";
import { normalizeAgentIdStrict } from "../../routing/session-key.js";
import { resolveUserPath } from "../../utils.js";
import { readGatewayDeviceSourceAuthority } from "../device-revocation.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { reviveAgentDatabasesAfterConfigCommit } from "../server-reload-agent-databases.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { startSlowRequestDiagnostics } from "../slow-request-diagnostics.js";
import { captureGatewayClientUploadCommitGuard } from "../upload-policy.js";
import { agentAvatarGenerateHandler } from "./agents-avatar.js";
import {
  AgentConfigPreconditionError,
  AgentModelSelectionError,
  createAgentConfigEntry,
  isConfiguredAgent,
  isImplicitAgentModelUpdate,
  updateAgentConfigEntry,
  validateAgentModelSelectionUpdate,
} from "./agents-config-mutations.js";
import { AgentSharedAuthStoreOwnerError, deleteGatewayAgent } from "./agents-delete.js";
import {
  agentFileHandlers,
  buildIdentityMarkdownOrRespondUnsafe,
  writeWorkspaceFileOrRespond,
} from "./agents-files.js";
import {
  prepareAgentOnboarding,
  completeAgentOnboarding,
  startAgentOnboardingConversation,
  type PreparedAgentOnboarding,
} from "./agents-onboarding.js";
import { isSyntheticGatewayCaller } from "./gateway-personal-caller.js";
import {
  captureLocalStateMutationGuard,
  localStateOwnerChangedError,
} from "./local-state-owner.js";
import { respondError } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers, RespondFn } from "./types.js";
import { assertValidParams } from "./validation.js";

function respondAgentNotFound(respond: RespondFn, agentId: string): void {
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `agent "${agentId}" not found`));
}

function createAgentConfigApplication(respond: RespondFn) {
  const application = createRuntimeConfigWriteApplication(
    captureGatewayRootWorkAdmissionContinuationScope()?.run,
  );
  return {
    attach: <T extends object>(options: T) =>
      attachRuntimeConfigWriteApplication(options, application),
    confirm: async (onUnconfirmed?: (message: string) => void) => {
      const outcome = application.claimed ? await application.result : "unclaimed";
      if (outcome === "applied") {
        return true;
      }
      // A busy plugin reload holds every saved change, including ones that need no reload.
      // The reloader retries on its own, so name the wait instead of asking for a restart.
      let failure;
      if (typeof outcome === "object") {
        const deferred = {
          ...outcome,
          reason: redactToolDetail(outcome.reason),
          appliesWhen: redactToolDetail(outcome.appliesWhen),
        };
        failure = errorShape(
          ErrorCodes.UNAVAILABLE,
          `Agent configuration saved but deferred: ${deferred.reason} ${deferred.appliesWhen}`,
          { details: { application: deferred } },
        );
      } else {
        failure = errorShape(
          ErrorCodes.UNAVAILABLE,
          `Agent configuration was saved but its application to the active Gateway was not confirmed (${outcome}); run config.get, then apply the saved config or restart the Gateway.`,
        );
      }
      if (onUnconfirmed) {
        onUnconfirmed(failure.message);
      } else {
        respond(false, undefined, failure);
      }
      return false;
    },
  };
}

function bindInheritedAccess(options: GatewayRequestHandlerOptions) {
  const { client, context } = options;
  const sourceCurrent = readGatewayDeviceSourceAuthority(options.hasCurrentClientAuthority);
  if (
    !sourceCurrent ||
    !client?.connId ||
    !client.internal?.authenticatedOperator ||
    client.internal.remoteIngressPrincipal ||
    client.connect.role !== "operator" ||
    !client.connect.scopes?.includes("operator.admin")
  ) {
    throw new AgentCreationAccessError(
      "Inheriting working access requires a direct operator with admin access.",
    );
  }
  const authority = readGatewayRequestMutationAuthority(options);
  const assertCurrent = () => {
    authority.assertCurrent();
    if (!sourceCurrent() || client.invalidated || client.connectionSignal?.aborted) {
      throw new AgentCreationAccessError("The direct operator connection is no longer current.");
    }
  };
  assertCurrent();
  const cfg = context.getRuntimeConfig();
  const requestedId = options.params.agentId ?? options.params.name;
  if (typeof requestedId === "string" && isConfiguredAgent(cfg, requestedId)) {
    throw new AgentCreationAccessError("Access presets apply only to new agents.");
  }
  creationAccess(cfg, "inherit-main");
  return assertCurrent;
}

export const agentsHandlers: GatewayRequestHandlers = {
  "agents.avatar.generate": agentAvatarGenerateHandler,
  "agents.create": async (options) => {
    const { params, respond, client, context } = options;
    using diagnostics = startSlowRequestDiagnostics<
      | "preflight"
      | "inference"
      | "persistAgent"
      | "reviveDatabases"
      | "applyConfig"
      | "createChat"
      | "response"
    >(context.logGateway, "slow agent create", "agents.create", "preflight");
    if (!assertValidParams(params, validateAgentsCreateParams, "agents.create", respond)) {
      return;
    }

    if (params.accessPreset && isSyntheticGatewayCaller(client)) {
      return respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "Working access requires a direct operator.",
      );
    }
    let assertPresetCurrent = readGatewayRequestMutationAuthority(options).assertCurrent;
    if (params.accessPreset === "inherit-main") {
      try {
        assertPresetCurrent = bindInheritedAccess(options);
      } catch (error) {
        if (error instanceof AgentCreationAccessError) {
          return respondError(respond, ErrorCodes.INVALID_REQUEST, error.message);
        }
        throw error;
      }
    }
    let assertOwnerCurrent: (() => void) | undefined;
    try {
      assertOwnerCurrent = params.expectedOwnerId
        ? captureLocalStateMutationGuard(params.expectedOwnerId, options)
        : undefined;
    } catch (error) {
      respond(false, undefined, localStateOwnerChangedError(error));
      return;
    }
    let preparation: PreparedAgentOnboarding | undefined;
    if (params.onboarding) {
      const identity = validateAgentIdInput(params.agentId ?? params.name, {
        displayName: params.name,
      });
      if (!identity.ok) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, identity.message));
        return;
      }
      try {
        diagnostics?.mark("inference");
        preparation = await prepareAgentOnboarding(options, identity.agentId, params);
      } catch (error) {
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatErrorMessage(error)));
        return;
      }
    }
    const application = createAgentConfigApplication(respond);
    try {
      diagnostics?.mark("persistAgent");
      const result = await createAgentConfigEntry(
        {
          name: params.name,
          accessPreset: params.accessPreset ?? "restricted",
          ...(params.agentId ? { entry: { id: params.agentId, name: params.name } } : {}),
          workspace: params.workspace,
          model: params.model,
          emoji: params.emoji,
          avatar: params.avatar,
          beforePersistentApply: () => {
            assertOwnerCurrent?.();
            assertPresetCurrent();
            preparation?.assertAuthorityCurrent();
          },
          assertBeforePublish: () => {
            assertPresetCurrent();
            preparation?.assertCurrent();
          },
          ...(preparation ? { expectedConfigHash: preparation.expectedConfigHash } : {}),
          assertIdentityInputAllowed: captureGatewayClientUploadCommitGuard({
            method: "agents.create",
            requestParams: params,
            client,
            context,
          }),
        },
        application.attach({}),
      );
      if (result.status === "error") {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, result.message));
        return;
      }
      diagnostics?.mark("reviveDatabases");
      await reviveAgentDatabasesAfterConfigCommit([result.agentId], (message) =>
        context.logGateway.warn(message),
      );
      diagnostics?.mark("applyConfig");
      let applicationError: string | undefined;
      const applied = await application.confirm(
        preparation
          ? (message) => {
              applicationError = message;
            }
          : undefined,
      );
      if (!applied && !preparation) {
        return;
      }
      if (applied) {
        diagnostics?.mark("createChat");
      }
      let onboarding = preparation
        ? applicationError
          ? {
              status: "error" as const,
              sessionKey: resolveAgentMainSessionKey({
                cfg: context.getRuntimeConfig(),
                agentId: result.agentId,
              }),
              error: applicationError,
            }
          : await completeAgentOnboarding(options, result.agentId)
        : undefined;
      let onboardingOperatorAuthority:
        | Awaited<ReturnType<typeof prepareGatewayOperatorRunAuthority>>
        | undefined;
      if (onboarding?.status === "completed" && client) {
        try {
          onboardingOperatorAuthority = await prepareGatewayOperatorRunAuthority({
            client,
            context,
            hasCurrentClientAuthority: options.hasCurrentClientAuthority,
          });
          if (!onboardingOperatorAuthority) {
            throw new Error("Could not retain operator authority for the agent's first turn.");
          }
        } catch (error) {
          onboarding = {
            status: "error",
            sessionKey: onboarding.sessionKey,
            error: formatErrorMessage(error),
          };
        }
      }
      diagnostics?.mark("response");
      respond(
        true,
        {
          ok: true,
          agentId: result.agentId,
          name: result.name,
          workspace: result.workspace,
          agentDir: result.agentDir,
          ...(result.model ? { model: result.model } : {}),
          ...(onboarding ? { onboarding } : {}),
        },
        undefined,
      );
      if (onboarding?.status === "completed" && (!client || onboardingOperatorAuthority)) {
        const onboardingOptions =
          client && onboardingOperatorAuthority
            ? {
                ...options,
                client: {
                  ...client,
                  internal: {
                    ...client.internal,
                    operatorRunAuthority: onboardingOperatorAuthority.authority,
                  },
                },
              }
            : options;
        void runWithGatewayDetachedWorkContinuation(async () => {
          try {
            await startAgentOnboardingConversation(
              onboardingOptions,
              result.agentId,
              onboarding.sessionKey,
            );
          } finally {
            onboardingOperatorAuthority?.release();
          }
        }, "agents:create-onboarding").catch((error: unknown) => {
          context.logGateway.warn(
            `could not start onboarding for agent ${result.agentId}: ${formatErrorMessage(error)}`,
          );
        });
      }
    } catch (error) {
      if (error instanceof AgentCreationAccessError) {
        return respondError(respond, ErrorCodes.INVALID_REQUEST, error.message);
      }
      if (error instanceof SessionMutationAuthorizationChangedError) {
        respond(false, undefined, error.error);
        return;
      }
      throw error;
    }
  },
  "agents.update": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateAgentsUpdateParams, "agents.update", respond)) {
      return;
    }

    const assertUploadCurrent = captureGatewayClientUploadCommitGuard({
      method: "agents.update",
      requestParams: params,
      client,
      context,
    });
    let identityPublished = false;
    const assertUploadAllowed = () => {
      if (!identityPublished) {
        assertUploadCurrent?.();
      }
    };
    const cfg = context.getRuntimeConfig();
    const normalized = normalizeAgentIdStrict(params.agentId);
    if (!normalized.ok) {
      respondAgentNotFound(respond, params.agentId);
      return;
    }
    const agentId = normalized.value;
    const workspace = resolveOptionalStringParam(params.workspace);
    const workspaceDir = workspace ? resolveUserPath(workspace) : undefined;

    const model = params.model === null ? null : resolveOptionalStringParam(params.model);

    const name = resolveOptionalStringParam(params.name);
    const safeName = name ? sanitizeAgentIdentityLine(name) : undefined;

    const identity = createAgentIdentityConfig({
      name: safeName,
      emoji: params.emoji,
      avatar: params.avatar,
    });
    const hasIdentityFields = Boolean(identity);

    const agentConfigUpdate: Parameters<typeof updateAgentConfigEntry>[0] = {
      agentId,
      ...(safeName ? { name: safeName } : {}),
      ...(workspaceDir ? { workspace: workspaceDir } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(params.agentRuntime ? { agentRuntime: params.agentRuntime } : {}),
      ...(identity ? { identity } : {}),
    };
    const selectionError = validateAgentModelSelectionUpdate(params);
    if (selectionError) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, selectionError));
      return;
    }
    const configured = isConfiguredAgent(cfg, agentId);
    if (!configured && !isImplicitAgentModelUpdate(cfg, agentConfigUpdate)) {
      respondAgentNotFound(respond, agentId);
      return;
    }
    const nextConfig = configured ? applyAgentConfig(cfg, agentConfigUpdate) : cfg;
    const application = createAgentConfigApplication(respond);

    try {
      let ensuredWorkspace: Awaited<ReturnType<typeof ensureAgentWorkspace>> | undefined;
      if (workspaceDir) {
        await assertAgentDeletionTargetsUnchanged(cfg, nextConfig);
        const skipBootstrap = Boolean(nextConfig.agents?.defaults?.skipBootstrap);
        ensuredWorkspace = await ensureAgentWorkspace({
          dir: workspaceDir,
          guard: { assertHost: assertUploadAllowed },
          ensureBootstrapFiles: !skipBootstrap,
          skipOptionalBootstrapFiles: nextConfig.agents?.defaults?.skipOptionalBootstrapFiles,
        });
      }

      const persistedIdentity = normalizeIdentityForFile(resolveAgentIdentity(nextConfig, agentId));
      if (persistedIdentity && (workspaceDir || hasIdentityFields)) {
        const identityWorkspaceDir = resolveAgentWorkspaceDir(nextConfig, agentId);
        const previousWorkspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
        const fallbackWorkspaceDir =
          workspaceDir && identityWorkspaceDir !== previousWorkspaceDir
            ? previousWorkspaceDir
            : undefined;
        // A workspace service may be replaced while the identity read is awaiting I/O.
        // Keep both the source and destination pinned for this read/merge/write.
        const workspaceAccess = [
          identityWorkspaceDir,
          ...(fallbackWorkspaceDir ? [fallbackWorkspaceDir] : []),
        ].map((dir) => [dir, getAgentWorkspaceAccess(dir)] as const);
        const assertWorkspaceAccessCurrent = () => {
          assertUploadAllowed?.();
          for (const [dir, access] of workspaceAccess) {
            if (getAgentWorkspaceAccess(dir) !== access) {
              throw new Error("Workspace access changed while updating Agent identity");
            }
          }
        };
        const identityContent = await buildIdentityMarkdownOrRespondUnsafe({
          respond,
          workspaceDir: identityWorkspaceDir,
          identity: persistedIdentity,
          fallbackWorkspaceDir,
          preferFallbackWorkspaceContent:
            Boolean(fallbackWorkspaceDir) && ensuredWorkspace?.identityPathCreated === true,
        });
        if (identityContent === null) {
          return;
        }
        assertWorkspaceAccessCurrent();
        if (
          !(await writeWorkspaceFileOrRespond({
            respond,
            workspaceDir: identityWorkspaceDir,
            name: DEFAULT_IDENTITY_FILENAME,
            content: identityContent,
            assertCurrent: assertWorkspaceAccessCurrent,
          }))
        ) {
          return;
        }
        // The write accepted these exact bytes. Settle their config projection,
        // without retiring workspace authority or admitting another upload.
        identityPublished = true;
        assertWorkspaceAccessCurrent();
      }

      await updateAgentConfigEntry(
        { ...agentConfigUpdate, assertCurrent: assertUploadAllowed },
        application.attach({}),
      );
    } catch (error) {
      if (error instanceof SessionMutationAuthorizationChangedError) {
        respond(false, undefined, error.error);
        return;
      }
      if (error instanceof AgentConfigPreconditionError) {
        respondAgentNotFound(respond, agentId);
        return;
      }
      if (
        error instanceof AgentModelSelectionError ||
        error instanceof AgentDeletionTargetsPendingError
      ) {
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, error.message));
        return;
      }
      throw error;
    }

    if (await application.confirm()) {
      respond(true, { ok: true, agentId }, undefined);
    }
  },
  "agents.delete": async ({ params, respond, context }) => {
    if (!assertValidParams(params, validateAgentsDeleteParams, "agents.delete", respond)) {
      return;
    }

    const normalized = normalizeAgentIdStrict(params.agentId);
    if (!normalized.ok) {
      respondAgentNotFound(respond, params.agentId);
      return;
    }
    const agentId = normalized.value;

    const requestedDeleteFiles = params.deleteFiles ?? true;
    const application = createAgentConfigApplication(respond);
    try {
      const result = await deleteGatewayAgent(agentId, requestedDeleteFiles, context, {
        writeOptions: application.attach({}),
      });
      // Reload may need the mutation/deletion leases; wait only after they settle.
      if (!(await application.confirm())) {
        return;
      }
      if (result.purgeFailed || result.failed?.length) {
        const failures = result.failed?.map(({ path, reason }) => `${path}: ${reason}`) ?? [];
        if (result.purgeFailed) {
          failures.unshift("session-store cleanup failed");
        }
        respond(
          false,
          result,
          errorShape(
            ErrorCodes.UNAVAILABLE,
            `Agent "${agentId}" is no longer configured, but deletion cleanup is still pending: ${failures.join("; ")}. Resolve the cleanup failure, then retry agents.delete.`,
          ),
        );
        return;
      }
      respond(true, result, undefined);
    } catch (error) {
      if (
        error instanceof AgentSharedAuthStoreOwnerError ||
        error instanceof AgentSharedStoreOwnerError
      ) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, error.message));
        return;
      }
      if (error instanceof AgentConfigPreconditionError) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, error.message));
        return;
      }
      throw error;
    }
  },
  ...agentFileHandlers,
};
