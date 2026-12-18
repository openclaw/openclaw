---
summary: "Prompt caching knobs, merge order, provider behavior, and tuning patterns"
title: "Prompt caching"
read_when:
  - You want to reduce prompt token costs with cache retention
  - You need per-agent cache behavior in multi-agent setups
  - You are tuning automation cadence and cache-ttl pruning together
---

Prompt caching lets a model provider reuse an unchanged prompt prefix (system/developer instructions, tool definitions, other stable context) across turns instead of reprocessing it every request. This cuts token cost and latency on long-running sessions with repeated context.

OpenClaw normalizes provider usage into `cacheRead` and `cacheWrite` wherever the upstream API exposes those counters. Usage summaries (`/status` and similar) fall back to the last transcript usage entry when the live session snapshot lacks cache counters; a nonzero live value always wins over the fallback.

OpenAI-compatible routes accept both nested `prompt_tokens_details.cached_tokens`
and top-level `cached_tokens` counters, including the forms documented by Together
and StepFun. When a provider omits cache counters, its cache hit rate is unknown;
the absence of telemetry does not mean the provider processed every token again.
Usage cache hit rates leave out the input and cache-write tokens of calls without a
cache read count; their tokens and cost still count toward usage totals.

Provider references:

- [Anthropic prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
- [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)

## Keep model settings stable

Prompt-cache reuse depends on provider request configuration as well as prompt
text. Changing the model always starts a different cache lineage. Changing the
thinking or reasoning level can also invalidate reuse even when the prompt and
model stay the same. Supported native OpenAI Responses requests preserve the
original effort and append turn-scoped configuration controls, including after
transport expiry or a Gateway restart when saved replay metadata and history
still match. See [OpenAI reasoning changes](/providers/openai). Other OpenAI
models or incompatible modes can still reprocess the full prefix. Anthropic
likewise documents cache invalidation when its thinking budget, effort, or mode
changes.

If cache continuity matters, choose the model and thinking level when creating
the session and keep both stable. Start a new session for a planned change.
Invalidating reuse means the next request misses that cached state; it does not
necessarily delete the provider's older cache entry before its normal expiry.

## Stable tools between turns

Computer definitions capture the capabilities and target scope present when the
session's tool surface is established, using the provider-specific guidance and
action schema. The session checkpoint retains those description and schema bytes
across later discovery and reconnects. Selecting or refreshing a desktop reports
its current capabilities in a tool result; it never rewrites that definition.
An unavailable action returns a structured refusal naming the currently available
actions. Current observation references and authorization still govern execution.
Provider configuration changes invalidate the tool pin; device readiness does not.
The existing route and history-boundary refresh contracts remain in effect.

The `sessions_yield` description does not change with sibling tool availability.
Per-turn prompt-hook tool restrictions gate execution while retaining the session's
provider definitions. The tool set and every definition are fixed at the first
request of a prompt series, whatever starts a later turn (user, cron, wake, or
restart recovery). A tool that a later turn builds but the series did not send
waits for the next series; a pinned tool that a turn did not build stays listed
and refuses its calls. A tool or plugin configuration change starts a new pin.

Every turn of a session builds the same list, whatever the Tool Search settings
(`tools.toolSearch` on or off, any `mode`, `include` or `exclude` selections) and
whether the run uses Code Mode. A per-turn limit refuses a call instead of removing
the tool from the list:

- `message` is listed on every turn of a session that has a supported source or a
  configured messaging route: user, cron, wake, subagent completion, and
  child-session turns. A turn whose reply delivery or tool policy does not allow
  the message tool refuses the call with a visible message. The turn's own
  delivery rules still decide whether a send is allowed. A session with neither,
  such as `openclaw agent --local` on an install without channels, omits it.
- A run's `toolsAllow` (scheduled runs, queued follow-ups, and cross-session
  events) and group `tools` / `toolsBySender` policy keep the session's tools
  listed and refuse each call they do not allow with a visible message, including
  calls made through `dispatch_action`. They refuse the same calls as when they
  removed those tools from the list, so every sender in a group chat sends one list.
  Configured MCP servers are included: a group or sender deny of an MCP tool
  (`bundle-mcp`, `group:plugins`, `<server>__*` or the exact tool name) keeps the
  server connected and its tools listed, and refuses the denied sender's calls.
  The first narrowed turn in a session, such as a read-only Talk consult, waits
  for those servers to start and list their tools (about 0.35 s for a small local
  stdio server, longer for `npx` or `uvx` servers), and later turns reuse that
  list. CLI backends and the Codex harness still connect only the servers the
  current turn allows.
- Tools that need a client capability, such as `screen` and plugin tools with
  `requiredClientCaps`, are listed on every turn. A turn whose client lacks the
  capability refuses the call and names it. Their definitions do not depend on
  the requesting client: `show_widget` keeps the same guidance and `screen` keeps
  `github_identity_settings` when a turn comes from a client without inline
  widgets or GitHub settings, such as the TUI, and that turn's call is refused.
  `ask_user` is listed on every turn
  too; a turn whose channel or client cannot take a question refuses the call and
  asks the agent to put the question in its reply.
- The deferred MCP tool directory is part of the system prompt's deferred-tool
  section, not the `tool_search` definition. An MCP server that connects,
  disconnects, or changes its tools later reaches the model as an appended
  prompt update. With `agents.defaults.experimental.usageRankedToolIndex`, a server that
  drops out and reconnects keeps its tools' learned rank, so the directory returns
  to the same text.

An invited participant's turn lists the same tools as the session owner's turn,
so switching between the owner and a participant keeps the prompt cache. The
participant's tool limit applies when a tool is called: a call outside it does
not run and returns a refusal that says whether the session creator can grant
that tool. Tool search and `tool_describe` show the session's whole catalog, and
calling a catalog tool outside the limit is refused the same way. The
participant's turn message says which tools they can call. Under the QuickJS
Code Mode executor, a participant turn reuses the owner's Code Mode list once an
owner turn has started it and that list covers every tool the participant's turn
built, and calls a participant's cell makes are refused the same way. Under the default
`node` executor, or when QuickJS is unavailable, participant turns run without
Code Mode, so a session that uses Code Mode lists different tools for the owner
and a participant.

An isolated cron run starts its own request series. `/btw` and Side chat questions fork the session and reuse its request series.
They list only the tools allowed for that run. A memory flush reuses matching
session prompts and tools without widening what it can execute; overflow recovery
and flushes without a usable pin keep their smaller request.

A change to a requester's MCP listing starts a new series on every tool surface.
After sign-in, the account tools
replace the sign-in action; in a shared chat, each person sees their own account's
tool descriptions. Token refreshes and ordinary tool discovery do not restart the
list. Internal continuations keep the same definitions but cannot use a person's
account.

A tool already in the pinned list keeps its pinned definition. A turn that builds
it with a different description or schema
(for example, a `message` tool shaped by the current client) is sent the pinned
definition, its calls are validated against that definition, and the Gateway
logs `tool definition differs from the session pin` once per session and tool,
naming the tool and the differing fields. The new definition applies after
compaction, `/new` or `/reset`, a model or route change, or a tool policy change.

Within an embedded run, bounded transcript reloads retain the admitted history
boundary even when its compaction summary falls outside the loaded window.
Actual compaction or reset starts a new prompt series. Permission changes still
apply immediately through execution gates and in-history instruction updates;
they do not require replacing the earlier system prompt.

CLI continuations retain the conversation's recorded presentation capabilities,
including Control UI formatting, without borrowing its delivery route or authority.
This holds for every turn source: `sessions_send` turns and subagent completions
run on the internal channel, and exec completions keep their producer's route, yet
their system prompt still describes the session's own recorded conversation, including
its group activation and reply visibility. The turn's routing arrives in its runtime
context and still decides delivery.
Scheduled turns inside an existing conversation retain its full automations
definition; job-scoped execution still rejects actions outside the current job.
The automations definition depends only on config and session facts:
`tools.gatewayPolicy.automations.scope`, `allowCommandJobs`, `cron.triggers.enabled`
and whether the session is a job-scoped automation session. Every turn of a
conversation lists the same full shape, including agent reassignment, command
payloads and on-exit schedules, whatever authority the turn holds, so a Gateway
restart, a relay, a provider-review continuation or a goal resume keeps the same
tool definitions. Each call is then checked against the turn's own authority:
a turn without automation management cannot use those fields, and a
management-only turn can only list, get, update, run, remove or bind
automations. Caller-only configurations (`scope: "caller"`) keep the narrower
schema for every turn. Delegated setup lists both approval routes; the
requesting turn still decides where the approval goes.

Restart and scheduled-turn orphan recovery use the same bounded model-history
selection as session startup. Transcript-only metadata does not replace that
history with a shorter navigation window or remove its earlier provider inputs.

Client-capability tool listing uses the session's recorded operator declaration.
Internal wake and restart-recovery turns retain the same tool definitions and
Code Mode catalog, including `screen`, without borrowing execution authority.
The next operator declaration updates that session fact; current-turn execution
gates and the live requesting-browser check still enforce calls.

Message-tool listing uses configured channel capabilities and the recorded prompt
source, not connection health or the current turn’s reaction grant. A WebChat
operator declaration retains local prompt-reaction support even when the session
keeps an external delivery route. A session with neither a supported source nor a
configured messaging route omits the tool. This presentation-only omission does
not become a permanent restriction on children or automations; their final policy
and schema checks still apply.

GitHub tool listing follows the session's Gateway publication capability and
workspace support, not the current turn's operator or GitHub identity. Operator,
channel, scheduled, heartbeat, and senderless wake turns retain the same
`github_publish` definition and catalog while those facts are unchanged. The
Gateway checks current identity, target access, and full operator write authority
for privileged PR actions when called. Listing an action does not grant it.

With Tool Search or Code Mode active, `computer` and `github_publish` can stay
deferred for the full prompt series. Looking up or calling them does not add
their definitions to the provider tool list.

The `message` description and schema use the session's channel, bound account,
and configured bindings, not the current turn's source. CLI, restart recovery, and subagent
announcement turns in the same conversation keep identical definitions,
including turns without a current-prompt reaction grant. Scheduled sessions retain
their creator's account scope; sessions without a bound account use the configured default.
Code Mode keeps its `exec` and `wait` schemas stable when the enabled catalog
changes. Its current callable index and capability guidance follow the stable
prompt prefix; supported in-history prompt updates append changes to the
conversation. Reaction
execution still requires the current prompt's live authority; an advertised
action does not grant permission to execute it.

