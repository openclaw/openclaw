---
summary: "Search past session transcripts and reopen the matching context"
title: "Session search"
read_when:
  - You need to find something discussed in an earlier session
  - You want to understand session search privacy or limits
---

# Session search

Session search finds exact words in past conversations. Agents use the
`sessions_search` tool. You use the command palette or the Threads page in the
Control UI.

Only user and assistant text is searchable. Tool results, reasoning, and images are
not. New messages are searchable at once.

For meaning-based recall and saved memory files, use
[`memory_search`](/concepts/memory-search) instead. Its
[experimental session-memory corpus](/concepts/memory-search#session-memory-search)
covers transcripts too.

## Agent search

Each ordinary search result has a `sessionKey`, `messageId`, `sessionId`, timestamp, role, and short
excerpt. Pass the three IDs to `sessions_history` to reopen the conversation at that
message, even if the session was reset since. Use `limit` to set how many messages
surround it, and do not pass `offset`. If the message no longer exists, the history is
empty.

| Limit           | Value                                      |
| --------------- | ------------------------------------------ |
| Query length    | 4,096 UTF-16 code units; must contain text |
| Hits per search | 25                                         |
| Excerpt         | 300 UTF-16 code units                      |
| Total result    | 32 KiB                                     |
| Time            | 90 seconds                                 |

- Query words are literal text. Punctuation is not query syntax.
- Pass `sessionKey` to search one session.
- For a missing detail, use `recoverCurrent: true` without `sessionKey`. This searches verified user messages within a window of up to 256 indexed messages in the active conversation and returns up to five snippets. Recovery snippets have no `messageId` or `sessionId` for reading neighboring history. The current question, older messages without a recorded origin and assistant replies are excluded. Shared main and global sessions and unverified topics are ineligible. If the snippets are insufficient, ask for clarification instead of widening the search. Ordinary authorized searches and separate history reads still use their own scope.
- An ordinary search without `sessionKey` can match the question you just asked. If all hits come from the current session, use more distinctive words, or find the session with `sessions_list`.
- An existing Codex thread keeps its saved search arguments when you upgrade. Start a new thread to use `recoverCurrent` if the option is absent.
- If the search times out, narrow it. A timeout does not mean that nothing matches.
- `indexing: true`, or a completeness warning, means that results may be incomplete. Retry shortly.

<a id="visibility-and-output" />

## Visibility

Search follows the same rules as `sessions_history`.

<Warning>
By default (`tools.sessions.visibility: "all"`), an unsandboxed agent can search
sessions of every agent on the Gateway, including other people's conversations.
Excerpts are not masked and can contain credentials.
</Warning>

- Set `tools.sessions.visibility` to `agent`, `tree`, or `self` to narrow the scope. See [Visibility](/concepts/session-tool#visibility).
- Set `tools.agentToAgent.enabled: false` to block ordinary cross-agent access, or use `tools.agentToAgent.allow` to limit agent pairs. Subagent and ACP sessions that the agent started stay reachable under `tree` or `all`.
- Separate sessions per DM sender do not limit what the tools can see.
- Sandboxed agents see only the sessions they started, when spawned-session visibility is enabled.
- Incognito sessions are never searchable.

## Control UI search

- Message search covers the newest 2,000 matching messages in each agent's store. If you see **More matches may exist. Refine your search.**, add a distinctive word or narrow the session filters.
- The last word matches as a prefix: `session communi` finds **session communication**. The `sessions_search` tool matches whole words only.
- Title search ignores punctuation, so `per session communi` finds **Per-session communication controls**.
- In the command palette, exact titles come first, followed by the newest match. When the list is full, one older, shorter title can appear next.
- If no active chat or message matches, the command palette checks a limited set of titles and excerpts for partial words and common typos. Try `court dep` for **courtyard deposit** or `tram deposit` for words in separate messages in the same chat. Select an excerpt to open that message.
- The command palette includes sessions that an agent created and that you put in a sidebar group. It leaves out ungrouped spawned sessions and subagent runs.
- Archived transcripts in cold storage are not searched. Open the session to restore it and make it searchable.

<a id="index-lifecycle" />

## Languages and databases

Accents are ignored. When a Chinese, Japanese, or Korean query finds no whole-word
match, OpenClaw retries it as literal text.

Imported and rewound sessions are indexed in the background, starting with your next
search.

Ranking can differ between SQLite and PostgreSQL. See
[PostgreSQL search](/gateway/postgresql#search-on-postgresql) for the required
extensions.

## Related

- [Session tools](/concepts/session-tool)
- [Memory search](/concepts/memory-search)
