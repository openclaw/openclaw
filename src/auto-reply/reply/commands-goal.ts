import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  clearSessionGoal,
  createSessionGoal,
  formatSessionGoalStatus,
  getSessionGoal,
  updateSessionGoalObjective,
  updateSessionGoalStatus,
} from "../../config/sessions.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { applyCommandTextToParams } from "./command-context-rewrite.js";
import { commandReply as goalReply, defineAuthorizedTextCommand } from "./command-gates.js";
import { markCommandSessionMetadataChanged } from "./command-session-metadata.js";
import { matchSlashCommandToken, splitCommandAction } from "./commands-slash-parse.js";
import type { CommandHandler, HandleCommandsParams } from "./commands-types.js";
import { forgetGoalStarter, recordGoalStarter } from "./goal-continuation-return.js";
import { readReplySourceInput } from "./reply-source-binding.js";

const GOAL_COMMAND_PREFIX = "/goal";
const GOAL_CONTINUATION_PROMPT_PREFIX =
  "Pursue this goal exactly as written from this JSON string:";
const GOAL_RESUME_NOTE_PROMPT_PREFIX =
  "Continue pursuing the current goal. Interpret this JSON string as the resume note:";
const GOAL_ACTIONS = new Set([
  "block",
  "blocked",
  "clear",
  "complete",
  "create",
  "done",
  "edit",
  "pause",
  "resume",
  "set",
  "start",
  "status",
]);

/** Parses /goal action text, defaulting unknown actions to goal creation. */
export function parseGoalCommand(raw: string): { action: string; text: string } | null {
  const argText = matchSlashCommandToken(raw, GOAL_COMMAND_PREFIX);
  if (argText === null) {
    return null;
  }
  const { action, args } = splitCommandAction(argText, "status");
  if (!GOAL_ACTIONS.has(action)) {
    return { action: "start", text: argText };
  }
  return { action, text: args };
}

async function refreshGoalSessionEntry(params: HandleCommandsParams): Promise<void> {
  if (!params.sessionStore || !params.sessionKey) {
    return;
  }
  const entry = await readSessionEntryReadOnlyInWorker({
    sessionKey: params.sessionKey,
    storePath: params.storePath,
  });
  if (!entry) {
    return;
  }
  params.sessionStore[params.sessionKey] = entry;
  params.sessionEntry = entry;
}

function hasCommandLikeGoalText(trimmed: string): boolean {
  return /(?:^|\s)\//.test(trimmed) || trimmed.startsWith("!");
}

function encodeGoalJsonString(trimmed: string): string {
  return JSON.stringify(trimmed).replaceAll("/", "\\/");
}

function formatGoalContinuationPrompt(objective: string): string {
  const trimmed = objective.trim();
  return hasCommandLikeGoalText(trimmed)
    ? `${GOAL_CONTINUATION_PROMPT_PREFIX} ${encodeGoalJsonString(trimmed)}`
    : trimmed;
}

function formatGoalResumeContinuationPrompt(note: string): string {
  const trimmed = note.trim();
  if (!trimmed) {
    return "Continue pursuing the current goal.";
  }
  return hasCommandLikeGoalText(trimmed)
    ? `${GOAL_RESUME_NOTE_PROMPT_PREFIX} ${encodeGoalJsonString(trimmed)}`
    : `Continue pursuing the current goal. Note: ${trimmed}`;
}

/** Returns true for internally generated goal continuation prompts. */
export function isFormattedGoalContinuationPrompt(message: string): boolean {
  const trimmed = message.trim();
  return (
    trimmed.startsWith(GOAL_CONTINUATION_PROMPT_PREFIX) ||
    trimmed.startsWith(GOAL_RESUME_NOTE_PROMPT_PREFIX)
  );
}

type ParsedGoalCommand = NonNullable<ReturnType<typeof parseGoalCommand>>;

