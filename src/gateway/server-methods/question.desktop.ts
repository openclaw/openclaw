import type { Question } from "../../../packages/gateway-protocol/src/index.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import { getNodeDesktopService } from "../desktop/node-source-context.js";
import { QuestionRequestValidationError } from "./question.errors.js";
import type { GatewayRequestContext } from "./types.js";

/** Source owners admit the selected desktop; this presentation metadata grants no access. */
export async function assertQuestionDesktopSource({
  desktop,
  requester,
  sessionKey,
  context,
  assertCurrent,
}: {
  desktop: NonNullable<Question["desktop"]>;
  requester: AgentRuntimeIdentity;
  sessionKey: string | undefined;
  context: GatewayRequestContext;
  assertCurrent: () => void;
}): Promise<void> {
  if (desktop.source.kind !== "environment") {
    try {
      if (desktop.source.kind === "host") {
        if (!context.hostDesktopService) {
          throw new Error("Gateway desktop is unavailable.");
        }
        context.hostDesktopService.assertAvailable();
      } else {
        const service = getNodeDesktopService(context);
        if (!service) {
          throw new Error("Node desktop is unavailable.");
        }
        service.assertAvailable(desktop.source.nodeId);
      }
    } catch (error) {
      throw new QuestionRequestValidationError(
        error instanceof Error ? error.message : "Desktop is unavailable.",
      );
    }
  } else {
    const service = context.workerEnvironmentService;
    const environmentId = desktop.source.environmentId;
    const attachment = service?.findSessionAttachment(requester);
    let ownerEpoch: number | undefined;
    if (attachment?.environmentId === environmentId) {
      service?.assertSessionAttachment(attachment);
      ownerEpoch = attachment.ownerEpoch;
    } else if (
      requester.delegatedAuthority.kind === "worker" &&
      requester.delegatedAuthority.turnClaim.owner.environmentId === environmentId
    ) {
      ownerEpoch = requester.delegatedAuthority.turnClaim.owner.ownerEpoch;
    } else {
      const run = getAgentRunContext(requester.operationalRunInstance.runId);
      if (
        run?.agentId === requester.agentId &&
        run.sessionKey === requester.sessionKey &&
        run.sessionId
      ) {
        const placements = await context.workerSessionPlacementService?.getManyAsync?.([
          run.sessionId,
        ]);
        const placement = placements?.get(run.sessionId);
        if (
          placement?.state === "active" &&
          placement.agentId === requester.agentId &&
          placement.sessionKey === sessionKey &&
          placement.environmentId === environmentId
        ) {
          ownerEpoch = placement.activeOwnerEpoch;
        }
      }
    }
    assertCurrent();
    const environment = service?.get(environmentId);
    if (
      ownerEpoch === undefined ||
      environment?.ownerEpoch !== ownerEpoch ||
      !environment.desktopAvailable
    ) {
      throw new QuestionRequestValidationError(
        "The required desktop must be attached to or running this task.",
      );
    }
  }
}
