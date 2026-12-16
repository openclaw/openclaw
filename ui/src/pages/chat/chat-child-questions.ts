import type { GatewaySessionRow } from "../../api/types.ts";
import type { QuestionPrompt } from "../../app/question-prompt.ts";
import { isImplicitHomeLinkedRoot } from "../../components/app-sidebar-session-parent.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import {
  areUiSessionKeysEquivalent,
  resolveUiSessionNavigationParentKey,
  uiConversationMatches,
  type UiSessionDefaultsHost,
} from "../../lib/sessions/session-key.ts";

type ChildSessionQuestions = { prompts: QuestionPrompt[]; sources: ReadonlyMap<string, string> };

export type QuestionProjection = ChildSessionQuestions & { revisions: number[] };

export const EMPTY_QUESTION_PROJECTION: QuestionProjection = {
  prompts: [],
  revisions: [],
  sources: new Map(),
};

/**
 * The conversation's own questions followed by its children's, keeping the
 * previous projection while nothing it shows changed. Question records mutate
 * in place; their revisions own transcript-cache invalidation.
 */
export function reuseQuestionProjection(
  previous: QuestionProjection,
  own: QuestionPrompt[],
  asked: ChildSessionQuestions | undefined,
): QuestionProjection {
  const prompts = asked
    ? [...own, ...asked.prompts.filter((prompt) => !own.includes(prompt))]
    : own;
  const unchanged =
    prompts.length === previous.prompts.length &&
    prompts.every(
      (prompt, index) =>
        prompt === previous.prompts[index] &&
        prompt.revision === previous.revisions[index] &&
        asked?.sources.get(prompt.id) === previous.sources.get(prompt.id),
    );
  return unchanged
    ? previous
    : {
        prompts,
        revisions: prompts.map((prompt) => prompt.revision),
        sources: asked?.sources ?? EMPTY_QUESTION_PROJECTION.sources,
      };
}

/**
 * Dock pending worker questions without moving their history or waiter out of
 * the session that asked them.
 */
export function projectChildSessionQuestions(
  host: UiSessionDefaultsHost,
  parentKey: string | undefined,
  roster: readonly GatewaySessionRow[] | undefined,
  questions: readonly QuestionPrompt[],
): ChildSessionQuestions {
  const prompts: QuestionPrompt[] = [];
  const sources = new Map<string, string>();
  if (!parentKey) {
    return { prompts, sources };
  }
  for (const prompt of questions) {
    if (
      prompt.status !== "pending" ||
      !prompt.sessionKey ||
      uiConversationMatches(host, parentKey, prompt.sessionKey, prompt.agentId)
    ) {
      continue;
    }
    const worker = roster?.find((row) =>
      uiConversationMatches(host, row.key, prompt.sessionKey, prompt.agentId, row.agentId),
    );
    // A peer need not be on the child roster. For an unassigned run, only real
    // child lineage counts; Home's implicit links to other chats do not.
    const requestedHere =
      prompt.requesterSessionKey !== undefined
        ? areUiSessionKeysEquivalent(prompt.requesterSessionKey, parentKey)
        : worker &&
          !isImplicitHomeLinkedRoot(worker) &&
          areUiSessionKeysEquivalent(resolveUiSessionNavigationParentKey(worker), parentKey);
    if (requestedHere && !worker?.archived) {
      prompts.push(prompt);
      sources.set(prompt.id, resolveSessionDisplayName(prompt.sessionKey, worker));
    }
  }
  return { prompts, sources };
}
