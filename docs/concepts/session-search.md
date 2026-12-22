---
summary: "Search past session transcripts and reopen the matching context"
title: "Session search"
read_when:
  - You need to find something discussed in an earlier session
  - You want to understand session search privacy or indexing
---

# Session search

`sessions_search` searches the user and assistant text in visible past sessions. Each result
includes a `sessionKey`, timestamp, role, and a short matching excerpt. Pass the returned
`sessionKey`, `messageId`, and `sessionId` together to `sessions_history` to reopen the matched
context, including retained history from before a session reset. Without `messageId`, history
returns the newest reset-relative tail. An explicit `messageId` that remains in that
current view, including a pre-reset row kept after reset, keeps current-view behavior
and can include later post-reset turns. An explicit `messageId` for a retained
active-path row outside the current view opens that original closed interval and does
not mix later post-reset turns.

Anchored reads use `limit` to bound the surrounding messages. Omit `offset` when using an anchor.
Large transcript windows may return fewer messages to stay within the source byte limit.
Jump-to-message reads retain the requested message, and directional history cursors continue
through adjacent large messages without skipping them or reporting a false end of history.
For SQLite transcript history, a missing or off-path message returns empty history rather than
the newest tail; a `sessionId` that does not belong to the selected session key is rejected.
These rules also apply in local embedded mode, without a running Gateway.

## Visibility and output

Search uses the same configured session visibility rules as `sessions_history`. The default
`tools.sessions.visibility: "all"` permits unsandboxed callers to search sessions across agents on
the Gateway, including other users' conversations. Cross-agent access is on by default and governed
by `tools.agentToAgent`; set `enabled: false` to block ordinary cross-agent access or use `allow` to
restrict agent pairs (requester-owned native subagent and ACP child sessions stay reachable under `tree` or `all`). Set explicit `agent`, `tree`, or `self` when callers need narrower session visibility.
Per-peer DM routing separates conversation context but does not restrict session-tool visibility.

Results outside the caller's effective visibility scope are removed before result limits are
applied. Sandboxed agents remain limited to sessions they spawned when spawned-session visibility
is enabled. Incognito sessions remain excluded; narrowing visibility from `all` blocks ordinary
cross-agent access.

Excerpts preserve transcript text, including credentials. Results are bounded by count, excerpt
length, and total response size.

Queries must contain text and cannot exceed 4,096 UTF-16 code units. A search
returns at most 25 hits. The tool trims each excerpt to 300 UTF-16 code units
plus an ellipsis when needed, within a 32 KiB result budget. Query words are
literal text; punctuation does not become database query syntax.

Broad searches query the transcript indexes directly, including archived sessions.
Matching session keys pass the current visibility checks before result limits are
applied. Searches do not page through the session inventory or retain an authorization
snapshot between requests. Passing `sessionKey` restricts the search to that session.

An unscoped search can match the question you just asked. If all the matches are
from the current session, that does not rule out earlier work. Retry with a few
distinctive topic words, or use `sessions_list` to find a likely session and
`sessions_history` to read it.

If OpenClaw can't confirm that the index is up to date quickly, the tool returns
the matches it has with a completeness warning. Retry shortly to check again.

Each transcript search request allows up to 90 seconds, leaving dispatch and
authorization headroom around the reader's 60-second budget, including worker admission.
If it times out, retry `sessions_search` with a `sessionKey` to search one session
or more specific query keywords. A timeout does not mean that no matching
conversation exists.

## Control UI search

The command palette and Threads page send their session filters to the Gateway, which
searches the authorized indexed history in that scope. The browser does not download
a session roster to choose which transcripts to search, and a roster page size does not
exclude older matching sessions.

Like a chat app, message search favors recent conversation. In each agent's transcript
store, it ranks the best matches among the newest 2,000 matching messages in scope, so typing
stays fast in large histories. Results from several agents are then merged by relevance, so
this is not a single recency order across agents. When a search returns more than one page of
matches or reaches that cap, the command palette and Threads page show **More matches may
exist. Refine your search.** If the cap is reached before anything matches, they say that no
message matched in recent history. Words you add are matched across the whole scope before the cap
applies, so adding a distinctive word or narrowing the session filters reaches older
messages. "Newest" follows index order, so a reindexed older
transcript can count as recent. The agent-facing `sessions_search` tool is not capped.

