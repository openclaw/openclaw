import {
  readStoredCodexAppServerBinding,
  type CodexBindingStateStore,
} from "./session-binding-record.js";
export async function* readCodexThreadOwners(state: CodexBindingStateStore, threadId: string) {
  // The shipped range API is inclusive. Repeat the last key rather than inventing a
  // successor that could skip a longer key or exceed the store's key length limit.
  const limit = 16;
  let after: string | undefined;
  for (;;) {
    const matches = await state.asyncReads.entriesInKeyRange({
      keyStartInclusive: after ?? "conversation:",
      keyEndExclusive: "session;",
      limit,
    });
    for (const { key, value } of matches) {
      const stored = readStoredCodexAppServerBinding(value);
      if (!stored) {
        throw new Error(`Invalid Codex app-server binding row: ${key}`);
      }
      if (stored.state === "active" && stored.binding.threadId === threadId) {
        yield { key, stored };
      }
    }
    if (matches.length < limit) {
      return;
    }
    after = matches.at(-1)?.key;
  }
}