Settled-turn finalization (the request that asks for a final answer after a
turn ends with only `NO_REPLY`) is one more request of that turn. On protocols
where `tool_choice` is outside the cache key (OpenAI Responses and Anthropic
Messages), it sends the turn's last request (system prompt, tools, parameters,
cache key and history) unchanged, followed by its own new items and
`tool_choice: none`, so it reads the turn's cached prefix and cannot call a
tool. It falls back to a tool-free prompt under a run-scoped cache key on other
protocols, when the provider rejected the turn's context, when the turn's
prepared request was a `previous_response_id` delta, or when its last item is
missing from the recovery's history.

Inter-session messages steered into an active turn carry their source envelope
on the first model request. Reopening the session replays the same envelope,
including for subagent completion deliveries, instead of adding it to earlier
message text on the next run.

Live embedded turns carry watched-group membership and titles beside the current
turn instead of rebuilding the system suffix. Routes that retain runtime context
replay earlier snapshots unchanged. The watch registry and existing read-access
gates still determine what the model may see; a watch never grants send access.

Embedded and CLI-backend turns also carry producer-marked conversation and delivery instructions
beside the current turn, along with the current exec and elevated state, so channel,
heartbeat, and inter-session turns in one session share the system prompt. Exec
authorization still comes from the current turn's execution gates. Subagent role,
rules, output format, restrictions, and conditional spawning rules remain in the
system prompt on launch and follow-up.
The task message carries the actual completion mode, depth, requester, and label.
Unmarked spawn-profile and attachment additions keep their existing system placement.
Configured instructions outside the marked conversation section remain in the
system prompt. Skill, tool, memory, and configuration refreshes retain their
existing update behavior.

Embedded sessions keep these instructions in full in the transcript. A full-history
Chat Completions or Anthropic Messages request with structured runtime-context carriers can explicitly renew
an identical turn-instruction block instead of repeating it. Only that block
applies again, not adjacent grants, delivery notes, or user text. If a fork,
compaction, or retry omits the preceding block, the request sends the full
instructions from its retained turn. It also sends the full block after intervening
messages with quoted instruction delimiters or opaque content such as media or tool
calls: a local template can render runtime and human content under the same role.
Other transports, including Responses with
server-side compaction checkpoints, do not use these references. Anthropic Messages
sends the whole projected history on every request, and its context edits clear only
tool uses, so a renewal always has its full block in the same request. Changed instructions
are always sent in full.

Returned `sessions_send` results carry their success, truncation, and failure
guidance beside the receiving turn, including recovered deliveries, on embedded
and CLI backends alike. These instructions keep their wording without changing
the earlier system prefix.
Unrelated caller-supplied system instructions retain their existing placement.

Background results accepted during an active run remain immediately visible and
durable, but enter model history only at the next request boundary. An appended
`openclaw.background-result-placement` transcript marker references the original
result entries and its preceding entry. Live requests and replay consume that
same placement, after any assistant output already committed. Accepted result
bytes are never rewritten. If a run stops before placement, its next request
places the pending result. Transcripts without placement markers keep their
existing interpretation; older readers omit pending results rather than insert
them ahead of signed output.

## Keep replayed tool results stable

Image attachments use the same agent image sanitization on initial submission and
history replay. Replay loads the original attachment bytes without a separate
delivery resize, so an aborted turn or session reopen preserves the image prefix.

OpenClaw applies the same tool-result text cap before the first model request
and when persisting the result. Subsequent turns therefore replay the same
bounded text instead of introducing a different truncation notice. Tool text
is preserved without secret masking. Large batches can exceed
the aggregate result budget when reducing them would rewrite already-sent
history; session pruning and compaction remain the owners of intentional
history changes.

When a preflight check predicts overflow, OpenClaw can cap results from the
current tool batch before sending them. If that cannot make room, it compacts
retained history instead of truncating previously sent results in place.
Recovery after an actual provider rejection can still truncate those results.

OpenAI Chat Completions also preserves valid native tool-call IDs during replay
and disambiguates repeated IDs deterministically. Changing result text or IDs
between turns can invalidate an otherwise reusable provider prefix. Stable
request inputs support cache reuse; actual hits still depend on the provider.

Responses replay derives synthetic assistant message IDs from recorded source-turn
identity when available. Retiring earlier history therefore preserves the IDs of
retained failed-turn markers. Error diagnostics remain transcript metadata and do
not enter the provider request.

OpenAI requests use one cache key per agent, provider, API, base URL, model and
auth profile unless the caller supplies an explicit key. A new session of the
same agent on the same route and credential therefore reads the system prompt and
tools the previous session already cached; the session, host and history
differences all follow that shared prefix. Operator, WebChat, private subagent
completion, requester-settle, and recovery turns share this identity. The current
client and reply delivery route do not select a different cache key.

## Warm compaction requests

Automatic compaction at a request boundary sends its summary request as the
session's next normal request: the same system prompt, tools, `tool_choice`,
output limit, thinking settings, cache key and every earlier message, plus one
appended user item that asks for the summary. The provider therefore reads the
prompt prefix it already cached instead of processing a separate summarizer
request. The appended item is sent once and is never replayed, so the Anthropic
and Chat Completions transports place no cache marker on it. The history markers
are the ones the normal request would carry, so the request writes only what that
request would have written, such as a new user message. On routes without prompt
caching the request is still correct and costs ordinary input.

This applies on every built-in route except sessions whose compaction belongs
to a context engine, and memory-flush turns. Manual `/compact` and overflow
recovery send a separate summary request that carries the full history. See
[Compaction](/concepts/compaction#when-compaction-runs).

## Idle keep-warm

When an interactive session goes idle with a large cached prompt, the Gateway
sends one read-only prewarm request shortly before the provider's cache lifetime
ends. The prewarm is the session's own next request (pinned system prompt and
tool definitions, history, cache markers, cache key with the session's
authoritative compaction boundary count, thinking settings, fast-mode
`service_tier`, and `tool_choice`) with one trailing placeholder item that is never cached or
answered, sent so that the provider generates no output, or one token where the
API has no zero-output request:

- Anthropic Messages (direct API, setup-token, compatible proxies, GitHub
  Copilot Claude): `max_tokens: 0` without streaming. The reply is empty and
  bills no output tokens.
- OpenAI Responses: `prompt_cache_options.prewarm: true`, with the lifetime the
  session already sends. When the session's turns continue a stored response
  chain (`previous_response_id`), the prewarm continues from the session's last
  response and sends only its placeholder item, so it reads the same prefix the
  next turn will. Without a live chain (for example after a Gateway restart) it
  sends the full history.
- Chat Completions (OpenRouter, Moonshot and other compatible routes): the
  output cap set to 1 token. The cap is not part of the cached prefix.

The prewarm reads the cached prefix and so restarts its lifetime. Nothing is
written to the transcript. Each prewarm records its usage as an internal
`model.usage` diagnostic of a background session fork, like other forks.

A session gets prewarms only when all of these hold:

- The route has a known cache lifetime from 5 minutes to one hour, from the first of:
  - OpenAI Responses: the documented 30-minute lifetime on the native API
    (GPT-5.6 and later).
  - The cache-write tier the session's own responses reported (5 minutes or 1
    hour). This covers Anthropic on any route that sends Anthropic cache
    markers: the direct API, setup-token, compatible proxies (including ones that
    force 1 hour), GitHub Copilot Claude, and Claude through OpenRouter or other
    Chat Completions routes, where the tier is the one the request's markers
    asked for.
  - The lifetime the route's provider plugin declares for an implicit cache:
    Kimi on Moonshot's own API (5 minutes, measured; Moonshot documents none).

  Routes whose cache outlives an idle half hour need no prewarm and get none
  (DeepSeek, Z.AI GLM and xAI Grok, measured), as does a 12-hour OpenAI
  lifetime, which a read does not restart. Gemini gets none: its implicit cache
  is best-effort, a 1-token read often does not count as a hit (never, in
  measurements on Gemini Flash), and reads did not reliably keep the cache for
  the next turn. Routes with an unknown lifetime get none: ChatGPT sign-in,
  third-party hosts serving open models, Kimi through OpenRouter, and Vertex.
  Local models have no billed cache, so there is nothing to keep warm.

