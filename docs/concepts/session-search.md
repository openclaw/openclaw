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

Each result has a `sessionKey`, `messageId`, `sessionId`, timestamp, role, and short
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
- A search without `sessionKey` can match the question you just asked. If all hits come from the current session, use more distinctive words, or find the session with `sessions_list`.
- With SQLite storage, when more than 20,000 messages contain the words, only the newest 20,000 are ranked, unless you may see too few of them. Add a distinctive word to reach older ones.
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
- Chats in [cold storage](/reference/session-management-compaction/maintenance#cold-transcript-storage) are searched too. After an upgrade, chats moved there by an earlier version are added in the background while cold storage is turned on. Until then, message search on the Sessions page and the `sessions_search` tool report how many chats they left out. The command palette does not. Chats stored by much older versions are added only after `openclaw doctor --fix` updates them. A chat whose archive file cannot be read stays left out, and the Gateway log names it.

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
