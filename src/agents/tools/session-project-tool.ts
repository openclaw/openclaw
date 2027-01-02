import { Type } from "typebox";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readScheduledRequesterCeiling } from "../../cron/execution-context-registry.js";
import { captureExecRequestOwners } from "../../infra/exec-request-context.js";
import type { MediaFact } from "../../media/media-facts.js";
import { resolveReplyRunForCurrentSessionId } from "../../sessions/session-controller.identity.js";
import { findSessionControllerOperationByRunId } from "../../sessions/session-controller.queries.js";
import { resolveAgentWorkspaceDir } from "../agent-scope.js";
import type { SandboxContext } from "../sandbox/types.js";
import { stringEnum } from "../schema/string-enum.js";
import { isHomeProjectSession } from "../session-project-guidance.js";
import { PROJECT_MOVE_HANDOFF_NAME } from "../sessions-yield-context.js";
import { ToolInputError } from "../tool-input-error.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult } from "./common.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayToolOperatorSelection,
} from "./gateway-caller-context.js";
import { getInProcessGatewayToolContext } from "./in-process-gateway.js";
import type { SessionsYieldCallback } from "./sessions-yield-tool.js";

const BLOCKER_NEXT_STEP = {
  "background-work": "Wait for its background work to finish",
  "background-cleanup-unconfirmed": "Check the status of its background work",
  child: "Wait for its background task to finish",
  terminal: "Close its open terminal",
  "other-run": "Wait for the other request in this chat to finish",
  "capacity-active-runs":
    "The limit for project checkouts was reached. Wait for active work to finish",
  "capacity-cleanup":
    "The limit for project checkouts was reached. Ask whoever manages OpenClaw to free up capacity",
  "capacity-pending":
    "A project checkout is still reserved. Wait for a slot to open, or ask whoever manages OpenClaw to check it",
};

const DESCRIPTION =
  "Use list to see available registered projects. Use move with a listed projectId to resume this conversation in the project's managed checkout on a new turn. " +
  "Pass checkout to copy the current commit and unsaved changes from a project clone in the workspace. Otherwise start from the project's default branch. " +
  "Original files and links stay in place. Move only once. Finish or stop background exec, unfinished children, open terminals, and other runs before moving.";

function currentOperator() {
  return resolveGatewayToolOperatorSelection().operatorAuthority;
}

async function currentProjectRequester(cfg: OpenClawConfig) {
  const { resolveRunProjectRequester } = await import("../../gateway/project-access.js");
  return resolveRunProjectRequester(cfg, {
    operatorAuthority:
      currentOperator() ?? readScheduledRequesterCeiling(getGatewayToolCallerIdentity()),
  });
}

