---
summary: "Dynamic tools, web search, image loading, turn liveness, and runtime boundaries"
read_when:
  - You want to know which OpenClaw tools reach a Codex turn
  - You are debugging turn liveness or parallel chats
  - You need the ownership split between OpenClaw and Codex
title: "Codex runtime behavior"
sidebarTitle: "Runtime behavior"
---

What the Codex harness owns during a turn, and what stays with OpenClaw. Part of the [Codex harness](/plugins/codex-harness) guide.

## Dynamic tools and web search

OpenClaw exposes `skills_search` and `skills_read` as host-owned dynamic tools
when eligible installed skills and tool policy permit them. Search includes
skills omitted from the bounded prompt directory. Reads take an exact installed
name and return complete instructions, or an explicit refusal if the turn's
dynamic-tool output budget cannot hold them. They do not change Codex's native
`skills` namespace or install marketplace skills. See
[installed skill search](/tools/skills#search-installed-skills).

Codex dynamic tools default to `searchable` loading when the native surface is
enabled. When it is disabled, OpenClaw publishes allowed dynamic tools directly,
including session UI tools and managed shell paths; tool policy, argument
validation, session authority, and effect ownership still apply. Dashboard and
widget actions use these session-bound tools; a shell CLI connection or device
pairing does not replace them.

OpenClaw does not expose dynamic tools that duplicate Codex-native workspace
operations: `read`, `write`, `edit`, `apply_patch`, `exec`, `process`,
`get_goal`, `create_goal`, `update_goal`, `dispatch_action`, `tool_describe`,
and `tool_search`. Goals stay native to Codex. Most other OpenClaw tools, such
as messaging, media, cron, browser, nodes, gateway, and `progress_card`, are
found through Codex tool search under the `openclaw` namespace. Exceptions:

- The restricted-turn shell fallback exposes `exec` and `process` when a finite
  allowlist disables native Code Mode; runtime allowlists and
  `codexDynamicToolsExclude` still apply.
- Strict [`agent exec`](/cli/agent#agent-exec) runs use OpenClaw's tools so
  process cleanup stays with the one-shot run owner.
- When native shell stays active and Gateway access is policy-eligible,
  OpenClaw publishes `gateway_exec` and `gateway_process` so the two shell
  paths cannot be confused.
- Tools marked `catalogMode: "direct-only"`, including `computer`, use the
  `openclaw_direct` namespace. Codex treats it as `DirectModelOnly`, so those
  tools stay model-visible rather than crossing nested Code Mode `tools.*` calls.

Web search uses Codex's hosted `web_search` tool by default when search is
enabled and no managed provider is selected. Hosted search and OpenClaw's
managed `web_search` tool are mutually exclusive, so managed search cannot
bypass native domain restrictions. OpenClaw uses the managed tool when hosted
search is unavailable, disabled, or replaced by a selected managed provider;
automatic managed fallback is blocked when native `allowedDomains` are set. A
custom provider can use Codex's standalone `web.run` extension when it is the
app-server's configured provider, its
`model_providers.<id>.supports_standalone_web_search` setting is `true`, and
the capability RPC permits search. The provider must implement the standalone
search endpoint; Responses compatibility alone is not enough. Ordinary OpenAI
traffic keeps hosted search.

`tools.web.search.enabled: false` and tool-disabled LLM-only runs disable both
paths. Codex resolves `"cached"` to live access on unrestricted turns.
Persistent search-policy changes rotate the bound thread before the next turn;
transient per-turn restrictions use a temporary restricted thread and keep the
binding. Revoking or reassigning the requester before native dispatch rejects
the operation, including `/btw`. OpenClaw admits the search-enabled turn; it
gets no callback per hosted search. Pending native supervision without a
selected model, or a missing prepared policy, has no hosted search; retry after
the session selects a model.

When a binding preserves its native model, `/btw` prepares model, credentials,
and search policy for that bound model even if the chat's outer model differs.
A native model change after preparation rejects the side question; retry.
Supervised native models use Codex's model and authentication ownership and need
no host catalog entry or credentials. Side questions use their selected model's
reasoning capabilities.

`sessions_yield`, `sessions_spawn`, and message-tool-only source replies stay
direct because they are turn-control or delegation contracts. Native
multi-agent stays at Codex's default on unrestricted threads; native children
cannot run OpenClaw tools, so use `sessions_spawn` for that work. See
[dynamic tools](/plugins/codex-harness/dynamic-tools). In Code Mode, OpenClaw
dynamic-tool results are JSON text, so parse them before reading fields. Codex
serializes nested dynamic calls: submit several `sessions_spawn` calls in a
bounded loop rather than `Promise.all`; accepted children can still overlap.
See [Swarm](/tools/swarm#use-swarm-from-other-harnesses). Migrated heartbeat
monitors use scheduled automation turns; `heartbeat_respond` is retired.

Set `codexDynamicToolsLoading: "direct"` only for a custom app-server that
cannot search deferred dynamic tools, or to debug the full tool payload.

## Inspecting tool output

Long tool results show a collapsed preview in the Control UI. **Show full
output**, copy, and download use the saved plain-text result, and reloading
reads the same result, within the Gateway's message-size limits. Tool-result
text is not secret-masked. Inspection requests up to 2,000,000 characters per
text field; a result still capped is marked unavailable. A preview limit does
not mean Codex truncated the model's input.

OpenClaw keeps the complete tool-response text from Codex's
`rawResponseItem/completed` notification, including whitespace and Codex's own
truncation notices. Structured responses keep text blocks as JSON; non-text
payloads are marked omitted. The response is tied to its tool-call ID before
checkpointing; with only an execution event, the result is labeled execution
output. Code-mode response IDs are distinct from nested command IDs.

If a native patch or command fails before Codex emits its item, the mirror can
recover a failed `apply_patch` or `bash` receipt from a single-call Code Mode
wrapper with literal input and unmodified `text` output. A completed script's
structured nonzero exit code owns a failed command's outcome. Unsupported
wrappers and unknown responses remain outer `exec` evidence.

Neither event proves the final model input: Codex can truncate and normalize
history afterward, and the app-server does not expose that request. Older
records with the `OpenClaw truncated Codex native tool output` notice, or with
only a bounded execution stream, lost the omitted text and show it as
unavailable.

## Background text completions

With local stdio transport and the default `appServer.homeScope: "agent"`,
completions for memory narratives and session titles run in a fresh private
Codex home and workspace. They keep the selected model and scoped
authentication, with a read-only sandbox and no model-callable tools, apps, or
MCP servers. User and project hooks cannot enter; administrator-managed hooks
stay active. Private completions support directly executable launchers and Node
script wrappers; inline shell/eval commands and ambiguous launcher arguments
fail with an isolation error.

User-home mode keeps the native Codex account, even when an OpenClaw auth
profile exists. Stdio proxies and remote transports keep their configured
server and restricted completion behavior, and reject managed hooks when
isolation cannot be verified. Managed requirements that force a conflicting
tool capability still reject the completion.

## Image loader ownership

For image-capable models with native tools enabled, Codex owns `view_image`
(one local `path`) and OpenClaw suppresses its duplicate. For text-only models,
or with the native tool surface disabled, OpenClaw supplies `view_image` with
its `path`/`paths` schema and delegated vision route. Use the schema advertised
for the active run.

Restored history keeps saved images beside their original messages, including
managed images saved with assistant answers when the model accepts images.
Restoration verifies the owning agent, physical session, and assistant source.
The current request and attachments follow that history, so old screenshots are
not presented as new. If context limits drop an image's message, its image is
omitted too; the transcript and attachment are unchanged. A `sessions_spawn`
child with `context: "fork"` can inspect images in inherited assistant replies
that are still on the creating session's active branch.

Images Codex opens for inspection stay out of replies. To share one, put
`MEDIA:<path>` on its own line in a visible reply or use the `message` tool.
OpenClaw still delivers images Codex generates, even on `NO_REPLY`, and omits a
generated image only when it can match confirmed delivery to the reply
destination. Uncertain partial delivery can leave a duplicate rather than lose
an image.

## Turn liveness and timeouts

Codex owns provider-stream liveness and turn completion. OpenClaw waits for the
exact `turn/completed` outcome rather than interrupting a quiet turn, treating
assistant output as completion, or inventing missing items from malformed
payloads. `agents.defaults.timeoutSeconds` is an elapsed budget per attempt:
progress does not reset it, and `0` means unlimited. OpenClaw still bounds its
own requests, dynamic tools, cancellation, and settlement; see
[Timeouts](/plugins/codex-harness/timeouts#timeouts) for those budgets, Stop
and replay, and Doctor migration of retired idle settings.

If the app-server connection drops before completion, the conversation keeps a
visible failure, even after partial output, across reloads and clients. The
notice says the task may still be running; check its effects before retrying.
The original error stays in diagnostic details. A later turn reconnects
normally.

Failed startup waits for child shutdown before returning its error. A timeout
or cancel during process registration joins that registration and closes any
late child, which can run past the deadline; a registration failure keeps its
specific error. Shared startup has its own deadline and keeps running when a
waiter cancels; later callers can join it, and an unused ready client retires
after the idle grace. Isolated startup stays caller-owned. See
[startup budgets](/plugins/codex-harness/timeouts#timeouts). Temporary
capability, native-hook, and tool-catalog probes wait for their isolated
app-server to close; probes on a shared connection release their lease.

OpenClaw keeps assistant text from the initial native item and reasoning from a
completed item, even without deltas. Completed items, including empty messages,
reconcile the transcript with Codex's final content; raw provider copies cannot
restore removed text. Messages marked for asynchronous delivery stay separate
from the final reply. Reasoning summaries stream to the Control UI as separate
native items and keep their place in saved history. `/reasoning on|off|stream`
and **View → Reasoning** select visibility; older aggregate summaries keep
their form.

## Cyber safety notices

The Control UI shows a notice above the composer when Codex reports cyber
safety buffering, a cyber-policy refusal, or a provider model reroute. Notices
come from structured app-server events, not the assistant's wording, and omit
raw provider diagnostics. Refusals keep the provider category and ask you to
revise the request; precaution stops ask you to review findings first.
Buffering clears when output starts or the turn ends; a blocked notice stays
until the next turn or a reset; a reroute notice names the provider's model.

Gateway agent-event consumers get these on the `notice` stream with
`phase: "provider_policy"`, `provider: "openai"`, `category: "cyber"`, and a
`state` of `buffering`, `blocked`, `fallback`, `escalated`, `unavailable`, or
`cleared`. A suggested fallback model is informational only.

## Automatic Daybreak escalation

On a structured OpenAI cyber-policy refusal, the default policy retries once
with **Blue Access on the same model**. Only the turn-scoped
`cyberAccessProgram` changes to `daybreakBlue`; provider, model, runtime,
account, effort, and speed stay. It never picks a replacement model or uses the
deprecated Blue/Red aliases, and exact model pins or empty fallback lists do not
disable it.

- Only the current attempt's structured OpenAI cyber refusal qualifies.
- At most one escalated attempt runs per turn. A turn already on Blue or Red is
  not retried or downgraded.
- The attempt must be replay-safe. Sent messages, scheduled work, spawned
  sessions, native continuations, generated media, cancellation, timeout, and
  later failures keep their no-replay behavior.
- Each new turn starts with the session's selected Access. Nothing is
  permanently changed, and the prompt is not mirrored twice.
- `plugins.entries.codex.config.appServer.cyberFailover.mode: "off"` disables
  the retry. Doctor removes the retired `cyberFailover.model` and keeps `mode`
  and `cooloffMs`.

Before `turn/start`, OpenClaw checks the native client's authenticated
ChatGPT or API-key account and the model's `availableAccessPrograms`. Unknown
or absent Blue capability leaves the refusal intact. A server authorization
denial is remembered per workspace and model for `cooloffMs`, so sibling
sessions do not repeat it; Standard requests are unaffected. A failed retry
with tool activity, side effects, continuation, or interruption keeps its own
result and receipts.

## Parallel chats and thread ownership

Independent chats can share an app-server and run concurrently. Resuming an
idle chat does not wait for unrelated chats, model discovery, or tool-catalog
reads. OpenClaw coordinates lifecycle operations per native thread and keeps
thread identity across resumes; a closed, replaced, or retired client cannot
complete a stale handoff. Once interruption and unsubscription are confirmed,
stopping one chat leaves others running, and a follow-up can resume it.

If native children are still running when their parent stops or calls
`sessions_yield`, OpenClaw keeps the parent subscribed for their results. The
conversation accepts another message once Codex confirms that parent turn
ended. A reset, replaced binding, or revoked source cannot inherit the
children's retained authority. When child delivery exhausts its retry budget or
requester recovery blocks it, OpenClaw retires the pending assignment and
follow-up receipt together, so restarts do not resume delivery, and writes a
bounded note to the parent transcript with the child, status, and result
session key.

If a chat's previous client was retired while other chats use it, the next turn
waits for its thread to close or the client to exit. If a plugin reload missed
the close notification, OpenClaw reads the old client's thread status once; a
`notLoaded` status allows the handoff. Native resume keeps its exclusive
persistence writer lock. Stopping the waiting turn cancels only that wait; a
startup deadline also ends it and retires the startup client.

Managed local connections share a bounded inference relay:

- Up to 16 request preparations and uploads run at once, with 16 more waiting
  in order. Streaming responses release upload capacity.
- Up to 80 combined HTTP operations and WebSocket connections, with 16 pending
  or closing admissions. Up to 64 idle WebSockets are kept; the oldest
  completed idle one is reclaimed when needed. HTTP connections close after
  each response.
- At most 64 active root contexts per relay. Extra turns wait in order and
  release on completion, failure, abort, or yield; retained subscriptions do
  not hold a root. Debug logs show the limit and waiting count.
- A new WebSocket's admission and handshake share a 10-second deadline; HTTP
  admission and queued WebSocket uploads wait up to 30 seconds. Cancelled
  queued work never reaches the provider.

Exhausted queues or deadlines return a retryable busy response. An admitted
WebSocket that cannot connect upstream returns HTTP `502`; a handshake deadline
returns `504`, with a fixed message. Codex keeps control of retries and HTTPS
fallback; provider HTTP failures keep their status and body.

After a provider failure, you can continue in the same chat, including
`/codex resume` of its bound thread. Native policy refusals end the attempt
without a native retry; the cyber fallback above is a separate attempt, and a
later message does not confirm a policy override. With app-server `0.153.4`,
adopting or reconfiguring a loaded failed thread still requires native
unloading; OpenClaw reports missing confirmation instead of assuming it took
effect. Configuration replacement is not atomic against Codex-internal
controllers such as native subagent reloads, so avoid reconfiguring one thread
through several controllers.

## Runtime boundaries

Codex owns the native model loop, native thread resume, native tool
continuation, and native compaction. OpenClaw owns channel routing, session
files, visible message delivery, OpenClaw dynamic tools, approvals, media
delivery, and a transcript mirror around that boundary. Native throttling and
overload keep their structured status and use OpenClaw's shared retry and
failure guidance; temporary throttling does not inherit a usage-limit cooldown.

- Codex asks OpenClaw to run OpenClaw dynamic tools, so OpenClaw stays in that
  execution path.
- Codex owns native shell, patch, MCP, and app tools. OpenClaw can observe or
  block selected events through the relay. A `before_tool_call` rewrite reaches
  Codex only for native shell and `apply_patch` `command` and MCP arguments;
  any other rewrite blocks the call.
- `gateway_exec` and `gateway_process` re-enter Gateway exec preparation for
  agent-readable Secret Store environment and protected egress; those values
  never reach native shell.
- OpenClaw's transcript mirror serves channel history, search, `/new`,
  `/reset`, and harness switching, but does not replace Codex compaction.
  Completed commentary and tool activity are saved during the turn.
- `tool_result_persist` applies to OpenClaw-owned tool results, not
  Codex-native records.

See also [hook boundaries](/plugins/codex-harness/hooks),
[v1 support contract](/plugins/codex-harness/v1-support-contract),
[native permissions](/plugins/codex-harness/permissions),
[queue steering and feedback upload](/plugins/codex-harness/queue-and-feedback),
and [compaction](/plugins/codex-harness/compaction).

## Instructions and context

Successful `/btw` side questions report aggregate usage to reply usage hooks
and, with diagnostics, `model.usage` events, including cache reads and writes
and every completed model call; replayed response IDs count once. The main
session's usage and context snapshot are unchanged.

Read-only session forks reuse the parent's prepared thread and turn settings.
On managed inference routes they replay the last request's exact instructions,
tool schemas, and input prefix, then the parent response and side question. If
reconstructed history no longer matches, native history wins without
guaranteed cache reuse. Snapshots share a 32 MiB least-recently-used budget;
an evicted or oversized snapshot, or a WebSocket continuation referencing
server-side context, falls back to native reconstruction. Retained OpenClaw
instruction text is capped at 256 KiB per thread and 256 threads per route.
Forks never extend the parent's authority: each uses the side request's
authorization, native tools are denied through the PreToolUse relay, hosted
search is disabled, and replays use `tool_choice: "none"`.

For native connected apps, Codex owns the final per-thread app and tool policy.
OpenClaw caches a runtime-and-workspace-scoped `plugin/installed` snapshot,
admits only explicitly allowed, ownership-proven apps on a deny-by-default
thread, and verifies the thread with one `app/installed` request. Missing,
disabled, or non-callable apps produce one warning. The check finishes before
history injection or binding; on failure, provisional threads are deleted or
unsubscribed, and the connection is retired if cleanup is unconfirmed. An
explicitly disabled workspace plugin stays denied despite account-wide app
access.

Prompt routing follows the selected runtime. Native Codex turns get app-server
developer instructions; an explicit OpenClaw compatibility route keeps the
OpenClaw system prompt. Native threads run with `personality: "none"` so
workspace personality files and agent identity stay authoritative. A
policy-restricted turn without a native filesystem carries the bounded
workspace `AGENTS.md` snapshot as thread developer instructions; lightweight,
ring-zero, message-only, and tool-disabled turns suppress project docs.

Thread developer instructions carry OpenClaw runtime guidance, skill catalogs,
shared persona files, memory-provider instructions, tool-routed `MEMORY.md`
guidance, and, for managed sessions,
[capability-aware collaboration guidance](/plugins/codex-harness/permissions),
so they stay in the cached prefix and native children inherit them. With an
OpenClaw-managed direct stdio app-server, including a Desktop executable for
Computer Use, a private inference relay appends parent-only context to each
request: a selected `users/<profile-id>/USER.md` overlay, cron policy, plugin
system context, and per-turn conversation context, within a 256 KiB limit. It
is not written to native history or inherited by subagents. Plugin
`before_prompt_build` context is prepared per turn without reloading the
thread; `systemPrompt` replacements stay thread policy. Active `BOOTSTRAP.md`
and, without memory tools, bounded `MEMORY.md` travel as turn input references,
resent on a new thread, cold resume, native compaction, content change, or
after prompt fitting dropped them. The memory plugin sees the full tool set,
including deferred plugin tools.

Custom commands, Desktop proxy attachments, external Unix/WebSocket
connections, non-OpenAI providers, custom endpoints, unsupported accounts,
locked upstreams, and `features.respect_system_proxy` profiles use the thread
developer carrier and omit the personal overlay. Relay requests use the
Gateway's HTTP(S) proxy and TLS settings; native network and account settings
are unchanged. Existing history is not scrubbed. See
[workspace bootstrap files](/plugins/codex-harness/workspace-bootstrap-files).

Trajectory `context.compiled`, `/context`, `llm_input`, and context-engine
history budgets count OpenClaw base and thread instructions, plus a managed
parent turn's registered inference context. Codex additions such as
`model_instructions_file` are not counted, and this projection is never sent to
Codex.

Delivery mode and the message target requirement arrive as compact context
before each user turn and supersede earlier delivery guidance, so switching
reply modes keeps the static prompt unchanged. Without the message tool on a
message-tool-only turn, final text stays private to the workflow. When
`openclaw_direct.sessions_yield` is available, the parent is told to end its
turn when a child's result should arrive later; native `wait_agent` is for an
intentional same-turn wait, not polling.

Background dynamic-tool launches count as potential side effects, so recovery
does not repeat an accepted background task. Tool-schema repairs keep literal
names, including `__proto__`, and the same required fields and constraints.

For a [managed GitHub identity](/gateway/config-tools#tools.github),
`gateway_exec` uses OpenClaw's launch-bound credential binding. Native shell
gets only the non-secret `GH_CONFIG_DIR` and a token-clearing overlay, so a
missing or tokenless profile can fall back to the OS keyring. Use
`gateway_exec` when managed GitHub credentials are required.

## Media and delivery

OpenClaw owns media delivery and provider selection. Image, video, music, PDF,
TTS, and media understanding use settings such as
`agents.defaults.mediaModels.image`, `agents.defaults.mediaModels.video`,
`pdfModel`, and `tts`. Text, media, approvals, and messaging-tool output use
the normal delivery path. A native image-generation item with a `savedPath` is
forwarded through reply media even without assistant text. Sending an
attachment suppresses only the matching generated image on the same
destination, and internal UI replies do not add a second copy.