Title searches treat punctuation and repeated whitespace as word separators, so
`per session communi` finds a conversation titled **Per-session communication
controls**. The command palette uses the same matching rule when grouping results
under Sessions or Messages. Identifier searches retain their literal matching.

When you keep typing while a session list search is in progress, the command
palette sends only your latest query after that search finishes. Live sessions
and archived titles have separate requests, so a slow archive lookup doesn't
delay live results.

Control UI message searches first match the final word as a prefix and require
the preceding words in full. For example, `session communi` finds **session
communication**. The agent-facing `sessions_search` tool keeps exact-word matching.

In the command palette, exact titles come first. Recent chats follow, with room
for a short title that might otherwise fall off the list. If no active chat or
message matches, try two or three distinctive words, such as `tram deposit`.
The palette then checks a limited set of titles and message excerpts. It can
match the start of each word (`court dep` for `courtyard deposit`), find words in
separate messages in the same chat, and recognize some typos when the first few
letters are correct. Choose an excerpt to jump to that message.

The command palette also finds agent-created conversations assigned to a custom
sidebar group, by title or transcript, after you switch to another conversation.
Ungrouped spawned sessions and subagent runs remain excluded from the palette.
Groups do not grant access to private conversations or include incognito or
archived sessions in active search.

Search returns a bounded set of the best matches. More matches than the result limit shows the
note above; refine the query to narrow the results. Unconfirmed
search completeness and cold archived transcripts excluded from search have separate status
messages. Cold transcript history becomes searchable again when its session is opened
and the history is restored. Search does not restore archived history automatically.
Cold sessions are excluded as soon as archival commits. Maintenance removes their
old full-text rows in bounded write transactions and resumes interrupted cleanup
on a later pass; pending cleanup does not expose archived hits.

## Index lifecycle

OpenClaw stores a full-text index with the transcript rows in each agent's database.
New user and assistant messages are indexed in the same transaction that persists them, so the
index never lags live conversations; tool results, reasoning blocks, and images are excluded.
Only the transcript's active branch is searchable.

Transcripts that predate the index (for example, sessions imported by `openclaw doctor`) and
sessions whose active branch was rewound are reindexed by a background reconciliation that starts
with the next search. Deleting a session removes its index entries in the same transaction.

A response with `indexing: true` means search completeness could not be confirmed, not necessarily
that indexing is running. Returned matches remain usable, but results may be incomplete;
retry shortly.

SQLite search uses its Unicode word tokenizer with diacritic removal. PostgreSQL
search uses the `simple` text configuration with `unaccent`, retaining literal
word, phrase, and prefix matching. Its native ranking is engine-local, so scores
and result order can differ from SQLite. See
[PostgreSQL search](/gateway/postgresql#search-on-postgresql) for extension
requirements and supported modes.

If a durable transcript search returns no word matches, Chinese, Japanese, and
Korean terms are retried as literal substrings. Other terms keep their word or
prefix matching. Control UI searches check only the newest 2,000 messages in scope during
this retry and report the cap as above, so narrow the session selection to reach older
messages. The agent tool scans the whole selected scope. Agent recall streams this retry once, retaining only the
bounded best matches. It finishes the pass even after finding matches because a later
message may have a newer timestamp. It does not expand word searches that already found hits.

Agent namespace prefixes are literal, including underscores in agent IDs.
The default-agent PostgreSQL RPC search uses a planner-selective prefix predicate
so selective text queries can start from the full-text index. Explicit session
selections and other search scopes can use different plans.

## Session search vs. memory search

Use `sessions_search` for exact words or phrases from raw session transcripts. Use
[`memory_search`](/concepts/memory-search) for durable memory files and semantic recall. The
[experimental session-memory corpus](/concepts/memory-search#session-memory-search) is the semantic
complement to this exact transcript search.

## Related

- [Session tools](/concepts/session-tool) — the `sessions_*` tool surface that exposes this search