/** Execute goal storage policy once for auto-reply, Gateway, and embedded callers. */
export async function executeSessionGoalCommand(params: {
  parsed: ParsedGoalCommand;
  sessionKey: string;
  storePath?: string;
  fallbackEntry?: SessionEntry;
  agentId?: string;
  readOnlyStatus?: boolean;
}): Promise<{
  text: string;
  continuationPrompt?: string;
  startedGoalId?: string;
  changed: boolean;
}> {
  const common = {
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    actor: { type: "human" as const },
    agentId: params.agentId,
  };
  const note = params.parsed.text ? { note: params.parsed.text } : {};

  switch (params.parsed.action) {
    case "status": {
      const snapshot = await getSessionGoal({
        sessionKey: params.sessionKey,
        storePath: params.storePath,
        ...(params.readOnlyStatus ? { fallbackEntry: params.fallbackEntry, persist: false } : {}),
      });
      return { text: formatSessionGoalStatus(snapshot.goal), changed: false };
    }
    case "start":
    case "set":
    case "create":
    case "edit": {
      const editing = params.parsed.action === "edit";
      const objective = normalizeOptionalString(params.parsed.text);
      if (!objective) {
        return { text: `Usage: /goal ${editing ? "edit" : "start"} <objective>`, changed: false };
      }
      const goal = editing
        ? await updateSessionGoalObjective({ ...common, objective })
        : await createSessionGoal({ ...common, objective, fallbackEntry: params.fallbackEntry });
      return {
        text: `Goal ${editing ? "updated" : "started"}: ${goal.objective}`,
        ...(editing
          ? {}
          : {
              continuationPrompt: formatGoalContinuationPrompt(goal.objective),
              startedGoalId: goal.id,
            }),
        changed: true,
      };
    }
    case "pause":
    case "resume":
    case "complete":
    case "done":
    case "block":
    case "blocked": {
      const status = {
        pause: "paused",
        resume: "active",
        complete: "complete",
        done: "complete",
        block: "blocked",
        blocked: "blocked",
      } as const;
      const nextStatus = status[params.parsed.action];
      const goal = await updateSessionGoalStatus({ ...common, status: nextStatus, ...note });
      return {
        text: `Goal ${nextStatus === "active" ? "resumed" : nextStatus}: ${goal.objective}${nextStatus === "complete" ? `\nTokens used: ${goal.tokensUsed}` : ""}`,
        ...(nextStatus === "active"
          ? { continuationPrompt: formatGoalResumeContinuationPrompt(params.parsed.text) }
          : {}),
        changed: true,
      };
    }
    case "clear": {
      const removed = await clearSessionGoal(common);
      return {
        text: removed ? "Goal cleared." : "No goal to clear.",
        changed: removed,
      };
    }
    default:
      return {
        text: "Usage: /goal <objective> | /goal [status] | /goal start <objective> | /goal edit <objective> | /goal pause|resume|complete|block|clear",
        changed: false,
      };
  }
}

/** Command handler for /goal lifecycle commands. */
export const handleGoalCommand: CommandHandler = defineAuthorizedTextCommand(
  { label: "/goal", match: parseGoalCommand },
  async (params, parsed) => {
    try {
      const result = await executeSessionGoalCommand({
        parsed,
        sessionKey: params.sessionKey,
        storePath: params.storePath,
        fallbackEntry: params.sessionEntry,
        agentId: params.agentId,
        readOnlyStatus: true,
      });
      if (result.changed || parsed.action === "status" || parsed.action === "clear") {
        await refreshGoalSessionEntry(params);
      }
      if (result.changed) {
        markCommandSessionMetadataChanged(params);
      }
      const sessionId = params.sessionEntry?.sessionId;
      if (result.startedGoalId && sessionId) {
        // A collected batch runs as its last source, so the starter is whoever that turn is
        // admitted as. Accepted: a /goal start collected behind another message transfers it.
        const starter = readReplySourceInput(params.opts)?.sourceAdapter
          ?.initiatingPersonalOperator;
        recordGoalStarter(
          { sessionKey: params.sessionKey, sessionId, goalId: result.startedGoalId },
          starter,
        );
      } else if (result.changed && params.sessionEntry?.goal?.status === "complete") {
        forgetGoalStarter(params.sessionKey, params.sessionEntry.goal.id);
      }
      if (result.continuationPrompt) {
        applyCommandTextToParams(params, result.continuationPrompt);
        return { shouldContinue: true };
      }
      return goalReply(result.text);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return goalReply(`Goal error: ${message}`);
    }
  },
);
