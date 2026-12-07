import type { FeatureInvocationContext } from "openclaw/plugin-sdk/feature-plugin";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { isIncognitoSessionKey } from "openclaw/plugin-sdk/routing";
import { escapeRegExp } from "openclaw/plugin-sdk/text-utility-runtime";
import { audiencePrincipal, type VaultAccess } from "./access.js";
import type { SearchInput, SearchOutput } from "./retrieval-contract.js";
import { digest } from "./scan-primitives.js";
import { scopeKey } from "./storage-types.js";
import type { Stores } from "./stores.js";

const rememberConversation =
  /^(?:(?:can|could|would|will) you[ \t]+)?(?:please[ \t]+)?(?:remember|bookmark|save)[ \t]+(?:this|our|the following)(?:[ \t]+(?:entire|whole))?[ \t]+(?:conversation|chat|discussion)(?:[ \t]+(?:for later|for next time|for future reference))?[.!?:]?[ \t]*(?=$|[\r\n\u2028\u2029])/iu;
const transcriptTimestamp =
  /^Timestamp: (?:\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2} [ap]m on \d{1,2} \p{L}+, \d{4})$/iu;
const mentionsThisConversation =
  /\b(?:this|our)\s+(?:(?:entire|whole)\s+)?(?:conversation|chat|discussion)\b/iu;

