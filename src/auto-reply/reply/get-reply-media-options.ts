import { hasStagedMediaFacts } from "../../media/media-facts.js";
import type { SessionControllerInput } from "../../sessions/session-controller.contracts.js";
import type { RuntimeMsgContext } from "../templating.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";

export function readStagedAttachmentPaths(
  media: RuntimeMsgContext["media"],
): ReadonlyMap<number, string> {
  return hasStagedMediaFacts(media)
    ? new Map(
        (media ?? []).flatMap((fact, index) => (fact.path ? [[index, fact.path] as const] : [])),
      )
    : new Map<number, string>();
}

/** The staging operation must share the same source and admission as the eventual turn. */
export function replyMediaOptions(
  run: InternalGetReplyOptions | undefined,
  sourceInput?: SessionControllerInput,
) {
  return {
    run,
    sourceInput,
    skillFilter: run?.skillFilter,
    skillOverrides: run?.skillOverrides,
    abortSignal: run?.abortSignal,
    awaitSessionDiffBaseline: run?.awaitSessionDiffBaseline,
  };
}