export function createSessionProjectTool(
  options: {
    sandbox?: SandboxContext | null;
    projectMoveMedia?: readonly MediaFact[];
    sessionId?: string;
    runId?: string;
    onYield?: SessionsYieldCallback;
  },
  offeredTo?: { config: OpenClawConfig; agentId: string; sessionKey: string },
): AnyAgentTool {
  const listOnly =
    offeredTo && isHomeProjectSession(offeredTo.config, offeredTo.agentId, offeredTo.sessionKey);
  let operation = options.runId ? findSessionControllerOperationByRunId(options.runId) : undefined;
  if (options.runId === undefined && options.sessionId) {
    const current = resolveReplyRunForCurrentSessionId(options.sessionId);
    operation = current.kind === "one" ? current.operation : undefined;
  }
  const requestOwners = captureExecRequestOwners(options);
  return {
    label: "Session Project",
    name: "session_project",
    async: false,
    catalogMode: "direct-only",
    description: listOnly
      ? "List the registered projects available for a separate project session. Home cannot move through this tool."
      : DESCRIPTION,
    parameters: listOnly
      ? Type.Object({ action: stringEnum(["list"]) }, { additionalProperties: false })
      : Type.Object(
          {
            action: stringEnum(["list", "move"]),
            projectId: Type.Optional(Type.String({ minLength: 1 })),
            checkout: Type.Optional(Type.String({ minLength: 1 })),
          },
          { additionalProperties: false },
        ),
    execute: async (toolCallId, rawArgs, signal) => {
      // SAFETY: the tool runtime validates rawArgs against the closed schema above.
      const input = rawArgs as { action: "list" | "move"; projectId?: string; checkout?: string };
      const caller = getGatewayToolCallerIdentity();
      const context = getInProcessGatewayToolContext();
      if (!caller?.agentId || !caller.sessionKey || !context) {
        throw new ToolInputError("session_project requires the current Gateway conversation.");
      }
      if (input.action === "list") {
        const { listSessionProjects } =
          await import("../../gateway/session-project-move-policy.js");
        const cfg = context.getRuntimeConfig();
        return jsonResult({
          projects: await listSessionProjects(cfg, await currentProjectRequester(cfg)),
        });
      }
      if (isHomeProjectSession(context.getRuntimeConfig(), caller.agentId, caller.sessionKey)) {
        throw new ToolInputError(
          "Home stays in the agent workspace. Start a separate session for project work.",
        );
      }
      const { projectId } = input;
      const { sessionId } = options;
      if (!projectId || !sessionId) {
        throw new ToolInputError("move requires a projectId from list.");
      }
      const initialSandbox = options.sandbox;
      if (initialSandbox?.enabled) {
        const { describeProjectMoveSandboxBackend } =
          await import("../../gateway/session-project-move-policy.js");
        const reason = describeProjectMoveSandboxBackend(initialSandbox.backendId);
        if (reason) {
          throw new ToolInputError(reason);
        }
      }
      const inputs = options.projectMoveMedia?.filter(
        (fact) => fact.staged === true && Boolean(fact.path),
      );
      const carrySandbox =
        input.checkout && initialSandbox?.enabled
          ? {
              agentId: initialSandbox.agentId,
              sessionKey: initialSandbox.sessionKey,
              agentWorkspaceDir: initialSandbox.agentWorkspaceDir,
              workspaceDir: initialSandbox.workspaceDir,
              backendId: initialSandbox.backendId,
              containerWorkdir: initialSandbox.containerWorkdir,
            }
          : undefined;
      const session = {
        agentId: caller.agentId,
        sessionKey: caller.sessionKey,
      };
      const { moveSessionIntoProject, ProjectMoveDeclinedError } =
        await import("../../gateway/session-project-move.js");
      const { handoffSessionTool } = await import("./session-tool-handoff.js");
      return handoffSessionTool({
        name: PROJECT_MOVE_HANDOFF_NAME,
        sessionId,
        runId: options.runId,
        operation,
        requestOwners,
        onYield: options.onYield,
        signal,
        retainRequester: true,
        resumeInMovedWorkspace: true,
        fenceSuccessors: true,
        run: async ({ assertCurrent, signal: handoffSignal, retainedPermissionMode }) => {
          const requester = await currentProjectRequester(context.getRuntimeConfig());
          return await moveSessionIntoProject({
            context,
            session,
            inputs,
            channel: caller.turnSourceChannel,
            accountId: caller.turnSourceAccountId,
            operatorAuthority: currentOperator(),
            retainedPermissionMode,
            carrySource: carrySandbox
              ? async ({ assertCurrent: assertCarryCurrent, skillsSnapshot }) => {
                  const { resolveSandboxContext } = await import("../sandbox/context.js");
                  const sandbox = await resolveSandboxContext({
                    config: context.getRuntimeConfig(),
                    agentId: carrySandbox.agentId,
                    sessionKey: carrySandbox.sessionKey,
                    workspaceDir: carrySandbox.agentWorkspaceDir,
                    skillsSnapshot,
                    assertCurrent: assertCarryCurrent,
                    abortSignal: handoffSignal,
                  });
                  if (
                    !sandbox?.enabled ||
                    !sandbox.backend ||
                    sandbox.backendId !== carrySandbox.backendId ||
                    sandbox.workspaceDir !== carrySandbox.workspaceDir ||
                    sandbox.containerWorkdir !== carrySandbox.containerWorkdir
                  ) {
                    sandbox?.[Symbol.dispose]?.();
                    throw new ProjectMoveDeclinedError(
                      "This conversation's sandbox checkout is unavailable; nothing was moved.",
                    );
                  }
                  return {
                    source: { kind: "sandbox", sandbox },
                    [Symbol.dispose]: () => sandbox[Symbol.dispose]?.(),
                  };
                }
              : {
                  kind: "host",
                  workspaceDir: resolveAgentWorkspaceDir(
                    context.getRuntimeConfig(),
                    session.agentId,
                  ),
                },
            projectId,
            ...(input.checkout ? { checkout: input.checkout } : {}),
            requester,
            assertCurrent,
            signal: handoffSignal,
          });
        },
        formatResult: JSON.stringify,
        formatUndeliveredNotice: (result, workError) => {
          if (result?.status === "moved") {
            const continuation =
              "OpenClaw couldn’t continue automatically after the move. Send a message here to continue.";
            if (typeof result.attachmentError === "string") {
              const failed = (result.failedAttachments ?? [])
                .filter((name): name is string => typeof name === "string" && name.length > 0)
                .join(", ");
              return (
                "The conversation moved to the project, but attachments from your message" +
                (failed ? ` (${failed})` : "") +
                ` couldn’t be transferred into the new workspace. Attach any missing files again if they are still needed. ${continuation}`
              );
            }
            return continuation;
          }
          if (workError instanceof ProjectMoveDeclinedError) {
            if (workError.reason === "project-unavailable") {
              return "This conversation didn’t move because that project isn’t available. Choose another project, or ask whoever manages this one to make it available.";
            }
            if (workError.reason === "carry-destination") {
              return "This conversation didn’t move. The destination project has no branch to compare your edits against. Ask whoever manages that project to create a branch at its checked-out commit before asking to move again.";
            }
            if (workError.reason === "carry-checkout") {
              return "This conversation didn’t move. Name a valid clone of this project in this chat’s workspace, or ask to move without carrying edits if you don’t want to bring them.";
            }
            if (workError.reason) {
              return `This conversation didn’t move. ${BLOCKER_NEXT_STEP[workError.reason]} before asking to move again.`;
            }
            return "This conversation didn’t move. Send a message here to continue where you are.";
          }
          return "OpenClaw couldn’t confirm the move. Send a message here to check the current project before asking to move again.";
        },
        completedToolCall: (result) =>
          result.status === "moved"
            ? { id: toolCallId, result: JSON.stringify(result) }
            : undefined,
      });
    },
  };
}
