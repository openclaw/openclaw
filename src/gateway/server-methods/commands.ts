import { isDeepStrictEqual } from "node:util";
import {
  ErrorCodes,
  errorShape,
  validateCommandsListParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { assertPreparedSkillLibrarySelection } from "../../skills/library/selection.js";
import type { ExecutionSkillWorkspace } from "../../skills/loading/workspace-skill-roots.js";
import { SkillLibraryError } from "../../skills/skill-library-error.js";
import { authorizeOperatorScopesForMethod } from "../method-scopes.js";
import { authorizeGatewaySessionCreation, resolveCreatorSandbox } from "../operator-role-policy.js";
import { resolveOperatorSessionCreation } from "../session-creation-provenance.js";
import { prepareSkillLibrarySessionCreation } from "../skill-library-session.js";
import { resolveAgentIdOrRespondError } from "./agent-id-shared.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayMethod } from "./validation.js";

class ProjectCommandScopeChangedError extends Error {}

async function prepareProjectSkillScope(
  params: Pick<
    GatewayRequestHandlerOptions,
    "client" | "context" | "signal" | "hasCurrentClientAuthority"
  > & { cfg: OpenClawConfig; agentId: string; projectId: string },
): Promise<{ root: ExecutionSkillWorkspace; assertDisclosable: () => Promise<void> } | undefined> {
  const { cfg, agentId, client } = params;
  const canCreate = () =>
    !authorizeGatewaySessionCreation({ cfg, agentId, client }) &&
    authorizeOperatorScopesForMethod("sessions.create", client?.connect.scopes ?? []).allowed;
  if (!canCreate()) {
    return undefined;
  }
  const profileId = client?.authenticatedUserProfile?.profileId;
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    if (
      params.hasCurrentClientAuthority?.() === false ||
      params.context.getRuntimeConfig() !== cfg ||
      client?.authenticatedUserProfile?.profileId !== profileId ||
      !canCreate()
    ) {
      throw new ProjectCommandScopeChangedError();
    }
  };
  const [{ resolveSessionProjectSkillRoot }, { projectRequesterForClient }] = await Promise.all([
    import("../session-project-source.js"),
    import("../project-access.js"),
  ]);
  const admit = () =>
    resolveSessionProjectSkillRoot({
      cfg,
      projectId: params.projectId,
      targetAgentId: agentId,
      requester: projectRequesterForClient(client, cfg),
      resolveSandboxRequired: () =>
        resolveCreatorSandbox(cfg, resolveOperatorSessionCreation(client)) === "required",
      assertCurrent,
    });
  const root = await admit();
  assertCurrent();
  return root
    ? {
        root,
        assertDisclosable: async () => {
          if (!isDeepStrictEqual(await admit(), root)) {
            throw new ProjectCommandScopeChangedError();
          }
          assertCurrent();
        },
      }
    : undefined;
}

export const commandsHandlers: GatewayRequestHandlers = {
  "commands.list": defineValidatedGatewayMethod(
    "commands.list",
    validateCommandsListParams,
    async ({ params, respond, context, client, signal, hasCurrentClientAuthority }) => {
      if (params.projectId && params.sessionKey) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "Use projectId only before a session exists; an existing session already owns its project.",
          ),
        );
        return;
      }
      const resolved = resolveAgentIdOrRespondError({
        rawAgentId: params.agentId,
        respond,
        cfg: context.getRuntimeConfig(),
      });
      if (!resolved) {
        return;
      }
      let draftSelections: Parameters<typeof assertPreparedSkillLibrarySelection>[0];
      const respondCurrent: typeof respond = (...response) => {
        if (response[0]) {
          try {
            assertPreparedSkillLibrarySelection(draftSelections);
          } catch (cause) {
            if (!(cause instanceof SkillLibraryError)) {
              throw cause;
            }
            response[0] = false;
            response[1] = undefined;
            response[2] = errorShape(ErrorCodes.UNAVAILABLE, cause.message, { retryable: true });
          }
        }
        respond(...response);
      };
      const discover = async (
        sessionEntry?: SessionEntry,
        projectSkillRoot?: ExecutionSkillWorkspace,
      ) => {
        const [{ buildCommandsListResult }, skillScope] = await Promise.all([
          import("./commands-list-result.js"),
          sessionEntry ??
            prepareSkillLibrarySessionCreation(
              client,
              context.getRuntimeConfig,
              resolveOperatorSessionCreation(client),
            ),
        ]);
        if (!sessionEntry) {
          draftSelections = skillScope.skillLibrarySelections;
        }
        return buildCommandsListResult({
          cfg: resolved.cfg,
          agentId: resolved.agentId,
          provider: params.provider,
          scope: params.scope,
          includeArgs: params.includeArgs,
          sessionKey: sessionEntry ? params.sessionKey : undefined,
          sessionEntry: skillScope,
          projectSkillRoot,
        });
      };
      if (params.projectId) {
        const projectChanged = errorShape(
          ErrorCodes.UNAVAILABLE,
          "Project access changed while preparing its commands. Retry the request.",
          { retryable: true },
        );
        try {
          const scope = await prepareProjectSkillScope({
            cfg: resolved.cfg,
            agentId: resolved.agentId,
            projectId: params.projectId,
            client,
            context,
            signal,
            hasCurrentClientAuthority,
          });
          const result = await discover(undefined, scope?.root);
          await scope?.assertDisclosable();
          respondCurrent(true, result, undefined);
        } catch (error) {
          if (!(error instanceof ProjectCommandScopeChangedError)) {
            throw error;
          }
          respond(false, undefined, projectChanged);
        }
        return;
      }
      if (!params.sessionKey) {
        respondCurrent(true, await discover(), undefined);
        return;
      }
      const { withSessionDiscoveryAccess } = await import("./session-discovery-access.js");
      await withSessionDiscoveryAccess(
        {
          client,
          context,
          respond: respondCurrent,
          signal,
          sessionKey: params.sessionKey,
          beforeCreation: "agent-catalog",
          agentId: resolved.agentId,
          changedError: errorShape(
            ErrorCodes.UNAVAILABLE,
            "Session changed while preparing its commands. Retry the request.",
          ),
        },
        discover,
      );
    },
  ),
};
