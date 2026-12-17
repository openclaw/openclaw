---
summary: "Which hook layer owns each Codex turn event, and what the native hook relay can do"
read_when:
  - You are writing a plugin hook that must run on Codex turns
  - You need the native hook relay and approval bridge rules
title: "Codex hook boundaries"
sidebarTitle: "Hook boundaries"
---

The three hook layers around a Codex turn and the events each one owns. Part of the [Codex harness runtime](/plugins/codex-harness-runtime) guide; [Where each section moved](/plugins/codex-harness-runtime#where-each-section-moved) lists every section.

## Hook boundaries

For ordinary persistent conversations, a `before_prompt_build` result containing
`systemPrompt` replaces the complete OpenClaw generic developer policy in native
configuration. An explicit empty string clears that configured policy. Unchanged,
configuration-proven warm threads stay warm, with the retained subscription and host authority rechecked after plugin
policy awaits. A closed or archived thread cannot be reused merely because its
connection is still open. Cold resumes and changed-policy resumes preserve the native thread and
history, verify that Codex unloaded the previous configuration, then append a
complete superseding policy message before admitting the turn. Earlier delimited
policy blocks can remain in the transcript; the later block explicitly supersedes
them.

The complete native-thread carrier is delimited by `<thread_policy>` on
initial creation and refresh. The replacement notice targets earlier OpenClaw policy blocks
with the same delimiters and legacy unframed OpenClaw generic policy. It does not
replace independent instructions or the enclosing native developer message. Separately supplied parent-request persona, skills, memory and conversation
instructions, independent native/project
instructions, and user requests retain their authority. On connections without
the inference relay, eligible workspace and refreshable instructions remain part
of this native carrier and follow its existing replacement/removal semantics.

Framing happens after native developer-policy composition. When native
`instructions` or `model_instructions_file` is authored, OpenClaw's fallback base
policy is included inside the same frame; the authored native instructions remain
independent. Otherwise OpenClaw's base prompt keeps its separate native placement.
The legacy withdrawal clause preserves the existing contract for conversations
created before framing; it does not rewrite their transcript.

Unchanged warm reuse adds no policy message. Explicit cold resumes still reassert
the policy even when its text has not changed: the configuration fingerprint does
not attest which policy remains in reconstructed model-visible history.

Ordinary conversations use the same unsubscribe-and-resume flow over local stdio,
WebSocket, Unix-socket, and stdio-proxy connections. The native conversation ID
and history stay unchanged. OpenClaw verifies that the original app-server client
is still current, the thread has no active turn, and Codex has unloaded the
previous configuration before installing the current policy.

This refresh requires OpenClaw to be the sole lifecycle owner of the native
conversation. A gateway-owned remote app-server satisfies this deployment contract
when no independent client can reload the same conversation during the handoff.
The connection and unload checks do not provide an atomic handoff between
independent clients: a competing resume can reinstall old native configuration.
Shared app-servers with competing conversation owners are outside this refresh
contract.

If a subscriber or failed native unload prevents configuration proof, the turn
stops before inference. A prewrite ownership refusal keeps the healthy shared
client and its other conversations available. Policy refusals and uncertain or
acknowledged policy-write failures preserve the conversation and stop automatic
auth-profile, model-fallback, and whole-turn retries.

Supervised external connections retain their existing shared connection-lease
semantics; existing native-home and tool-catalog restrictions still apply. Those
lease checks do not establish exclusive ownership
of the external native process; strengthening that guarantee is a separate
limitation, not part of ordinary policy refresh. Manual ordinary adoption still
requires its agent-home and tool-catalog checks as well as native-process proof.

Ordinary incognito conversations retain their live ephemeral history. Stock Codex
cannot update their generic session configuration or resume them from disk, so a
changed or explicitly emptied generic policy stops the next turn before inference.
Restore the previous policy to continue the conversation, or start a
new incognito conversation for the new policy. Unchanged-policy turns continue;
this check adds no idle expiry or persistence to incognito history.

Preflight refusals keep the normal external-chat diagnostic privacy and group
silence policy. Verbose mode can show bounded recovery detail; Control UI retains
its usual diagnostic rendering. An externally closed ephemeral thread cannot be
promised recoverable.

| Layer                                 | Owner                    | Purpose                                                             |
| ------------------------------------- | ------------------------ | ------------------------------------------------------------------- |
| OpenClaw plugin hooks                 | OpenClaw                 | Product/plugin compatibility across OpenClaw and Codex harnesses.   |
| Codex app-server extension middleware | OpenClaw bundled plugins | Per-turn adapter behavior around OpenClaw dynamic tools.            |
| Codex native hooks                    | Codex                    | Low-level Codex lifecycle and native tool policy from Codex config. |

OpenClaw does not use project or global Codex `hooks.json` files to route
plugin behavior. For the native tool and permission bridge, OpenClaw injects
per-thread Codex config for `PreToolUse`, `PostToolUse`, `PermissionRequest`,
and `Stop`.

The Codex plugin owns one table that maps Codex hook tool names to OpenClaw
tool ids: `Bash` is `exec`, `write_stdin` is `process`, and `spawn_agent` under
the configured multi-agent V2 namespace (`collaborationspawn_agent` by default,
or `<tool_namespace>spawn_agent`) is `spawn_agent`. Every relayed event uses
this table, and the installed Codex hook matchers are built from it. A Codex tool
name outside the table reaches plugin hooks under its own lowercased name, so
hooks without a matcher still see it.

Codex runs no `PreToolUse` hook for `write_stdin`, the input it types into a
command that is still running, such as an interactive shell or REPL started
with a terminal. Codex treats that input as part of the command that started
the session. A `before_tool_call` policy therefore sees the start command as
`exec`, but is not consulted for later input, even when its matcher names
`process`. To keep the model from typing into running processes on a Codex
agent, deny the tool in configuration with `tools.deny: ["process"]` (globally
or per agent). That turns off the Codex native shell for the agent; on a
Gateway-hosted or sandboxed turn, shell commands then run through OpenClaw's
own execution tools, which run `before_tool_call` for every call. Placements that require
native execution, such as node-backed `remote-exec` or a native-owned attached
thread, reject a turn without the native shell instead; see
[Codex harness](/plugins/codex-harness) for those placements.

Before starting or resuming a thread, OpenClaw prepares the native relay's
stored MCP approval snapshot and direct publication attempt, then rechecks the
current run's authority. For local app-servers, if the listener or SQLite locator is unavailable, hook
commands can use the existing Gateway fallback. Policy preparation must still
succeed; Gateway invocation waits for that snapshot independently of publication.
Registration returns a synchronous handle whose optional `deferMcpToolApprovals`
field remains undefined until policy preparation finishes.

Foreground hook callbacks must name the native thread and accepted turn of the
current run, even when warm threads reuse their hook commands and generation.
Late callbacks cannot inherit a successor run's policy. Separately admitted
direct children keep their existing retained authority.

Each hook command carries a deadline a little under the Codex hook `timeout` it
is installed with. Codex starts that timer before it spawns the hook, so the hook
process counts its deadline from its own start. When the relay has not answered in
time, the hook returns the same answer as an unavailable relay, which denies
`PermissionRequest` and any `PreToolUse` the relay enforces. Codex treats a hook
that it kills at its timeout, or that fails to start, as non-blocking and lets the
call run. A hook process that cannot reach OpenClaw's code before the Codex
timeout therefore cannot refuse.

The cold hook CLI reads the locator without loading shared-state writer startup.
On Node, this one-shot process uses a read-only connection with no SQLite lock
wait; transient lock contention yields to the existing retry and deadline owner.
On Bun, it uses a dedicated read-only worker and joins that worker before using
the result so native database handles are released. Both paths preserve schema
admission and close the database after lookup.

Bridge publication, renewal, lookup, and removal run in the shared-state worker.
Publication and renewal recheck the current host registration inside their write
transaction, and cleanup joins accepted work before closing the listener.

A relay without a listening direct bridge can still renew its logical expiry;
a listening bridge updates its stored locator before extending the visible
expiry. Unregistering invalidates foreground access
immediately. Cleanup drains accepted locator writes and, once the relay is
retired, listener closure. Existing grace windows for late hooks and direct
children retained after a successful yield are preserved; draining pending
storage work does not close those children.

## Remote native hook callbacks

A dedicated Codex app-server cannot read the Gateway's SQLite locator or reach
its loopback listener. Set `plugins.entries.codex.config.appServer.nativeHookRelay`
with `url` and `credentialDirectory` to use a restricted HTTPS callback instead.
`url` is the externally routed base for `/__openclaw__/native-hook`; the adapter
appends the relay ID. OCE generates this configuration for dedicated Codex Agents.

The deployment must supply a private directory outside the model workspace and
file-transfer roots, and trusted CA certificates for hook processes. Before
starting a turn, the adapter writes a credential through the authenticated Codex
app-server filesystem API. That API writes through links and has no exclusive
create, so the adapter first removes whatever is at the credential's name. Hook
commands contain only that file's path. The callback accepts the current relay
token and exact generation, then applies the same event policy and live-owner
checks as the local bridge. Codex runs each tool hook once per tool use, so a
`pre_tool_use` or `post_tool_use` callback must carry its `tool_use_id` and is
accepted once per event; a repeat is refused. The Gateway logs every remote
callback with the relay ID, event, tool use ID and status, and logs refusals as
warnings. The callback grants no Gateway operator access. Invalid explicit remote
configuration or delivery failure stops the turn; callbacks never fall back to
operator RPC or local SQLite.

The credential path stays stable for a relay generation so warm and incognito
threads can reuse their hook commands. Each registration writes a new token;
ordered writes and owner-checked cleanup prevent an old task from deleting its
replacement's credential. Retained native children can use the credential until
their existing relay lifetime ends; disposal removes the file.
Replacement and Gateway restart invalidate old tokens even if a remote file
cannot be removed. The directory is not a security boundary against compromised
Harness code running as the same OS user: the callback's restricted authority is
still required. TLS verification remains enabled and redirects are refused.
If hook processes can reach the Gateway only through an explicit HTTP proxy, set
Node's `NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY` (and `NO_PROXY` as needed) in
their environment. The callback then connects through the proxy's CONNECT
tunnel on its own unpooled socket; TLS stays end to end, so the proxy sees only
the Gateway host and port.

When Codex app-server approvals are enabled (`approvalPolicy` is not
`"never"`), the default injected native hook config omits `PermissionRequest`
so Codex's app-server reviewer and OpenClaw's approval bridge handle real
escalations after review. Add `permission_request` to
`nativeHookRelay.events` to force the compatibility relay anyway. Other Codex
hooks such as `SessionStart` and `UserPromptSubmit` remain Codex-level
controls; they are not exposed as OpenClaw plugin hooks in the v1 contract.

For OpenClaw dynamic tools, OpenClaw executes the tool after Codex asks for
the call, so plugin and middleware behavior runs in the harness adapter. Codex
Code Mode receives generic dynamic results as text and serializes nested
dynamic calls; callers must parse JSON-looking results and cannot rely on
`Promise.all` for concurrent submission. For Codex-native tools, Codex owns the
native tool record; OpenClaw can mirror selected events but cannot rewrite
the native thread unless Codex exposes that through app-server or native hook
callbacks.

A `before_tool_call` rewrite on a Codex `PreToolUse` event returns the
replacement as `updatedInput` when Codex can apply it: `command` for native
shell and `apply_patch`, or the JSON object arguments for MCP tools within the
[size, depth, and number limits](/plugins/codex-harness-runtime/v1-support-contract).
Codex then applies its normal approval and sandbox policy to the replacement. OpenClaw
denies the call for any other rewrite, including extra shell fields such as
`workdir`, other native tools, and rewrites that arrive during a report-mode
approval, when Codex has already fixed the command.

Codex keeps the last completed `updatedInput` from its `PreToolUse` hooks, so a
separate Codex hook from another config layer can replace an OpenClaw rewrite.
OpenClaw policy does not see that hook's input.

Codex app-server report-mode `PreToolUse` events defer plugin approval to the
matching app-server approval. If an OpenClaw `before_tool_call` hook returns
`requireApproval` while the native payload sets `openclaw_approval_mode:
"report"`, the native hook relay records the plugin approval requirement and
returns no native decision. When Codex later sends the app-server approval
request for the same tool use, OpenClaw opens the plugin approval prompt and
maps the decision back to Codex. Codex `PermissionRequest` events are a
separate approval path and can still route through OpenClaw approvals when
configured for that bridge.

Codex app-server item notifications also provide async `after_tool_call`
observations for native tool completions not already covered by the native
`PostToolUse` relay. These are telemetry/compatibility only; they cannot
block, delay, or mutate the native tool call.

When `post_tool_use` is enabled, the relay also records native `send_input`
receipts before observer middleware runs. This preserves separate follow-up
assignments when Code Mode wraps the nested tool result. Disabling that event,
or a managed-only Codex hook policy, leaves this receipt path unavailable;
observational hooks do not become a requirement for thread startup.

Compaction and LLM lifecycle projections come from Codex app-server
notifications and OpenClaw adapter state, not native Codex hook commands.
`before_compaction`, `after_compaction`, `llm_input`, and `llm_output` are
adapter-level observations, not byte-for-byte captures of Codex's internal
request or compaction payloads.

Codex native `hook/started` and `hook/completed` app-server notifications are
projected as `codex_app_server.hook` agent events for trajectory and
debugging. They do not invoke OpenClaw plugin hooks.
