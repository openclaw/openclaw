import { signalReplyAuthorState } from "./reply-authors-state.js";

export function resetSignalReplyAuthorsForTests(): void {
  signalReplyAuthorState.memoryReplyContexts.clear();
}
