import type {
  ExtensionAPI,
  SessionEntry as TranscriptSessionEntry,
  SessionManager,
} from "openclaw/plugin-sdk/agent-sessions";
import type { ProviderReplaySessionState as CoreReplayState } from "openclaw/plugin-sdk/core";
import type { ProviderReplaySessionState as PluginReplayState } from "openclaw/plugin-sdk/plugin-entry";
import type {
  getSessionEntry,
  patchSessionEntry,
  SessionEntry,
  updateSessionStoreEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
import type { TranscriptEntryAnchor } from "openclaw/plugin-sdk/session-transcript-runtime";
import { expectTypeOf } from "vitest";

type IdWriter =
  | "appendMessage"
  | "appendCompaction"
  | "appendResetBoundary"
  | "appendCustomEntry"
  | "appendSessionInfo"
  | "appendCustomMessageEntry"
  | "appendLabelChange"
  | "branchWithSummary";
expectTypeOf<ReturnType<SessionManager[IdWriter]>>().toEqualTypeOf<string>();
expectTypeOf<ReturnType<typeof SessionManager.appendMessageToTranscript>>().toEqualTypeOf<string>();
expectTypeOf<ReturnType<SessionManager["removeTrailingEntries"]>>().toEqualTypeOf<number>();
expectTypeOf<SessionManager["appendCustomEntry"]>().toEqualTypeOf<
  (customType: string, data?: unknown) => string
>();
expectTypeOf<ReturnType<SessionManager["appendMessageWithTranscriptAnchor"]>>().toEqualTypeOf<{
  entryId: string;
  message: Extract<TranscriptSessionEntry, { type: "message" }>["message"];
  anchor?: TranscriptEntryAnchor;
  lifecycleRevision?: string;
  appended: boolean;
}>();
type LeafControl = ReturnType<SessionManager["appendLeafControl"]>;
expectTypeOf<{ [Key in keyof LeafControl]: LeafControl[Key] }>().toEqualTypeOf<{
  type: "leaf";
  id: string;
  parentId: string | null;
  timestamp: string;
  targetId: string | null;
  appendParentId?: string | null;
  appendMode?: "side";
}>();
expectTypeOf<ReturnType<SessionManager["persist"]>>().toEqualTypeOf<
  | undefined
  | {
      anchor?: TranscriptEntryAnchor;
      lifecycleRevision?: string;
      appended: boolean;
      adoptedMessageId?: string;
      effectiveParentId: string | null;
      reloadAfterAppend?: boolean;
    }
>();
type Rewrite = ReturnType<SessionManager["prepareTranscriptRewrite"]>;
expectTypeOf<Rewrite["commit"]>().toEqualTypeOf<
  (rewrittenEntryIds: ReadonlyMap<string, string>) => void
>();
expectTypeOf<ReturnType<Rewrite["commit"]>>().toEqualTypeOf<void>();

expectTypeOf<Parameters<ExtensionAPI["appendEntry"]>>().toEqualTypeOf<
  [customType: string, data?: unknown]
>();
expectTypeOf<Parameters<ExtensionAPI["setSessionName"]>>().toEqualTypeOf<[name: string]>();
expectTypeOf<Parameters<ExtensionAPI["setLabel"]>>().toEqualTypeOf<
  [entryId: string, label: string | undefined]
>();
expectTypeOf<ReturnType<ExtensionAPI["appendEntry"]>>().toEqualTypeOf<void>();
expectTypeOf<ReturnType<ExtensionAPI["setSessionName"]>>().toEqualTypeOf<void>();
expectTypeOf<ReturnType<ExtensionAPI["setLabel"]>>().toEqualTypeOf<void>();
expectTypeOf<Parameters<CoreReplayState["appendCustomEntry"]>>().toEqualTypeOf<
  [customType: string, data: unknown]
>();
expectTypeOf<ReturnType<CoreReplayState["appendCustomEntry"]>>().toEqualTypeOf<void>();
expectTypeOf<Parameters<PluginReplayState["appendCustomEntry"]>>().toEqualTypeOf<
  [customType: string, data: unknown]
>();
expectTypeOf<ReturnType<PluginReplayState["appendCustomEntry"]>>().toEqualTypeOf<void>();

type Patch = Parameters<typeof patchSessionEntry>[0];
type StoreUpdate = Parameters<typeof updateSessionStoreEntry>[0]["update"];
type EntryWrite = Partial<Omit<SessionEntry, "$creatorSession">>;
type PublishedResult = Promise<Partial<SessionEntry> | null> | Partial<SessionEntry> | null;
expectTypeOf<Patch["update"]>().toEqualTypeOf<
  (
    entry: SessionEntry,
    context: { existingEntry?: SessionEntry },
  ) => Promise<EntryWrite | null> | EntryWrite | null
>();
expectTypeOf<
  (entry: SessionEntry, context: { existingEntry?: SessionEntry }) => PublishedResult
>().toExtend<Patch["update"]>();
expectTypeOf<Patch["assertCommitAllowed"]>().toEqualTypeOf<(() => void) | undefined>();
expectTypeOf<ReturnType<NonNullable<Patch["assertCommitAllowed"]>>>().toEqualTypeOf<void>();
expectTypeOf<StoreUpdate>().toEqualTypeOf<
  (entry: SessionEntry) => Promise<EntryWrite | null> | EntryWrite | null
>();
expectTypeOf<(entry: SessionEntry) => PublishedResult>().toExtend<StoreUpdate>();
expectTypeOf<ReturnType<typeof getSessionEntry>>().toEqualTypeOf<SessionEntry | undefined>();
expectTypeOf<ReturnType<typeof patchSessionEntry>>().toEqualTypeOf<Promise<SessionEntry | null>>();
expectTypeOf<ReturnType<typeof updateSessionStoreEntry>>().toEqualTypeOf<
  Promise<SessionEntry | null>
>();
