import type { AcpAgentSessionInfo, AcpAgentSessionPage } from "acpx/runtime";
import { resolveUserPath } from "openclaw/plugin-sdk/account-core";
import type {
  OpenClawPluginCommandDefinition,
  PluginCommandContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { getSessionEntryAsync } from "openclaw/plugin-sdk/session-store-runtime";
import {
  escapeChatDisplayText,
  sanitizeChatDisplayText,
} from "openclaw/plugin-sdk/string-normalization-runtime";
import type { OpenClawPluginApi } from "../runtime-api.js";
import type { AcpNativeSessionChat, createAcpNativeSessionControls } from "./harness.js";

const COMMAND = "acpx";
const LIST_LIMIT = 10;
const SAFE_SESSION_ID = /^[A-Za-z0-9._:-]+$/;
const USAGE = [
  `Usage: /${COMMAND} binding`,
  `Usage: /${COMMAND} refresh <revision> <operation-id>`,
  `Usage: /${COMMAND} threads [filter] [--agent <id>]`,
  `Usage: /${COMMAND} resume <session-id> [--fork] [--agent <id>]`,
].join("\n");

export type AcpxSessionAgent = {
  label: string;
  controls: ReturnType<typeof createAcpNativeSessionControls>;
  containedTurns: boolean;
  isEnabled: () => boolean;
};

function escapeText(value: string): string {
  return escapeChatDisplayText(sanitizeChatDisplayText(value).trim() || "<unknown>");
}

export function createAcpxNativeSessionCommand(params: {
  api: OpenClawPluginApi;
  agents: ReadonlyMap<string, AcpxSessionAgent>;
}): OpenClawPluginCommandDefinition {
  async function resolveChat(ctx: PluginCommandContext, args: string[]) {
    const flag = args.indexOf("--agent");
    const requested = flag < 0 ? undefined : (args[flag + 1] ?? "");
    const rest = args.filter(
      (arg, i) => arg !== "--fork" && (flag < 0 || i < flag || i > flag + 1),
    );
    const agentId = ctx.agentId;
    if (!agentId || !ctx.sessionKey || !ctx.sessionId) {
      return "This command needs an OpenClaw chat session.";
    }
    const entry = await getSessionEntryAsync({
      agentId,
      sessionKey: ctx.sessionKey,
      storePath: ctx.sessionTarget?.storePath,
      hydrateSkillPromptRefs: false,
    });
    const bound = entry?.agentHarnessId;
    const harnessId = requested !== undefined ? `acp-${requested.replace(/^acp-/, "")}` : bound;
    const agent = harnessId ? params.agents.get(harnessId) : undefined;
    if (!agent) {
      const installed = [...params.agents]
        .filter(([, candidate]) => candidate.controls.installed())
        .map(([id]) => id.slice("acp-".length))
        .join(", ");
      return `${requested !== undefined ? `Unknown ACP agent ${escapeText(requested)}.` : "This chat has no ACP agent session yet."} Add --agent <id> with one of: ${installed || "none installed"}.`;
    }
    if (!agent.isEnabled()) {
      return `${agent.label} is disabled. Enable it in Models settings to use /${COMMAND}.`;
    }
    const workspaceDir = params.api.runtime.agent.resolveAgentWorkspaceDir(ctx.config, agentId);
    const chat: AcpNativeSessionChat = {
      agentId,
      sessionId: ctx.sessionId,
      sessionKey: ctx.sessionKey,
      workspaceDir,
      cwd:
        entry?.spawnedCwd?.trim() ||
        resolveUserPath(
          ctx.config.agents?.entries?.[agentId]?.cwd?.trim() ||
            ctx.config.agents?.defaults?.cwd?.trim() ||
            "",
        ) ||
        workspaceDir,
    };
    const agentFlag = bound === harnessId ? "" : ` --agent ${requested}`;
    return { chat, agent, rest, fork: args.includes("--fork"), agentFlag, entry };
  }

  async function listSessions(ctx: PluginCommandContext, args: string[]): Promise<string> {
    const resolved = await resolveChat(ctx, args);
    if (typeof resolved === "string") {
      return resolved;
    }
    const { agent, chat, rest, agentFlag } = resolved;
    const signal = AbortSignal.timeout(120_000);
    const needle = rest.join(" ").trim().toLowerCase();
    const sessions: AcpAgentSessionInfo[] = [];
    let cursor: string | undefined;
    let incomplete = false;
    do {
      let page: AcpAgentSessionPage;
      try {
        signal.throwIfAborted();
        page = await agent.controls.list(chat, signal, cursor);
      } catch (error) {
        if (sessions.length === 0) {
          throw error;
        }
        incomplete = true;
        break;
      }
      for (const session of page.sessions) {
        if (
          !needle ||
          session.title?.toLowerCase().includes(needle) ||
          session.sessionId.toLowerCase().includes(needle)
        ) {
          sessions.push(session);
          if (sessions.length === LIST_LIMIT) {
            break;
          }
        }
      }
      cursor = page.nextCursor;
    } while (cursor && sessions.length < LIST_LIMIT);
    const note =
      (agent.containedTurns
        ? `\nRestricted turns run ${agent.label} in a private session store and do not continue these sessions.`
        : "") +
      (incomplete ? "\nThe search did not finish. More sessions may match; try again." : "");
    if (sessions.length === 0) {
      return `No ${agent.label} sessions returned for this chat's directory.${note}`;
    }
    return (
      [
        `${agent.label} sessions:`,
        ...sessions.map((session) => {
          const id = escapeText(session.sessionId);
          const details = [session.cwd, session.updatedAt]
            .filter((value): value is string => Boolean(value))
            .map(escapeText);
          const resume = SAFE_SESSION_ID.test(session.sessionId)
            ? `/${COMMAND} resume ${session.sessionId}${agentFlag}`
            : `copy the session id above and run /${COMMAND} resume <session-id>${agentFlag}`;
          return `- ${id}${session.title ? ` - ${escapeText(session.title)}` : ""}${
            details.length > 0 ? ` (${details.join(", ")})` : ""
          }\n  Resume: ${resume}`;
        }),
      ].join("\n") + note
    );
  }

  async function resumeSession(ctx: PluginCommandContext, args: string[]): Promise<string> {
    const { resolveActiveEmbeddedRunSessionId } =
      await import("openclaw/plugin-sdk/agent-harness-runtime");
    const resolved = await resolveChat(ctx, args);
    if (typeof resolved === "string") {
      return resolved;
    }
    const { agent, chat, rest, fork, agentFlag } = resolved;
    const [target] = rest;
    if (rest.length !== 1 || !target) {
      return USAGE;
    }
    if (
      resolveActiveEmbeddedRunSessionId(chat.sessionKey, undefined, {
        executionStartedOnly: true,
      })
    ) {
      return `A turn is running in this chat. Run /${COMMAND} resume again when it finishes.`;
    }
    const attach = async (assertCurrent = ctx.assertOwnerCurrent) => {
      if (fork) {
        if ((await agent.controls.binding(chat))?.pending) {
          throw new Error("A native session refresh is pending.");
        }
        assertCurrent?.();
      }
      const sessionId = fork
        ? (await agent.controls.fork(chat, target, AbortSignal.timeout(120_000))).sessionId
        : target;
      try {
        assertCurrent?.();
        await agent.controls.bind(chat, sessionId);
      } catch (error) {
        if (!fork) {
          throw error;
        }
        return `Forked into ${escapeText(sessionId)}, but attaching it failed: ${escapeText(error instanceof Error ? error.message : String(error))}. Run /${COMMAND} resume ${sessionId}${agentFlag} to attach the fork.`;
      }
      const attached = fork
        ? `Forked ${agent.label} session ${escapeText(target)} into ${escapeText(sessionId)} and attached this OpenClaw session to the fork. The original session is unchanged.`
        : `Attached this OpenClaw session to ${agent.label} session ${escapeText(sessionId)}.`;
      return `${attached} Messages continue it while this chat uses ${agent.label}.${
        agent.containedTurns ? ` Restricted turns still use a private session store.` : ""
      }`;
    };
    return fork && ctx.runtimeContext?.withIdleSession
      ? await ctx.runtimeContext.withIdleSession(async (assertCurrent) => {
          const current = await getSessionEntryAsync({
            agentId: chat.agentId,
            sessionKey: chat.sessionKey,
            storePath: ctx.sessionTarget?.storePath,
            hydrateSkillPromptRefs: false,
          });
          if (current?.sessionId !== chat.sessionId) {
            return "The chat session changed. Retry in the current chat.";
          }
          return await attach(assertCurrent);
        })
      : await attach();
  }

  async function refreshBinding(ctx: PluginCommandContext, args: string[], refresh: boolean) {
    if (
      ctx.senderIsOwner !== true ||
      !ctx.assertOwnerCurrent ||
      !ctx.runtimeContext?.withIdleSession
    ) {
      return "Native session refresh requires an authorized chat owner.";
    }
    if (refresh ? args.length !== 2 : args.length !== 0) {
      return USAGE;
    }
    return ctx.runtimeContext.withIdleSession(async (assertCurrent) => {
      const resolved = await resolveChat(ctx, []);
      if (typeof resolved === "string") {
        return resolved;
      }
      const { chat, agent, entry } = resolved;
      if (entry?.sessionId !== chat.sessionId) {
        return "The chat session changed. Retry in the current chat.";
      }
      const [revision, operationId] = args;
      const binding =
        refresh && revision && operationId
          ? await agent.controls.refresh(chat, revision, operationId, assertCurrent)
          : await agent.controls.binding(chat);
      assertCurrent();
      if (!binding) {
        return "Native session refresh is unavailable.";
      }
      return [
        `Native binding ${binding.revision}.`,
        binding.committed ? `Refresh ${binding.committed.operationId} committed.` : undefined,
        binding.pending
          ? `Refresh ${binding.pending.operationId} is queued for the next turn.`
          : undefined,
      ]
        .filter(Boolean)
        .join(" ");
    });
  }

  return {
    name: COMMAND,
    description: "List and resume the current ACP agent's own sessions",
    acceptsArgs: true,
    requireAuth: true,
    requiredScopes: ["operator.admin"],
    handler: async (ctx) => {
      const [subcommand = "", ...args] = (ctx.args ?? "").trim().split(/\s+/).filter(Boolean);
      try {
        if (subcommand === "binding" || subcommand === "refresh") {
          return { text: await refreshBinding(ctx, args, subcommand === "refresh") };
        }
        if (subcommand === "threads") {
          return { text: await listSessions(ctx, args) };
        }
        if (subcommand === "resume") {
          return { text: await resumeSession(ctx, args) };
        }
        return { text: USAGE };
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "ACP_BACKEND_UNSUPPORTED_CONTROL"
        ) {
          return {
            text: `This agent does not support ${subcommand === "threads" ? "listing" : args.includes("--fork") ? "forking" : "resuming"} its sessions.`,
          };
        }
        if (subcommand === "refresh" || subcommand === "binding") {
          return {
            text: `/${COMMAND} ${subcommand} failed: ${escapeText(error instanceof Error ? error.message : String(error))}`,
          };
        }
        return {
          text: `/${COMMAND} ${subcommand} failed: ${escapeText(error instanceof Error ? error.message : String(error))}\nCheck the session id with /${COMMAND} threads and that the agent is installed and signed in, then run the command again.`,
        };
      }
    },
  };
}