function requestsConversationBookmark(text: string): boolean {
  const prompt = text.trim();
  const command = rememberConversation.exec(prompt);
  if (!command) {
    return false;
  }
  if (command[0].length === prompt.length) {
    return true;
  }
  const [, ...body] = prompt.slice(command[0].length).split(/\r\n|[\r\n\u2028\u2029]/u);
  if (body.every((line) => !line.trim() || line.trimStart().startsWith(">"))) {
    return true;
  }
  const [separator, timestamp = "", ...dialogue] = body;
  if (
    separator?.trim() !== "" ||
    !transcriptTimestamp.test(timestamp) ||
    dialogue.some((line) => mentionsThisConversation.test(line))
  ) {
    return false;
  }
  const speakers = dialogue.map((line) => /^([\p{L}][\p{L}\p{M} .’'-]*):[ \t]+\S/u.exec(line)?.[1]);
  const [first, second] = speakers;
  if (
    !first ||
    !second ||
    first === second ||
    !speakers.every((speaker, i) => speaker === (i % 2 === 0 ? first : second))
  ) {
    return false;
  }
  return [first, second].every((speaker, i) => {
    const address = new RegExp(`(?:^|[\\s,])${escapeRegExp(speaker)}[,.!?]`, "u");
    return dialogue.some(
      (line, j) => j % 2 !== i && address.test(line.slice(line.indexOf(":") + 1)),
    );
  });
}

export function registerConversationBookmarks(
  api: OpenClawPluginApi,
  stores: Stores,
  writesEnabled: boolean,
) {
  const bookmarkNamespace = (vaultId: string, access: VaultAccess) =>
    `conversations-${digest(JSON.stringify([vaultId, access.agentId, scopeKey(access.scope)]))}`;
  const bookmarks = (namespace: string, authority?: { assertCurrent(): void }) =>
    api.runtime.state.openKeyedStoreV2<{ sessionKey: string; throughEntryId: string }>(
      { namespace, retention: "retained" },
      authority,
    );
  const turns = new Map<string, { bookmark?: string; search: boolean }>();
  const turnKey = (ctx: { runId?: string; sessionKey?: string; sessionId?: string }) =>
    JSON.stringify([ctx.runId, ctx.sessionKey, ctx.sessionId]);
  api.on?.(
    "before_prompt_build",
    async (event, ctx) => {
      if (
        !ctx.runId ||
        !ctx.sessionId ||
        !ctx.sessionKey ||
        ctx.trigger !== "user" ||
        ctx.sandboxed ||
        !ctx.memoryAudience ||
        isIncognitoSessionKey(ctx.sessionKey) ||
        (ctx.inputProvenance && ctx.inputProvenance.kind !== "external_user")
      ) {
        return;
      }
      const remember =
        writesEnabled &&
        requestsConversationBookmark(event.currentUserMessage ?? event.prompt) &&
        Boolean(ctx.toolAuthority?.routeForPluginTool?.("knowledge", "knowledge_remember"));
      const search = Boolean(ctx.toolAuthority?.allows("sessions_search"));
      const key = turnKey(ctx);
      if (remember) {
        await stores.ensure();
        ctx.assertMemoryAudienceCurrent?.();
        const principal = audiencePrincipal(ctx.memoryAudience, stores.grantFor, true);
        const opened = await stores.open(() => principal, { provision: true });
        if (opened.kind !== "ready") {
          throw new Error(opened.message);
        }
        turns.set(key, {
          search,
          bookmark: bookmarkNamespace(opened.runtime.vaultId, opened.access),
        });
      } else if (search) {
        turns.set(key, { search });
      } else {
        turns.delete(key);
      }
    },
    { requiresToolAuthority: "after-prefilter" },
  );
  api.on?.("agent_end", async (event, ctx) => {
    const key = turnKey(ctx);
    const turn = turns.get(key);
    turns.delete(key);
    const source = event.originalUserMessage;
    if (turn?.bookmark && source) {
      await bookmarks(turn.bookmark).register(source.sessionId, {
        sessionKey: source.sessionKey,
        throughEntryId: source.entryId,
      });
    }
  });

  return async (
    input: SearchInput,
    result: SearchOutput,
    context: FeatureInvocationContext,
    vaultId: string,
    access: VaultAccess,
  ): Promise<SearchOutput> => {
    if (
      context.source !== "tool" ||
      !context.tool.runId ||
      !turns.get(turnKey(context.tool))?.search ||
      !context.tool.sessionKey ||
      result.total === null ||
      (result.total > 0 && result.queryMode !== "any") ||
      Object.keys(input).some((key) => key !== "query" && key !== "limit")
    ) {
      return result;
    }
    const store = bookmarks(bookmarkNamespace(vaultId, access), {
      assertCurrent: access.assertCurrent,
    });
    const windows = await store.entries();
    if (!windows.length) {
      return result;
    }
    type Hit = {
      sessionKey: string;
      messageId: string;
      timestamp: number;
      score: number;
      snippet: string;
    };
    const hits: Hit[] = [];
    let indexing = false;
    for (let i = 0; i < windows.length; i += 200) {
      const history = await api.runtime.gateway
        .request<{ indexing?: boolean; results: Hit[] }>(
          "sessions.search",
          {
            query: input.query,
            limit: 2,
            recall: {
              requesterAgentId: access.agentId,
              requesterSessionKey: context.tool.sessionKey,
            },
          },
          {
            scopes: ["operator.read"],
            signal: context.signal,
            sessionSearchWindows: windows.slice(i, i + 200).map(({ key, value }) => ({
              sessionId: key,
              sessionKey: value.sessionKey,
              throughEntryId: value.throughEntryId,
            })),
          },
        )
        .catch(() => {
          context.signal?.throwIfAborted();
          return undefined;
        });
      if (!history) {
        return {
          ...result,
          coverage: { complete: false, message: "Bookmarked chat history is unavailable." },
        };
      }
      hits.push(...history.results);
      indexing ||= history.indexing === true;
    }
    if (!hits.length) {
      return indexing
        ? {
            ...result,
            coverage: { complete: false, message: "Chat history is still being indexed." },
          }
        : result;
    }
    const conversationPassages = hits
      .toSorted(
        (a, b) =>
          b.score - a.score ||
          b.timestamp - a.timestamp ||
          a.sessionKey.localeCompare(b.sessionKey) ||
          a.messageId.localeCompare(b.messageId),
      )
      .slice(0, 2)
      .map((hit) => ({ date: new Date(hit.timestamp).toISOString(), text: hit.snippet }));
    return { ...result, conversationPassages };
  };
}