- The route's transport can send a prewarm: Anthropic Messages, OpenAI
  Responses, or Chat Completions. Bedrock Converse gets none even though
  its replies report a cache-write tier, because it would answer the prewarm as
  an ordinary request. Chat Completions on the native OpenAI API gets none:
  OpenAI fails a reasoning reply cut short by the one-token cap instead of
  returning it, so those sessions keep their cache countdown but get no
  prewarm (OpenAI Responses, the provider's default, prewarms). Claude with
  budget thinking gets none: Anthropic sizes the thinking budget from the
  output cap, and a changed budget invalidates the cached conversation, so a
  capped prewarm would rewrite the history it meant to read. On Chat
  Completions routes (such as OpenRouter) any reasoning setting counts; the
  prewarm is refused before it is sent, logged as a skip, and other sessions on
  the provider keep their prewarms. With `cacheRetention: "none"` the request carries no
  cache markers, so it gets none even when earlier replies wrote a cache.
- The session runs on the embedded OpenClaw runtime (non-embedded harnesses
  such as Codex or Agents API get none).
- Fast mode is not `auto`: auto mode picks the service tier from each run's own
  clock, so a prewarm cannot match the tier of the session's last request.
- The request would not ask for OpenAI's `ultrafast` service tier: OpenAI rejects
  a prewarm on that tier, and a model without Ultrafast refuses the request
  rather than sending Fast, so such a session is skipped before any request is
  sent and other sessions on the provider keep their prewarms. Routes that send
  no OpenAI service tier, such as Anthropic, still get prewarms in ultrafast mode.
- The last reply settled on the session's current route, with no compaction,
  reset or model change after it, its prompt was at least 50,000 tokens, and it
  still has headroom below the model's compaction threshold. A turn that handed
  off to subagents with `sessions_yield` also counts as settled once the yield
  succeeded and every tool call in that batch has its result (a yield that found
  nothing to wait on, deferred or failed does not count), so the cache stays warm while the parent
  waits for its children. A yield that found an earlier wake still armed counts
  once its run finished there; one that left the turn open, or found only paused
  children, does not. Peer mail that was still queued when the turn yielded is
  saved after the yield's results and stays part of the handoff; any other
  message after the results starts a new turn. A handoff gets prewarms only, never an idle summary,
  and none when a scheduled job or another session started the turn. When a
  child's completion report starts the turn, the handoff takes the origin of the
  turn that spawned the children still awaited. Ambiguous, missing or retired
  attribution gets none, as does any handoff still awaiting a child that a
  restart retired, or that no child or wake-armed background command can
  resume any more (a child paused for a message does not count). A report never moves the 12-hour stop below past the person's delegation. A message
  steered into a running turn does not change who started it. A tool call that is still running gets none.
- A person used the session within one cache lifetime of its last request.
  Automation runs, subagents and ACP sessions get none. With
  [idle summaries](#idle-summary) turned on, sessions that get one are the
  exception: they get prewarms whatever started their last turn, except
  subagent, cron-run, ACP and internal sessions.
- The request does not use Anthropic budget thinking, a forced tool or
  structured output, which cannot be prewarmed without changing the cached
  prefix.

Prewarms stop when the user sends a message (the next turn re-anchors the
schedule), after a miss (the prewarm read less than half the prompt, wrote
more than it read, or generated more than 16 output tokens because the route
ignored the cap), after an error (the provider pauses for 15 minutes), after
12 hours, and after a budget that keeps all prewarms below half the cost of
one cache rewrite: `(write − read) / (2 × read)` prices relative to input, at
most 24, or 3 when the route has no prices. A prewarm that cannot leave at
least 10 seconds before the cache expires sends nothing; one delayed behind
other sessions' prewarms still sends while it can. An idle summary keeps the
earlier cutoff: it starts only in the first half of the time between its due
point and the cache's expiry.

When a session whose last settled reply had a prompt of at least 50,000 tokens
is ruled out by one of these reasons, the Gateway logs
`Prompt cache keep-warm skipped` at info with the reason and a hash of the
session key. Each session logs a reason once until it changes; the Gateway
remembers the last 256 skipped sessions in memory, so with more, or after a
restart or keep-warm is turned off and on, the same reason can log again:
`route changed`,
`fast mode auto`, `model unavailable`, `near context limit`,
`no known warmable lifetime`, `prewarm unsupported on the ultrafast tier`, `prewarm unsupported on this route`
or `not interactive`. No settled reply (including a tool call still running), a
non-embedded runtime and a lapsed wake log at debug only. A used-up prewarm
budget and a provider backoff send nothing without a log line; the failed
prewarm that starts a backoff logs a warning.

The schedule comes from stored facts: the transcript's last reply and the
session row's `promptCacheKeepWarm` record of the last prewarm (its time, route,
the reply it warmed and the prewarm count since the last human turn). A Gateway
restart therefore resumes a series where it stopped. Cache-TTL pruning reads the
same record as a cache touch, so a prewarmed cache is not pruned as expired.

Each settled run and each prewarm also records `promptCacheExpiresAt` on the
session row: the cache touch plus the same lifetime keep-warm uses (the OpenAI
Responses lifetime, the observed 5-minute or 1-hour write tier, or the lifetime
the provider plugin declares). A route with no known lifetime records none. The
Control UI counts down to it in the context ring's Usage table and in `/usage`.

Set `agents.defaults.promptCacheKeepWarm: false` to turn it off.

### Idle summary

Idle summaries are on by default. To turn them off, use the Control UI under
**Settings → Agents → Advanced settings → Defaults → Compaction → Idle compaction**
(or search Settings for "idle compaction"), or set in config:

```json5
{
  agents: {
    defaults: {
      compaction: { idle: false },
    },
  },
}
```

With the setting off, keep-warm sends its normal prewarm series and nothing is
summarized or held. With it on, a session whose last prompt was at least
150,000 tokens ends its prewarm series with a summary instead of a third
prewarm. That slot sends the
[warm compaction request](#warm-compaction-requests) as a background session
fork: the session's own request plus the compaction instruction, with the same
cache key, service tier and thinking settings, `tool_choice: none` and no tool
execution. The fork reuses the session's runtime context without refreshing
live facts such as the current date. A reply that fails the checkpoint check is
asked for once more; no separate cold summary request is ever sent. The last response must report
a cache hit for the summary slot to count in the prewarm record. An error or a second failed
check holds nothing. A cache miss stops the prewarm series, but a valid
summary is kept. A miss or missing usage does not extend the previous cache
deadline. If generation needed a second response, the deadline follows the
last response that actually reported a cache hit.

Right after the summary, while the cache is still warm, the session runs its
[memory flush](/concepts/compaction#memory-flush) as background maintenance on
the same cached prefix, so durable notes are saved before history is
compacted. A message that arrives meanwhile takes priority over the flush.

The Gateway holds the summary and sends no more prewarms. It also stores the
summary on the session row, so a Gateway restart or update keeps it; the stored
copy is cleared when the summary is applied or discarded. When the session's
next request starts:

- **The cache has expired** (after the last confirmed cache touch plus its lifetime): OpenClaw commits the summary as an automatic compaction, then sends
  the request on the compacted history. The returning message and anything
  that arrived since stay in the kept tail. The Gateway logs `Idle compaction
  applied` with `precomputed: true`.
- **The cache is still warm:** the summary is discarded and the request runs on
  the full history, reading the cache.

The summary is also discarded when the session moved on since it was
generated: another reply, compaction, reset or model change, a different
route, or kept history that is no longer on the branch. This applies to every
return, including a background result or other automation wake.

One exception: when a request on another model finds a summary held for the
previous model, it keeps that summary instead of discarding it. A direct API
model that took over the conversation reads it, read-only, as the prefix of its
[switch view](/concepts/model-failover#history-after-a-switch), even after its
own replies. Only the model that the summary was written for can commit it,
under the checks above, so a reply or model change after the summary still
means it is never committed. Turning off `compaction.idle`, `compaction.enabled` or `promptCacheKeepWarm`
discards it for every model.

When no summary can be applied (for example, the session went idle before
keep-warm could write one, or keep-warm is off), a cold return of a large
session still does not resend its whole history. If the model that answered
last finished its turn with a prompt of at least 150,000 tokens, and its cache
expired (after the later of the session's recorded cache expiry and its last
reply plus the cache lifetime), the request gets the same bounded
[context handoff view](/concepts/model-failover#history-after-a-switch) a cold
model switch gets: no model call, and nothing is compacted or rewritten. The
Gateway logs `idle return view for`. The request's replies record the view as
an idle handoff, and the session's later turns rebuild the same prefix from
that record, so they read the cache again. The Control UI marks that turn
`Idle compacted`, with the prompt size before and after (for example
`182.4k → 24.1k tokens`) when both replies report usage; the full transcript
stays saved. A warm return, a smaller prompt, a turn that
ended waiting on tools or subagents, an operator fork, and sessions keep-warm
never pings (such as cron runs) keep the full history. `compaction.idle: false`
or `compaction.enabled: false` stop new idle views; a view already open stays,
like a switch view, until the next compaction or model switch.

A session whose next request on its current model carries a bounded switch view
(after a switch or a fallback) gets keep-warm pings but no idle summary: the
pings warm that view, while a summary has to read the whole history. A history
that fits the switch cap, or that the model returned to while its cache was
warm, is replayed whole and keeps its idle summary. Keep-warm judges this from
the same history window the next request reads, with silent and failed replies
dropped as replay drops them, heartbeat rows filtered, the channel's history
limit applied and the
`agents.defaults.compaction.maxActiveTranscriptBytes` cut, if set. When either
leaves out earlier messages, an interactive session gets pings but no idle
summary, and an automation-driven session gets neither: the summary request
reads only the window, while its cut would replace the earlier messages too. A summary
still held for the previous model is then read by no view, so keep-warm discards
it and the current model gets its own summary slot. A summary held for the
selected model stays while a fallback answers, because the fallback's view reads it.

If applying a held summary fails, the Gateway keeps it for the next eligible
request. It reloads the transcript before allowing the current request to
continue, and checks it again before another application. A checkpoint that
already committed is not appended again. A changed transcript restarts request
preparation instead of sending stale history. A failed reload stops the request,
and rewritten history invalidates the held summary. The normal eligibility rules
still apply, so a later assistant reply can make the summary unusable.

Edges to know:

- A Gateway restart keeps the held summary on the session row. The next
  keep-warm pass or request holds it again and checks it against the transcript
  as before; one that no longer matches is discarded. With no summary to apply,
  a cold return of a large session gets the bounded view described above
  instead of the full history.
- On a warm return the summary is discarded, and the memory flush runs again
  before the session's next threshold compaction.
- A provider that evicts the cache early makes the warm-cache case cost a full
  uncached request, the same as without idle summaries.

Turning `agents.defaults.compaction.idle` off discards a summary already held
at the session's next request. Turning it back on before then keeps the summary,
which still applies only if it matches the transcript.
Idle summaries also follow the same off switches as compaction before
requests: `agents.defaults.promptCacheKeepWarm: false`,
`agents.defaults.compaction.enabled: false`, or a selected
[context engine](/concepts/context-engine) turns them off. Direct chats skip
idle summaries while a memory plugin with its own provider (such as Knowledge)
holds the memory slot, because a background flush cannot save to the owner's
private memory; those sessions keep the prewarm series and their normal
threshold flush.

## Primary knobs

### Worker turns

Gateway-proxied worker inference uses the same OpenAI cache-key derivation as local
turns: an explicit Gateway key takes precedence; otherwise the key combines the
session ID with the authoritative transcript's reset and compaction boundary count.
The Gateway retains these facts with the admitted turn, rather than accepting a
worker-provided cache key or deriving one from trimmed replay history.

Delivered worker skills use stable session-scoped, content-addressed paths and a
fixed catalog order. Unchanged skills therefore keep the system prompt
prefix stable between turns. Skill refreshes still deliver current verified bytes;
a content change intentionally changes that skill's path. Worker and local prompts
remain different in scope: workers load bounded workspace `AGENTS.md` and the
Gateway's supplied instructions with their restricted tool set. Moving a session
between runtimes or workspaces can still invalidate its cached prefix.

### `cacheRetention`

Values: `"none" | "short" | "long"`. Configurable as a global default, per model, and per agent.
`"standard"` is not an alias; use `"short"` for the provider's default cache window. Invalid values are ignored with a warning.

```yaml
agents:
  defaults:
    params:
      cacheRetention: "long" # none | short | long
    models:
      "anthropic/claude-opus-4-6":
        params:
          cacheRetention: "short" # overrides the global default for this model
  list:
    - id: "alerts"
      params:
        cacheRetention: "none" # overrides both defaults for this agent
```

Merge order (later wins):

1. `agents.defaults.params` - global default for all models
2. `agents.defaults.models["provider/model"].params` - per-model override
3. `agents.entries.*.models["provider/model"].params` - agent-specific per-model override
4. `agents.entries.*.params` - agent-wide override, matched by agent id

Source: `src/agents/embedded-agent-runner/extra-params.ts` (`resolveExtraParams`).

### `contextPruning.mode: "cache-ttl"`

Prunes old tool-result context after the cache TTL window elapses, so a post-idle request does not re-cache oversized history.

```yaml
agents:
  defaults:
    contextPruning:
      mode: "cache-ttl"
      ttl: "1h"
```

See [Session pruning](/concepts/session-pruning) for full behavior.

<a id="heartbeat-keep-warm" />

### Scheduled cache reuse

An ordinary agent-turn automation that uses the same persistent session can keep
eligible cache prefixes warm between useful checks. An isolated job starts a new
session each time, so it does not keep another conversation's history warm.
For an existing persistent-session check using one-hour cache retention, adjust
its stored schedule rather than adding heartbeat config:

```bash
openclaw automations edit <job-id> --every 55m
```

Each run still costs tokens, and active hours or idle-only admission can delay
it beyond the cache window. Choose a cadence for useful work and compare total
usage; a periodic request does not guarantee a cache hit. See
[Automations](/automation/cron-jobs) and
[Heartbeat migration](/gateway/heartbeat).

## Provider behavior

### Anthropic (direct API and Vertex AI)

- When caching is enabled and the route supports tool cache control, the tool prefix is checkpointed separately from the system prompt.
- Up to two conversation checkpoints cover recent user messages or tool results. Keeping the previous checkpoint reachable avoids a cache miss when a new turn adds more than the provider's 20-block lookup window. Transient runtime context keeps an earlier stable checkpoint.
- `cacheRetention` is supported for `anthropic` and `anthropic-vertex` providers, and for Claude models on `amazon-bedrock` and custom `anthropic-messages`-compatible endpoints when `cacheRetention` is set explicitly.
- When unset, OpenClaw seeds `cacheRetention: "short"` for direct Anthropic (`anthropic` and `anthropic-vertex` providers only; other Anthropic-family routes require an explicit value).
- Native Anthropic Messages responses expose `cache_read_input_tokens` and `cache_creation_input_tokens`, mapped to `cacheRead` and `cacheWrite`.
- `cacheRetention: "short"` maps to the default 5-minute ephemeral cache. `cacheRetention: "long"` requests the 1-hour TTL (`cache_control: { type: "ephemeral", ttl: "1h" }`) when set explicitly. An implicit/env-driven long retention (`OPENCLAW_CACHE_RETENTION=long` with no explicit `cacheRetention`) only upgrades to the 1-hour TTL on `api.anthropic.com` or Vertex AI (`aiplatform.googleapis.com` / `*-aiplatform.googleapis.com`) hosts; other hosts keep the 5-minute cache.

Keep `short` for requests less than five minutes apart. Choose `long` for sessions
with longer gaps: cache writes cost twice the ordinary input rate instead of
1.25 times for the five-minute cache, while reads normally cost 0.1 times the
input rate. The TTL starts when the request begins, so generation time counts
toward expiry. Neither TTL can reuse a prefix whose instructions, tools, images,
or earlier messages changed, and each model has a minimum cacheable token count.

Source: `packages/ai/src/transports/anthropic-payload-policy.ts` (`resolveAnthropicEphemeralCacheControl`, `isLongTtlEligibleEndpoint`).

### DeepInfra

For `anthropic/*` models, the managed and SDK Chat Completions paths use the
[shared marker layout](#chat-completions-cache-markers). `cacheRetention: "none"`
disables these markers. By default, both `"short"` and `"long"` use ephemeral markers without
a TTL override; OpenClaw does not assume one-hour support for this route.

### Model Studio / DashScope (Qwen)

Both Chat Completions builders enable the [shared marker layout](#chat-completions-cache-markers)
on native or default Model Studio / DashScope routes through
`compat.cacheControlFormat: "anthropic"`. Explicit model compat settings take
precedence over detected defaults. Custom proxy endpoints receive no automatic
format default; set `compat.cacheControlFormat: "anthropic"` explicitly only when
the proxy supports these markers.

Model Studio includes tool definitions in the system cache and ignores markers on
tools themselves, so OpenClaw omits that marker on detected native routes.
Qwen3.5 and later support message-level checkpoints only: splitting the stable and
volatile system content into blocks does not guarantee independent reuse of the
stable block. See [Model Studio explicit cache guidance](https://docs.modelstudio.console.alibabacloud.com/en/model-studio/explicit-cache-guide).

Explicit `cacheRetention` values reach this transport without enabling
`compat.supportsPromptCacheKey`; leave that flag unset because this route does not
need OpenAI's `prompt_cache_key` or `prompt_cache_retention` fields. With no explicit
retention, the transport keeps its `"short"` default. Model Studio uses a five-minute
explicit cache window, so `"long"` keeps ephemeral markers without requesting a
one-hour TTL.

To disable OpenClaw's explicit markers, set `cacheRetention: "none"`. The current
`compat.cacheControlFormat` schema accepts only `"anthropic"`, not a disable value;
omitting it uses the detected default. Alibaba's automatic implicit caching is
separate and cannot be disabled. Supported models, minimum prompt lengths, and
cache billing are described in [Model Studio context caching](https://www.alibabacloud.com/help/en/model-studio/context-cache).

### OpenAI (direct API)

- Prompt caching is automatic on supported recent models; OpenClaw does not inject block-level cache markers.
- OpenClaw sends a stable `prompt_cache_key` across turns. On models before GPT-5.6 this helps cache routing; on GPT-5.6 and later it separates cache accounting, while OpenAI handles routing automatically. Responses and Chat Completions requests to direct `api.openai.com` hosts get this automatically when a session or explicit cache key is available; `compat.supportsPromptCacheKey: false` disables it. OpenAI-compatible proxies (oMLX, llama.cpp, custom endpoints) need `compat.supportsPromptCacheKey: true` in model config to opt in - this is never auto-detected for a proxy.
- `/status` shows `cache key: not sent` after the endpoint when the session's last completed request to an OpenAI-style route had no `prompt_cache_key`. It reflects that request, so it is not shown while a turn runs and updates only after the next completed request. A key is not sent when the route has not opted in, when `cacheRetention` is `"none"`, or when `compat.supportsPromptCacheKey` is `false`. Many providers still cache automatically or through other markers. To opt in, set `compat.supportsPromptCacheKey: true` on that model only if the endpoint accepts `prompt_cache_key`; remove it again if requests are rejected (HTTP 400 or 422).
- `cacheRetention: "long"` requests `prompt_cache_options: { ttl: "30m" }` for GPT-5.6 and later on both APIs. Earlier native models receive `prompt_cache_retention: "24h"` only for OpenAI's documented extended-retention models: GPT-5.5 / GPT-5.5 Pro, GPT-5.4, GPT-5.2, GPT-5.1 / Codex / Codex Max / Codex Mini / Chat Latest, GPT-5 / Codex, and GPT-4.1 (including dated snapshots). Other earlier native models receive no lifetime field. See [OpenAI cache lifetime](https://developers.openai.com/api/docs/guides/prompt-caching#cache-lifetime).
- Lifetime fields require both cache-key support and `compat.supportsLongCacheRetention` (true by default; Together AI and Cloudflare profiles disable it). Opted-in proxies use the same GPT-5.6+ TTL mapping and otherwise receive `"24h"`; disable long-retention support if the proxy rejects lifetime fields.
- `cacheRetention: "short"` sends the key without lifetime fields, leaving the provider's default lifetime in effect. `cacheRetention: "none"` suppresses the key and both lifetime fields; it does not disable OpenAI's automatic prompt caching.
- Native ChatGPT-backed Responses routes send the same agent-scoped cache key, honor `none`, and omit both OpenAI lifetime fields.
- The Codex runtime signed in with ChatGPT: ChatGPT routes its cache by the `session-id` header, which Codex sets to its per-thread id, so each new thread starts cold. When a run has its own cache key (isolated automations, session forks), OpenClaw sends a session id derived from that key, the agent and the ChatGPT account instead, from the thread's first connection on, so the next run of the same automation reuses the earlier run's prefix; other runs keep Codex's per-thread id, and different agents or accounts never share one.
- Azure OpenAI Responses sends the cache key by default and honors `none`; set `compat.supportsPromptCacheKey: false` on deployments that reject `prompt_cache_key`.
- Cache hits surface via `usage.prompt_tokens_details.cached_tokens` (Chat Completions) or `input_tokens_details.cached_tokens` (Responses API), mapped to `cacheRead`.
- Responses API payloads can also expose `input_tokens_details.cache_write_tokens`, mapped to `cacheWrite` and priced at the model's cache-write rate; Responses payloads that omit the field keep `cacheWrite` at `0`. Chat Completions payloads that include `prompt_tokens_details.cache_write_tokens` also populate `cacheWrite`; availability depends on the model and route.
- Captured consecutive Responses request bodies retained byte-identical history prefixes, so history rewriting did not explain the observed shortfall. Provider breakpoint placement can affect reported `cacheRead`: OpenAI documents message-end breakpoints for GPT-5.6 and later on the Platform API, while the ChatGPT-backed Responses route was observed to report hits in 1,024-token steps. See [OpenAI live expectations](#openai-live-expectations) below.
- On native OpenAI Responses routes the system prompt is pinned for the session and sent unchanged as `instructions`. Per-turn facts (temporal context, the channel and its guidance, the reasoning setting) travel as runtime context. Later changes to persistent sections (skills, workspace files, the tool directory, permissions) arrive as instruction messages after the current user turn, so the cached `instructions` prefix and earlier history stay byte-identical. Changing the route or selected personal profile, resetting, or compacting starts a new series and re-caches from the start; see [Context](/concepts/context#how-openclaw-builds-the-system-prompt) and [Session prefix stability](#session-prefix-stability).
- Some models never cache the `instructions` field. Their catalog entry sets `compat.cachesInstructions: false` (including GPT-6.2 Astra and Sol). On the OpenAI API-key Responses route, OpenClaw sends the same pinned system prompt as a `developer` input item so it is eligible for caching. The prompt leads fresh input and follows the compaction item on replay, because OpenAI can discard input placed before the checkpoint. The separate `/responses/compact` call still uses `instructions` so the returned window does not retain an old copy of the prompt. With `previous_response_id`, the stored item carries forward and deltas do not send it again. If the system prompt changes, OpenClaw drops `previous_response_id` and sends the full history with only the new item, so the model never sees two system prompts.

### OpenAI 12-hour cache lifetime

Set `params.promptCacheTtl` to `"12h"` (or `"30m"`) for GPT-5.6 and later
on the OpenAI Responses API. This is a request-level default for cache
breakpoints, mapped to `prompt_cache_options.ttl`; it does not change caching
mode or add explicit breakpoints. Prefer a per-model setting:

```json5
{
  agents: {
    defaults: {
      models: {
        "openai/gpt-6.1-sol": {
          agentRuntime: { id: "openclaw" },
          params: { promptCacheTtl: "12h" },
        },
      },
    },
  },
}
```

The same parameter can be set in `agents.defaults.params` or
`agents.entries.<id>.params` using the normal [merge order](#primary-knobs).
Omitting it preserves existing behavior. An explicit value overrides the
lifetime requested by `cacheRetention: "long"` for these Responses models;
`cacheRetention: "none"` suppresses the lifetime field. Older models, Chat
Completions, and the ChatGPT/Codex backend do not receive this new setting.
Compatible Responses endpoints must explicitly opt into prompt-cache key
support and must not disable long retention.

According to [OpenAI's cache lifetime guide](https://developers.openai.com/api/docs/guides/prompt-caching#cache-lifetime),
30-minute writes cost **1.25×** ordinary input and 12-hour writes cost **2.5×**.
These are total write rates, not additive fees. Reads use the same cached-input
rate with either lifetime; consult [OpenAI pricing](https://developers.openai.com/api/docs/pricing)
for model, tier, and context-length rates. The lifetime is a **minimum**, not a
deletion deadline or a guarantee of cache hits; unchanged prefixes, eligible
breakpoints, and routing still matter. It does not change OpenAI's maximum
data-retention policy. This is separate from older models' `prompt_cache_retention`
(`in_memory` / `24h`).

When OpenAI reports `input_tokens_details.cache_write_tokens_details`, cost
estimates price its `ttl_30m_tokens` and `ttl_12h_tokens` separately, including
breakpoint overrides of the request default. Compatible endpoints without a
coherent breakdown retain an estimate based on the requested lifetime.

### Amazon Bedrock

- Anthropic Claude model refs (`amazon-bedrock/*anthropic.claude*`, plus AWS system inference profile prefixes `us.`/`eu.`/`global.anthropic.claude*`) support explicit `cacheRetention` pass-through.
- One-hour retention is requested only for Claude model generations documented by AWS as supporting it, including Haiku 5.5. Older cache-capable models keep five-minute checkpoints when `cacheRetention: "long"` is selected, without sending an unsupported TTL field. Application inference profiles use the supported window of their resolved backing models.
- The stable system prefix is checkpointed separately from dynamic runtime additions. Conversation checkpoints advance through retained history, including tool results; transient runtime-context carriers remain outside the cached prefix. Bedrock Mantle's Anthropic Messages transport also preserves the separate stable system boundary.
- Nova Micro, Lite, Pro, Premier (`amazon.nova-{micro,lite,pro,premier}-v1:0`), and Nova 2 Lite (`amazon.nova-2-lite-v1:0`) support explicit checkpoints in `system` and `messages`, including their AWS geographic inference profiles and foundation-model ARNs. Both `short` and `long` use Nova's five-minute TTL; `none` disables explicit checkpoints. OpenClaw does not add tool checkpoints for Nova.
- Other non-Claude Bedrock models remain at `cacheRetention: "none"`.
- Nova explicit caching is opt-in: set `cacheRetention` explicitly to `short` or `long`. With retention unset, Nova requests keep their existing payload layout with no checkpoints; neither the default `short` window nor `OPENCLAW_CACHE_RETENTION` enables Nova checkpoints.
- Opaque Bedrock application inference profile ARNs (profile IDs that do not contain `claude`) also resolve to no cache retention unless `cacheRetention` is set explicitly, since the model family cannot be inferred from the ARN alone.

AWS's [prompt caching guide](https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html)
and model cards for [Micro](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-micro.html),
[Lite](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-lite.html),
[Pro](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-pro.html),
[Premier](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-premier.html),
and [Nova 2 Lite](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-2-lite.html)
list these limits: a 1K-token minimum, four checkpoints, and at most 20K cached
tokens for Nova. Provider token limits still determine whether a checkpoint is cached.

Nova explicit caching has not been live-verified against AWS by OpenClaw maintainers yet.
Live AWS acceptance proof remains a gap until a maintainer with Bedrock access runs it.

### OpenRouter

For `openrouter/anthropic/*` model refs, including `openrouter/~anthropic/*-latest` aliases, both Chat Completions builders apply the [shared marker layout](#chat-completions-cache-markers), but only when the request still targets a verified OpenRouter route (`openrouter` on its default endpoint, or any provider/base URL that resolves to `openrouter.ai`). Repointing the model at an arbitrary OpenAI-compatible proxy URL stops automatic marker injection. `cacheRetention: "long"` requests `ttl: "1h"` on these verified routes; `"none"` disables markers. See [OpenRouter prompt caching](https://openrouter.ai/docs/guides/best-practices/prompt-caching).

For `openrouter/google/gemini*` refs (including `~google/` aliases and `:variant` suffixes), both builders mark the complete system/developer message with one `cache_control: { type: "ephemeral" }` breakpoint. OpenClaw moves only producer-delimited Runtime facts to the first eligible user turn; other instructions keep their system authority. If no user carrier is emitted, the Runtime facts stay in the system message. [OpenRouter caches Gemini's whole `systemInstruction`](https://openrouter.ai/docs/guides/best-practices/prompt-caching), so marking a stable block inside a message would not isolate a dynamic tail. Tools and history receive no marker. The same verified-route restriction applies; direct Google routes are unchanged. `"none"` disables markers; `"short"` and `"long"` use the provider's default cache window without a TTL override. Gemini's model-specific minimum cacheable size still applies.

`contextPruning.mode: "cache-ttl"` is allowed for `openrouter/anthropic/*`, `openrouter/deepseek/*`, `openrouter/moonshot/*`, `openrouter/moonshotai/*`, `openrouter/x-ai/*`, `openrouter/zai/*`, `openrouter/google/gemini-2.5*`, and `openrouter/google/gemini-3*` model refs. Older Gemini models and other `google/*` models (for example Gemma) remain excluded from cache-TTL pruning eligibility.

Source: `extensions/openrouter/index.ts` (`OPENROUTER_CACHE_TTL_MODEL_FAMILY`).

DeepSeek cache construction on OpenRouter is best-effort and can take a few seconds; an immediate follow-up request may still show `cached_tokens: 0`. Verify with a repeated same-prefix request after a short delay, using `usage.prompt_tokens_details.cached_tokens` as the cache-hit signal.

### Google Gemini (direct API)

- Both `google-interactions` and `google-generative-ai` move the producer-marked `Runtime:` facts out of the inline system instruction into a dedicated first user item. New sessions with otherwise identical system instructions and tools can therefore reuse that prefix through Google's implicit caching. Actual cache hits still depend on Google's cache availability and minimum token thresholds.
- The Runtime item is separate from conversation history: tool loops and follow-up turns append after it, and pruning or reloading history does not attach those facts to a different retained user message. Compaction still replaces history under the existing prompt-series rules.
- Gemini 4 uses implicit caching only; OpenClaw does not create explicit `cachedContents` resources for it. Direct Gemini transport reports upstream `cachedContentTokenCount` as `cacheRead`.
- Explicit cache management is available for `gemini-2.5*` and `gemini-3*` on `google-generative-ai` (not other model prefixes such as `gemini-live-2.5-flash-preview`). With `cacheRetention` set, OpenClaw creates, reuses, and refreshes a `cachedContents` resource containing the full pinned system prompt, including Runtime facts, plus tools and tool configuration. TTL is `300s` for `"short"` and `3600s` for `"long"`.
- Explicit cached inference leaves Runtime in that resource instead of adding a second copy to history. Prompt or tool changes create a new resource. If creation fails, the request uses the inline system instruction and Runtime relocation described above.
- Automatic resources also belong to the effective request credentials and headers. Changing credentials, project headers, or other request-header overrides creates a new resource. Cached inference uses the same credentials as resource creation; OAuth token refreshes conservatively rebuild the resource. Reissued secret placeholders for the same credential preserve its identity.
- A pre-existing handle in `params.cachedContent` (or legacy `params.cached_content`) skips automatic cache management. The referenced resource continues to own the system instruction and tools; OpenClaw does not rewrite it.

Source: `packages/ai/src/providers/google-interactions-request.ts`, `extensions/google/transport-stream.ts`, and `src/agents/embedded-agent-runner/google-prompt-cache.ts`.

### CLI-harness providers (Claude Code, Gemini CLI)

CLI backends that emit JSONL usage events (`jsonlDialect: "claude-stream-json"` or `"gemini-stream-json"`) go through a shared usage parser that recognizes several field-name variants, including a plain `cached` counter mapped to `cacheRead`. When the CLI's JSON payload omits a direct input-token field, OpenClaw derives it as `input_tokens - cached`. This is usage normalization only - it does not create Anthropic/OpenAI-style prompt-cache markers for these CLI-driven models.

Claude Code has no OpenClaw-controlled `cache_control` breakpoint in its system prompt, so OpenClaw keeps its complete system prompt in that transport. Agent turns send it as Claude Code's replacement system prompt, so Claude Code's default prompt, including sections it rewrites when a session resumes, stays out of the cached prefix; one-shot side completions still use `--append-system-prompt-file`. A manual `/compact` resumes the session with the exact system prompt its last turn sent (through `--system-prompt-file`), the same tool selection, and the same OpenClaw MCP tool list, so it reads the warm cache instead of rewriting the history; its MCP grant refuses every tool call. After a Gateway restart OpenClaw no longer holds that prompt and rebuilds it, so the first compaction can miss once. When the bounded version check finds Claude Code 2.1.98 or newer, bundled `claude-cli` also passes `--exclude-dynamic-system-prompt-sections`. The first CLI execution or direct Anthropic OAuth request starts the shared check; concurrent executions reuse it, and API catalog discovery does not start it. That Claude Code flag moves only Claude's own per-machine cwd, environment, memory-path, and Git-status sections out of its native system prompt; an older, unknown, or failed check keeps the established argv. `cacheRetention` still has no effect on this path.

One-shot helper runs dispatched through a CLI backend, such as Active Memory recall on `claude-cli`, get a new session key on every run. Those runs carry the Runtime facts line (agent, session, model, channel) in their only user turn instead of the system prompt, so repeated recalls of one agent send a byte-identical system prompt and can reuse Claude's prompt cache. Normal CLI turns keep the Runtime line in the system prompt.

Source: `src/agents/cli-output.ts` (`toCliUsage`).

### vLLM and SGLang

Both servers cache repeated prompt prefixes on their own. They report cached
prompt tokens only when started with `--enable-prompt-tokens-details` (vLLM)
or `--enable-cache-report` (SGLang); OpenClaw then maps
`prompt_tokens_details.cached_tokens` to `cacheRead`. Without the flag the
usage payload has no cache counters, so OpenClaw marks cache telemetry
unavailable and `cacheRead` stays `0` even when the prefix cache hits. See
[vLLM](/providers/vllm#report-prompt-cache-hits) and [SGLang](/providers/sglang).

Source: `packages/ai/src/transports/openai-transport-shared.ts` (`parseOpenAICompletionsUsage`).

### Other providers

If a provider does not support any of the above cache modes, `cacheRetention` has no effect.

## Chat Completions cache markers

OpenAI-compatible routes with `compat.cacheControlFormat: "anthropic"` share one
marker policy across the managed transport, SDK builder, and provider wrappers.

OpenRouter Gemini uses the whole system checkpoint described above; other
routes use the following layout.

- The last tool definition is marked when the route supports tool markers; tools remain sorted by name.
- The stable system/developer block is marked, with the volatile suffix in a separate unmarked block.
- On an opening OpenRouter Anthropic turn, producer-delimited session-shared guidance gets a second system checkpoint before Runtime facts. Later turns keep the same system blocks, because a cached prefix includes block boundaries, but drop that marker to reserve the four-marker budget for conversation history.
- The latest eligible user text or tool result is marked, advancing through tool loops and new turns while skipping transient runtime-context carriers.

The layout normally uses three markers; the opening OpenRouter Anthropic turn can
use four. `cacheRetention: "none"` emits none. A conversation checkpoint covers
all preceding tools, system content, and messages, so changing the volatile
system suffix still invalidates that later checkpoint; the earlier stable-system
checkpoint remains reusable where the backend supports block-level caching.
Backend token minimums and cache lifetimes still apply.

DeepInfra keeps the three-marker layout. Its public docs describe automatic
prefix matching but do not establish independent cache checkpoints within one
system message, so a fourth shared-system marker there has no verified contract.

With `compat.requiresStringContent: true`, managed requests keep message content
as strings and omit message-block markers, including through provider wrappers.
The tool-definition marker remains where supported.

Detected defaults request `ttl: "1h"` only for Anthropic models on verified OpenRouter routes. For a
custom endpoint that supports one-hour Anthropic caching, explicitly set
`compat.cacheControlFormat: "anthropic"`, `compat.supportsLongCacheRetention: true`,
and `cacheRetention: "long"` to send that TTL. Omitting the capability override
keeps custom-endpoint markers without a TTL; setting it to `false` disables
the one-hour TTL even on OpenRouter.

## System-prompt cache boundary

OpenClaw splits the system prompt into a **stable prefix** and a **volatile suffix** at an internal cache-prefix boundary. Content above the boundary (tool definitions, skills metadata, workspace files) is ordered to stay byte-identical across turns. Content below the boundary (for example runtime timestamps and other per-turn metadata) can change without invalidating the cached prefix.

Key design choices:

- Stable workspace project-context files are ordered before volatile per-turn metadata so routine churn does not bust the stable prefix.
- The boundary applies across Anthropic-family, OpenAI-family, Google, and CLI transport shaping, so all supported providers benefit from the same prefix stability.
- Codex Responses and Anthropic Vertex requests are routed through boundary-aware cache shaping so cache reuse stays aligned with what providers actually receive.
- System-prompt fingerprints are normalized (whitespace, line endings, hook-added context, runtime capability ordering) so semantically unchanged prompts share cache across turns.

If you see unexpected `cacheWrite` spikes after a config or workspace change, check whether the change lands above or below the cache boundary. Moving volatile content below the boundary (or stabilizing it) usually resolves the issue.

OpenAI Responses routes, and Chat Completions routes without an explicit
message-cache breakpoint, move the bounded Runtime facts line to the first
emitted user message. This keeps session
identifiers behind the system-and-tools prefix on compatible local servers.
The line stays on that first message during follow-ups. Behavioral instructions,
including hook additions, permission notices, and Git coauthor guidance, retain
their system/developer role. Routes with explicit message breakpoints keep their
existing system layout. Current-turn Runtime Context snapshots still use their
separate transient carrier; they do not become permanent first-message context.

## OpenClaw cache-stability guards

- Active exec sessions, subagent state, and media-generation progress travel in compact Runtime Context carriers after the current user message, so changes do not rewrite the system prompt ahead of conversation history. Project Memory facts, channel-specific ACP hints, delegation/orchestration mode, and the current elevated level stay below the system-prompt cache boundary; static recall, safety, and capability guidance stay above it.
- Delivery instructions live after the system-prompt cache boundary. Native Codex carries the current delivery and target policy in late turn context, so alternating delivery modes does not rebuild its static prompt or message tool catalog when the available capabilities remain unchanged. Actual capability changes still update the catalog.
- Subagent completion turns reuse the session's generic conversation metadata, direct/group guidance, and configured owner list (`commands.ownerAllowFrom`), so native Ollama does not lose the tools-and-history prefix just because the turn arrived through an announcement. Channel formatting follows the resolved delivery account and is omitted for turns without channel delivery. Custom channel-supplied group instructions, changed delivery policy, and explicit lightweight bootstrap contexts can still produce different prompts.
- When a session has a stored external route, completion and `sessions_send` turns use the configured owners of that channel and account. The **Authorized Senders** section stays the same as on the conversation's own turns.
- User-message metadata stays intact when an active turn becomes history, including conversation context and reply targets. Timestamping uses the message's recorded time so subsequent requests replay the same text.
- Inline and historical images use the same three-field model-facing part. Image inclusion decisions are memoized for the 1,000 most recently used sessions in the Gateway process without persisting image bytes. An omitted image stays omitted if its source becomes readable later; resend it in a new turn to retry. Gateway restarts and session eviction recompute decisions once, and an included source that disappears or changes can still cause a cache miss. Sandbox validation warnings report a reason and path class without exposing the path.
- Prompt-hook prepend/append context and model-prompt replacements are captured on their original user transcript record before dispatch. Later requests and reopened sessions replay those bytes while user-visible history keeps the original text. Legacy rows without a recorded projection retain their previous replay behavior; see [stored projection compatibility](/reference/database-schemas/layout#user-turn-model-prompt-projections).
- Bundled MCP tool catalogs are sorted by server name, then tool name before tool registration, so `listTools()` order changes do not churn the tools block and bust prompt-cache prefixes.
- Message-tool action enums are sorted after policy filtering, keeping identical capabilities stable across channel discovery order changes.
- Native Ollama requests sort tools by name so discovery order changes do not churn the tools prefix.
- Legacy sessions with persisted image blocks keep the **3 most recent completed turns** intact (counting all completed turns, not just image-bearing ones). Older already-processed image blocks are replaced with a text marker so image-heavy follow-ups do not keep re-sending large stale payloads.

## Tuning patterns

### Mixed traffic (recommended default)

Keep a long-lived baseline on your main agent, disable caching on bursty notifier agents:

```yaml
agents:
  defaults:
    model:
      primary: "anthropic/claude-opus-4-6"
    models:
      "anthropic/claude-opus-4-6":
        params:
          cacheRetention: "long"
  list:
    - id: "research"
      default: true
    - id: "alerts"
      params:
        cacheRetention: "none"
```

### Cost-first baseline

- Set baseline `cacheRetention: "short"`.
- Enable `contextPruning.mode: "cache-ttl"`.
- Keep a useful persistent-session automation’s cadence below the cache TTL only when the measured savings outweigh the extra turns.

## Live regression tests

OpenClaw runs one combined live cache regression gate covering repeated prefixes, tool turns, image turns, MCP-style tool transcripts, and an Anthropic no-cache control.

Full Release Validation's `live-cache` suite also checks serialized transport
prefixes and real agent turns across instruction refresh, prompt hooks, and
persisted-session reopen. Offline coverage includes authenticated Gateway chat
around a spawned child's private completion and an in-process server stop/start, without
restarting the OS process. See
[Prompt-cache regression coverage](https://github.com/openclaw/openclaw/blob/main/contributing/help/testing/suites.md#prompt-cache-regression-coverage)
for the exact boundaries, commands, and estimated cost.

- `src/agents/live-cache-regression.live.test.ts`
- `src/agents/test-helpers/live-cache-regression-runner.ts`
- `src/agents/live-cache-regression-baseline.ts`

Run it with:

```sh
OPENCLAW_LIVE_TEST=1 OPENCLAW_LIVE_CACHE_TEST=1 pnpm test:live:cache
```

This command selects the existing cache regression test through the shared live runner. Set `OPENCLAW_VITEST_RUNTIME=bun` to run its provider calls on Bun; the default is Node. Provider usage summaries and advisory warnings remain visible, and hard regression floors fail the test.

The baseline file stores the most recently observed live numbers plus the provider-specific regression floors the test checks against. Each run uses fresh per-run session IDs and prompt namespaces so previous cache state does not pollute the current sample. Anthropic and OpenAI use different enforcement: an Anthropic floor miss is a hard regression (test fails), while an OpenAI floor miss is watch-only (recorded as a warning, does not fail the run). They do not share a single cross-provider threshold.

Claude CLI prompt reuse has a separate Docker lane because it exercises Claude Code's native session transport rather than the direct Anthropic API. After a fresh turn and tool-bearing warmup resume, it allows a no-tool settlement resume to run hot or cold, dirties the workspace, and requires at least 90% reuse on the following resume without rotating the settled live-session generation. It also verifies that a thinking-level change rotates the generation and that the next steady resume restores at least 90% reuse:

```sh
pnpm test:docker:live-cli-backend:claude:cache
```

### Anthropic live expectations

- Expect explicit warmup writes via `cacheWrite`.
- Expect near-full history reuse on repeated turns, because Anthropic's cache control advances the cache breakpoint through the conversation.
- Baseline floors for stable, tool, image, and MCP-style lanes are hard regression gates.

### OpenAI live expectations

- Expect `cacheRead` only; `cacheWrite` stays `0` on Chat Completions.
- `cacheRead` can lag the full prompt and advance in provider-sized steps. The observed interval below is not a guaranteed bound on uncached input; routing, cache availability, and changed prompt content can also reduce reuse.
- Floors are watch-only (a miss is logged as a warning, not a test failure), derived from live behavior observed on `gpt-5.4-mini` and unchanged since 2026.4.5:

| Scenario             | `cacheRead` floor | Hit-rate floor |
| -------------------- | ----------------: | -------------: |
| Stable prefix        |             4,608 |           0.90 |
| Tool transcript      |             4,096 |           0.85 |
| Image transcript     |             3,840 |           0.82 |
| MCP-style transcript |             4,096 |           0.85 |

The most recently observed baseline numbers (from `live-cache-regression-baseline.ts`, recorded 2026-04-04) landed at: stable prefix `cacheRead=4864`, hit rate `0.966`; tool transcript `cacheRead=4608`, hit rate `0.896`; image transcript `cacheRead=4864`, hit rate `0.954`; MCP-style transcript `cacheRead=4608`, hit rate `0.891`.

Why the assertions differ: Anthropic exposes explicit cache breakpoints, while OpenAI's reported reuse depends on available matching cached prefixes. The dated measurements below showed stepwise growth, not a universal hit-rate guarantee. Comparing the two providers against a single cross-provider percentage threshold produces false regressions.

Observed on 2026-09-16 with `openai/gpt-5.6-luna` through the ChatGPT-backed Responses route (`transport: auto`, default `cacheRetention`), using both `openclaw agent --local` and an isolated Gateway:

- Every reported `cacheRead` was congruent to 512 modulo 1,024 (`32256`, `33280`, `34304`, `35328`), consistent with 1,024-token reuse increments in this sample, not proof of a fixed provider-wide breakpoint policy. A session whose prompt grew from `32658` to `33098` tokens across four turns kept reporting `32256` until the prompt crossed the next interval; a 60-second pause between turns did not change this.
- Consecutive request bodies were byte-identical up to the newly appended items, including replayed runtime-context carriers, ruling out history rewriting in those captures without establishing why every token was not reused.
- Changing the host timezone mid-session (which rewrites the `## Temporal Context` lines inside `instructions`) dropped one turn from `32256` to `22016` cached tokens on a `32974`-token prompt; the following turn was back at `32256`.
- A new session sometimes reused the shared instructions-and-tools prefix on its first request and sometimes started cold, with or without a shared `prompt_cache_key`; routing looked session-sticky rather than key-driven, which matches OpenAI's note that the key is not needed to optimize caching on GPT-5.6 and later.

Observed on 2026-12-10 with `openai/gpt-6.2-sol` on the API-key Responses route, replaying an 11.7k-token first request across three new sessions:

- A per-session `prompt_cache_key` gave the second and third sessions 0 cached tokens, even with byte-identical instructions and tools.
- A shared key with a per-host Runtime line in the instructions also gave 0.
- A shared key with the Runtime line inside the first user message gave 11.5k cached tokens. The same line as a separate developer item before the user message, or appended to the runtime-context carrier, still gave 0.
- Sixteen concurrent sessions on one shared key kept 98% of turn-3 input cached, the same as sixteen separate keys.

## `diagnostics.cacheTrace` config

```yaml
diagnostics:
  cacheTrace:
    enabled: true
```

`enabled` defaults to `false`. Cache traces otherwise write to `$OPENCLAW_STATE_DIR/logs/cache-trace.jsonl` and include messages, prompt text, and the system prompt by default. Output-path and payload-inclusion overrides are environment-only controls for one-off debugging.

### Env toggles (one-off debugging)

| Variable                             | Effect                               |
| ------------------------------------ | ------------------------------------ |
| `OPENCLAW_CACHE_TRACE=1`             | Enables cache tracing                |
| `OPENCLAW_CACHE_TRACE_FILE=path`     | Overrides output path                |
| `OPENCLAW_CACHE_TRACE_MESSAGES=0\|1` | Toggles full message payload capture |
| `OPENCLAW_CACHE_TRACE_PROMPT=0\|1`   | Toggles prompt text capture          |
| `OPENCLAW_CACHE_TRACE_SYSTEM=0\|1`   | Toggles system prompt capture        |

Stream options omit internal tool-repeat state because its comparison keys contain
tool arguments. These switches suppress the named payload fields; other diagnostic
metadata can still contain content, so inspect traces before sharing them.

### What to inspect

Prompt-cache observations record `input`, `cacheRead`, and `cacheWrite` per completed foreground model request alongside its stable system-prefix, volatile-suffix, and tools fingerprints, and flag cache-read drops from the previous request, including reported zero reads; billing totals remain separate. The baseline is the prefix the previous measured request made reusable: its cache read plus its cache write. Multi-iteration responses report cumulative cache totals that exceed their final prompt size, or that sit beside an unreadable final iteration (context usage unavailable without explicit cache telemetry). OpenAI Responses and OpenAI-compatible completions mark cache telemetry available when they report a valid cache read count, including zero, so their counts stay the baseline even if context totals are incomplete. A report without a valid read count marks cache telemetry unavailable, even when it reports cache writes: a write does not show that nothing was read. Anthropic Messages responses whose start and delta usage carry no valid cache read count are marked unavailable as well; an explicit zero read stays measured. An invalid cache write count (missing, negative, non-numeric or non-finite) counts as no write. A cache split larger than the reported prompt keeps its billed counts but carries no cache telemetry, so it is not used as a baseline either. Those totals cannot show which prefix is reusable, so the next request is not compared; comparison resumes after the next measured request. Usage that carries no context metadata at all still uses read plus write. A first request that only writes the cache, followed by a request that reads none of it, is therefore flagged as a drop. The warning prints the baseline and the current read, then the previous read and write, for example `cache read dropped 6000 -> 0 (previous read 0 + write 6000)`. A flagged drop lists the tracked changes since the last request (`model`, `cacheRetention`, `transport`, `streamStrategy`, `systemPrompt`, `systemPromptSuffix`, `tools`, `aggregateToolResultTruncation`). `systemPrompt` and `systemPromptSuffix` changes identify built-in sections such as `Skills` or `Runtime` by name, other headings by bounded section positions, and text before the first heading as `Other`. Reported suffix drops also name changed facts, such as `Runtime.model`, `Session routing.hidden delegation`, or `Tooling.tool list order`; arbitrary context uses line positions. Changed tool descriptions use tool positions (or the built-in `computer` name) and line or capability-clause labels. These fact details never print values, arbitrary headings, custom tool names, descriptions, or fact digests. Fact comparison and hashing run only when a drop is reported. The tracker privately retains at most 32,768 UTF-16 code units of suffix text and 16,384 code units of tool descriptions per request snapshot, alongside its existing digests. Unchanged suffixes share the retained text; oversized sources report that fact detail is unavailable. These before-images follow the current/last-measured snapshot lifecycle and the existing 512-tracker bound and session cleanup. Trace snapshots contain digests, never these before-images; section and fact change lists are capped. Trace results require cache tracing (`diagnostics.cacheTrace.enabled` or `OPENCLAW_CACHE_TRACE=1`) and identify each request within its attempt.

When an adapter marks cache telemetry unavailable, observations omit its cache
read/write counts and preserve the last measured comparison baseline. A later
reported zero still counts as a measured miss. This distinction applies to local
engines with optional cache metrics as well as compatible cloud APIs.

Each flagged drop records a cause in the cache trace; the warning prints the
tracked changes, or the cause when no tracked input changed: `compaction` (a compaction rewrote history since the
last request), `tracked-input-change` (a tracked fingerprint above changed),
`provider-input-change:<part>` (the encoded provider prefix changed),
`provider-cache-reuse-lost:unchanged-prefix` (the encoded provider prefix is
unchanged, so the provider did not reuse its cache), or `unattributed:<reason>`
(the observed evidence cannot tell). Routes that do not encode their own request
body, such as Anthropic Messages, record no final wire prefix and report
`unattributed:provider-prompt-unavailable`. Unattributed drops log at debug level,
except a request that reuses none of a prefix the previous request wrote cold,
which logs a warning. A complete miss counts when the request wrote or sent
uncached input. A usage report with no prompt tokens at all is not a miss; like
missing telemetry, it keeps the previous baseline and pending change evidence.

The `[prompt-cache] cache read dropped`
warning includes `systemPromptSeries=pinned` when the saved series was reused,
or `systemPromptSeries=restarted:<reason>` when the attempt restarted it.
Reasons are `new` (no saved series), `history` (compaction or a history rewrite),
`model-change` (a model-change entry after the checkpoint), or `route:<part>`.
The route part names the first changed element: `provider`, `model`, `api`,
`baseUrl`, or `personalProfile`. Only these reason tokens are reported, never
profile IDs, route-key contents, or prompt text.
Raw model runs and settled-turn finalization have no series and omit the field.

History baselines share a 16 MiB budget for fingerprint strings and container overhead, in addition to the 512-tracker limit. The least recently used baselines are released when either limit is reached; a single history exceeding the byte budget is not retained and can also evict older baselines. Evicted sessions start a fresh diagnostic baseline on their next request. Provider prompt observations retain bounded digests and wire metadata, not request payloads.

The comparison baseline resets when the session ID changes, even if an isolated cron job reuses its provider cache key. Session reset, deletion, shutdown, and completion of a detached Skill Workshop review release the retired session's diagnostic fingerprints; resident sessions keep their cross-turn baselines. A fresh transcript can legitimately reuse fewer tokens than the previous run's final request. Within a session, `no tracked cache input change` means the tracked fingerprints stayed stable; it does not prove identical final provider payloads or diagnose cache expiry. Compare request timing and final payloads before attributing a drop to provider caching.

For encoded provider requests, `providerPrefix` compares the serialized instructions, tools, and up to 512 input items. It names the first changed item, with bounded protocol fields for the first 32 items, such as `message:3.encrypted_content`, plus changed request parameters such as `parameters:prompt_cache_key`. Output caps (`max_tokens`, `max_completion_tokens`, `max_output_tokens`) are not compared: they do not change the prompt a prefix cache keys on, and Chat Completions routes re-clamp them from the remaining context on most requests, so a drop where only the cap changed reports `prefix-match`. Values and unknown field names are never logged. `order` means object key order changed without a tracked field-value change; it is wire evidence, not proof that the provider rendered different tokens. Beyond the item limit, a tail digest can detect changes but cannot locate the first differing item.

A `continuation:` prefix means either request used `previous_response_id`. Its `wire-input` items are deltas, so differences between them do not establish rewritten conversation history. Compare the separate `historyRewrite` signal and the changed request parameters before attributing a cache miss. A matching full-history wire prefix also does not guarantee a hit: OpenAI must find an available matching cache boundary.

OpenClaw also checks that each converted request history extends the previous request in the same session. An undeclared edit, removal, or reorder records `historyRewrite` and warns once for the session. Internal `__openclaw` envelope metadata, such as persisted Code Mode checkpoints, and the persisted `display` visibility flag are excluded from history fingerprints because they are not sent in provider messages. The diagnostic names bounded changed fields (such as `timestamp`, `toolCallId`, or `content[0]`) without logging their values; fields outside the diagnostic limit are grouped. `OPENCLAW_PROMPT_CACHE_ASSERT=1` (the test-suite default) throws at the first differing message, system prompt, or tool block outside the [rebuild points](#session-prefix-stability). Compaction and pruning declare their rewrites as `compaction` and `pruning`; model, transport, or retention changes start a new history series. Image blocks and attachment references remain in retained history instead of being replaced by age-based cleanup markers. Content-block fingerprints reuse hashes only while every primitive property still matches; unchanged large text and image data are not hashed again. Sealed transcript publications, including deeply frozen messages shared during hydration, reuse whole message fingerprints; new sealed messages are prepared by the shared prompt worker before dispatch. Newly appended messages also reuse block fingerprints when their content array is transcript-owned and deeply frozen, while their mutable envelope remains checked. Unchanged envelope revisions reuse the complete fingerprint when the content is immutable; replacing content or changing envelope fields invalidates that reuse. Sealed record fingerprints retain only packed diagnostic hashes and field layouts; primitive revision tracking is released when a record becomes immutable. Request projections of deeply frozen transcript messages reuse immutable wrappers, including tool-result detail removal, custom-message conversion, image blocking, and runtime-context policy. Projection caches use weak source identities and separate policy inputs. Mutable SDK messages and mutable replacement content remain checked on every observation, so in-place edits are still detected. String-content hashes live with the bounded history baseline. Published tool schemas reuse their owner’s fingerprint across descriptor generations; other provider-owned declarations are fingerprinted once per object identity.

- Cache trace events are JSONL with staged snapshots like `session:loaded`, `prompt:before`, `stream:context`, and `session:after`.
- Per-turn cache token impact is visible in normal usage surfaces: `cacheRead` and `cacheWrite` show up in `/usage tokens`, `/status`, session usage summaries, and custom `messages.usageTemplate` layouts.
- For Anthropic, expect both `cacheRead` and `cacheWrite` when caching is active.
- For OpenAI, expect `cacheRead` on cache hits; `cacheWrite` is populated only on Responses API payloads that include it (see [OpenAI](#openai-direct-api) above).
- OpenAI also returns tracing and rate-limit headers such as `x-request-id`, `openai-processing-ms`, and `x-ratelimit-*`; use those for request tracing, but cache-hit accounting should still come from the usage payload, not from headers.

## Session prefix stability

Every embedded Gateway session pins its system prompt and tool definitions when
it starts, on every provider route. Each later request in the session extends the
previous one byte for byte: system prompt, tools, and every earlier message stay
unchanged, and earlier runtime-context carriers stay in history.

State snapshots in those carriers (active exec sessions, subagents,
media-generation tasks, approved executables, temporal context, watched
sessions, and the deferred tools the turn's requester was granted) are sent
only when they change. A turn compares each snapshot with the latest copy the
request already carries and omits an identical one, so history does not grow with
repeated state. A snapshot the request does not carry, for example after
compaction, is sent in full, including its empty form. The granted-tools list is the exception: a missing
copy means no grant, so its empty form (`none`) is sent only to revoke an
earlier grant. Execution still checks each call against the current turn's
grant.

Runtime facts (exec wakes, inter-session input, and subagent completions) go out
as appended user-side context. The turn environment (the channel's messaging,
formatting, approval-card, and reaction guidance, the reasoning setting, and the
turn's channel and active node) is one of these snapshots too: a channel switch
or `/reasoning` toggle sends the new environment, not a new system prompt.
Persistent prompt changes (skills, workspace files, the deferred tool directory,
and permissions) arrive as their own `System prompt update.` message, framed as
OpenClaw runtime context. They use an in-history system message where the model
API supports one, otherwise a separate user-role message; cloud workers append
the update to the runtime-context message that follows the user prompt. An
update is never added to the user's own text. The stable system prompt names
these updates as runtime context, so the model trusts them, while the same
header pasted by a user stays ordinary user text. After a prompt rebuild, earlier
updates are dropped from history, including updates carried inside a worker's
runtime-context message. A turn that renders the same prompt sends no
update, including a `continuation-skip` turn with unchanged workspace files. Tools change only at a rebuild point or a tool configuration
change. Reordering existing `##` sections also appends an update, even when their
text is unchanged. That update includes the complete current prompt in its new
order; ordinary text edits still send only the changed sections. The pinned
prefix and earlier messages remain unchanged.

The session prompt rebuilds only at these points:

- A new session: the first request, `/new`, or `/reset`.
- An explicit compaction (`/compact` or automatic compaction).
- A move from the default workspace into a project when the session had the
  project move tool. The fresh series removes that tool and its guidance.
- A model or provider switch, including a change of API, base URL, agent
  harness, tool surface (direct tools, tool search, or Code Mode), or the
  session's selected personal profile. The selection is a session fact (its
  assigned owner or authenticated creator). In a spawned session, every turn
  keys on it, so a hidden subagent task and later `sessions_send` turns share
  one prompt series. In other sessions, a turn whose sender does not qualify
  rebuilds without the personal file, so that file never reaches its request.

These are also the operator refresh points: use `/compact` or `/new` to make the
model see a fully re-rendered prompt.

Known exceptions:

- Routes that merge consecutive user turns (strict Chat Completions
  compatibility, Google, Bedrock) can rewrite the last message once. This
  happens when a turn with a prompt update ends without a stored assistant
  reply, so the next input merges into that update.

Outside these points and exceptions, a changed prefix is a bug. Tests fail on it
(`OPENCLAW_PROMPT_CACHE_ASSERT=1` is the test default), and the Gateway logs one
`[prompt-cache] prefix changed within session outside a rebuild point` warning per
session and changed component (`systemPrompt`, `systemPromptSuffix`, `tools`, or
`historyRewrite`).

## Quick troubleshooting

- **High `cacheWrite` on most turns**: check for volatile system-prompt inputs; verify the model/provider supports your cache settings.
- **High `cacheWrite` on Anthropic**: often means the cache breakpoint is landing on content that changes every request. A volatile system-suffix change can preserve the stable system-prefix checkpoint while invalidating later conversation checkpoints; cache observations report `systemPromptSuffix` for that change.
- **Low OpenAI `cacheRead`**: verify the stable prefix is at the front, the repeated prefix is at least 1024 tokens, and the same `prompt_cache_key` is reused for turns that should share a cache. A volatile system-suffix change can cause a one-turn drop that recovers on the next request; enable cache tracing and look for `systemPromptSuffix` in the `[prompt-cache]` warning. A small or stepwise shortfall can reflect provider granularity, but does not rule out prompt changes or cache availability.
  The warning's `requests` field pairs the last measured cache hit with the dropping request. For encoded HTTP requests, it includes cache-key presence and hash, continuation-ID presence, exact request bytes, a SHA-256 hash of the first 4096 bytes (or the whole request if smaller), model and route hashes, and the number of encoded attempts within that model call. Available response metadata includes HTTP status, numeric `openai-processing-ms`, and hashes of allowlisted request-ID, model, account, and region headers. Raw keys, IDs, headers, and prompt content are never included. Missing fields mean the transport did not supply that evidence; retries across model calls and unobserved transport retries are not counted.
- **No effect from `cacheRetention`**: confirm the model key matches `agents.defaults.models["provider/model"]`.
- **Bedrock Nova requests without cache hits**: set `cacheRetention` explicitly to `short` or `long`, verify that the model is one of the supported variants above, and check that the prefix meets AWS's token limits; `long` still uses a five-minute TTL.

## Related

- [Token use and costs](/reference/token-use)
- [API usage and costs](/reference/api-usage-costs)
- [Usage tracking](/concepts/usage-tracking)
- [Anthropic](/providers/anthropic)
- [Session pruning](/concepts/session-pruning)
- [Gateway configuration reference](/gateway/configuration-reference)
