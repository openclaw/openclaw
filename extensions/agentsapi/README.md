# Agents API harness

The `agentsapi` harness runs commands and file operations in an OpenAI-hosted Linux
VM by default, while OpenClaw handles channel messaging and configured Gateway
tools. It uses OpenAI API-key authentication.

API keys authenticate requests and are not part of the native conversation's
identity. Rotating the key used by the harness preserves existing session IDs;
subsequent attempts use the newly resolved key. The replacement key must have API
access to those sessions. Authentication or permission errors surface normally
without resetting the saved binding. The hosted service currently requires the
original API key to submit input to an existing hosted session, even when another
key can read it. If the service rejects input for this reason, restore the
creating key to continue the same session.

Model, environment, effective HTTP MCP configuration, and native web-search policy
changes still require a session reset.

Native startup defaults to a 120-second first-event deadline, in addition to any shorter
attempt deadline. It covers session creation or reasoning updates, saved-state
reads, stream connection, and the first sign of current work. HTTP acknowledgments,
stream keepalives, and updates about an earlier turn do not satisfy it. On a resumed
session, OpenClaw looks for a new turn, new input on the active turn, or a recovered
answer. The existing turn progress and execution deadlines then govern the attempt.
Admitted work still goes through bounded cancellation and reconciliation before the
attempt returns.

When startup stalls, the error directs the operator to inspect the native session
or use `/reset`. The saved binding is retained: automatically replacing it could
abandon running work and lose hosted files that conversation replay cannot restore.
Existing bindings need no migration. They can continue if the native service
recovers; otherwise reset must settle the original work before clearing the binding.
If reset cannot settle it, resolve the native service failure and retry reset.
Attempt-start and binding logs include the native session ID for diagnosis.

### Request and cleanup timeouts

Set a millisecond value in the top-level `timeouts` map, for example
`"timeouts": { "plugin.agentsapi.startup": 180000 }`. Prefix each key below
with `plugin.agentsapi.`. Shorter parent deadlines and cancellation still apply
to active work. After input is admitted, its acknowledgement and native cleanup
have independent budgets so that stopping the attempt does not abandon remote work.

| Key               | Default | What it limits                                                                                                                                            |
| ----------------- | ------: | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `startup`         | 120,000 | Wait for native progress on the current request                                                                                                           |
| `http-request`    | 600,000 | OpenAI SDK HTTP request; when set, also applies to direct connection setup and stream inactivity rather than the total lifetime of a healthy event stream |
| `submission`      |  60,000 | Acknowledgement of an admitted message or tool result                                                                                                     |
| `cancellation`    |  30,000 | Native cancellation request and wait for idle                                                                                                             |
| `settlement`      |  30,000 | Attempt settlement, including final reconciliation and transcript drain                                                                                   |
| `drain`           |  95,000 | Wait for an active run to drain on reset, deletion or harness shutdown                                                                                    |
| `prior-history`   |  30,000 | Read earlier turns and their items when resuming a session. If the read times out, the current turn continues.                                            |
| `usage-read`      |   5,000 | Wait for settled turns to report usage                                                                                                                    |
| `isolated-create` |  60,000 | Isolated session creation within the overall completion deadline                                                                                          |
| `isolated-delete` |  30,000 | Deletion of a settled isolated session                                                                                                                    |
| `binding-access`  |  30,000 | Check remote session access when migrating a legacy binding                                                                                               |
| `binding-wait`    |  70,000 | Wait for a busy binding, not its lease lifetime                                                                                                           |
| `cleanup-auth`    |  30,000 | Resolve authentication for unprepared reset or deletion cleanup                                                                                           |
| `binding-cleanup` |  30,000 | Read and settle the remote session before clearing a binding                                                                                              |

### Upgrading saved sessions

The plugin admits supported `authFingerprint` bindings (including `v2026.9.9`)
on their first continuation. It verifies the historical fingerprint using the
original model, API key, and environment/MCP settings, then checks current API
access to that same native session. Only then does its leased binding owner
atomically replace the credential-dependent digest with `configFingerprint`.
It keeps the remote session ID and does not create a replacement conversation.
Subsequent starts use the current format and key-rotation behavior above.

If the key was already rotated, the old digest cannot distinguish rotation from
a configuration change. Remote session reads omit MCP secrets and report
effective environment defaults, so readable metadata alone is not sufficient
to verify the original configuration. Restore the original key and settings
and retry the continuation. If those are unavailable, `/reset` or session
deletion uses the owning agent's current API-key authentication to settle the
original native work before removing the local binding. Remote conversation
history is not deleted. Inaccessible sessions, failed settlement, malformed
rows, and refused migrations retain their saved identity for recovery; no
replacement session is silently allocated. Changing native search restrictions requires a reset, not migration.

Normal updates retain their existing pre-upgrade backup and rollback workflow.
Before a manual package replacement, back up OpenClaw state. Successful
conversion is forward-only: to return to a release that requires
`authFingerprint`, restore its matching pre-upgrade state backup, not just the
older binary. All managed executor bindings are now unsupported, including
records predating plugin ownership or startup completion. Retire those sessions
with the previous OpenClaw version and original controller plugin first.

Start with the [setup and supported features guide](https://docs.openclaw.ai/plugins/agentsapi).
Enable the `agentsapi` plugin and select it for the model through
`agents.defaults.models["openai/<model>"].agentRuntime.id: "agentsapi"`.
Replace `<model>` with a model available to your Agents API project. Enabling the
plugin alone does not select the runtime. Provider-scoped and per-agent model
overrides are covered in the
[harness configuration reference](https://docs.openclaw.ai/plugins/sdk-agent-harness/runtime-config).

Multi-user Gateways are not supported by the Agents API MVP.

The opt-in live regression uses an isolated Gateway and synthetic files. Supply
`OPENAI_API_KEY` and set `OPENCLAW_LIVE_AGENTS_API_MODEL` to a model available to
your Agents API project, then run:

```bash
OPENCLAW_LIVE_AGENTS_API=1 pnpm test:live test/gateway-agentsapi.live.test.ts
```

It verifies native execution, Gateway functions, disabled web search, follow-up
replies, file transfer, restart, Stop, reset, and deletion. Provider usage is billed;
the test deletes only the cloud sessions it creates.

Configure native Agents API tools with
`plugins.entries.agentsapi.config.nativeTools`. Omitting the setting uses live
web search and programmatic tool calling, without computer use. The default list
is equivalent to:

```json
{
  "plugins": {
    "entries": {
      "agentsapi": {
        "config": {
          "nativeTools": [
            { "type": "web_search", "mode": "live" },
            { "type": "programmatic_tool_calling", "enabled": true }
          ]
        }
      }
    }
  }
}
```

A supplied list replaces the defaults. List every native tool declaration you
want to send. The global `tools.web.search.enabled: false` setting and the
session’s Web search disable override remove native `web_search` declarations
from new sessions. A change to the effective search setting requires a new or
reset session before inference can continue. Each entry requires a `type` string; other tool options are passed
unchanged to the session's `agent.tools`. OpenClaw does not maintain an enum of
tool types or options; the API validates them and reports unsupported values.

An empty list sends no native tool declarations and disables native web search.
The API still enables programmatic tool calling by default. To disable both,
set `nativeTools` to `[{ "type": "programmatic_tool_calling", "enabled": false }]`.
See the native API's [web-search guide](https://developers.openai.com/api/docs/guides/agents-api/tools/web-search)
and [programmatic tool calling guide](https://developers.openai.com/api/docs/guides/tools-programmatic-tool-calling#agents-api).

The list does not filter OpenClaw functions, MCP servers, installed plugins, or
environment-provided shell and file tools. Those retain their existing settings;
shell and file tools come from the execution environment without entries here.
Existing sessions keep the tools selected at creation. Restart the Gateway after
editing this setting, then start or reset a session to adopt it. There is no live
tool-list update or automatic session reset.

Configure HTTP MCP servers through the shared `mcp.servers` configuration or an
enabled plugin's MCP bundle. For example:

```json
{
  "mcp": {
    "servers": {
      "documentation": {
        "transport": "streamable-http",
        "url": "https://developers.openai.com/mcp"
      }
    }
  }
}
```

The harness forwards these definitions as native Agents API MCP tools. Connections
originate from the session's execution environment, so a self-hosted executor can
reach private HTTP services. The Gateway does not open a second MCP connection.
Server initialization is optional: the turn can continue if a server is unavailable.
HTTP `headers` support explicit values and environment-variable references such as
`Bearer ${MCP_ACCESS_TOKEN}`. The API receives these credentials to authenticate the
MCP connection. Gateway OAuth profiles and requester-scoped connections are not
forwarded. Configure headers for services requiring authentication.

Exact `toolFilter.include` names become the native tool allowlist. Configured
exclusions and session tool denials are subtracted from that list; exclusions
without an explicit include list and wildcard filters are unsupported. The harness
logs an error and omits unsupported servers, including stdio, Gateway OAuth,
requester-scoped connections, legacy SSE, custom TLS, unsupported filters, and
headers it cannot resolve. Other supported servers remain available. Set an
explicit Streamable HTTP transport; URL-only definitions retain OpenClaw's legacy
SSE interpretation and are omitted. Connection/request timeouts and parallel-call
settings remain controlled by the native API.

Updating MCP definitions in an existing native session is an MVP implementation
gap. Changing the effective HTTP MCP configuration or credentials requires a fresh
session through `/new` or `/reset`; the harness does not update or automatically
replace the existing native session. Sessions without HTTP MCP configuration
retain their existing bindings.

Stdio MCP forwarding is a deferred implementation gap. Command-based servers are
not forwarded, and OpenClaw does not start them on the Gateway for this harness.
The Agents API already supports executor-managed stdio MCP processes; forwarding
their command, arguments, working directory and environment is future adapter work.

Ordinary conversation attempts run OpenClaw's shared `before_prompt_build` hook,
including tool-authorized recall and heartbeat prompt contributions. Per-turn
`prependContext` and `appendContext` are applied on both new and resumed sessions.
System-prompt additions and overrides are captured only when the native session
is created. Updating system instructions on an existing native session is an MVP
implementation gap; reset the OpenClaw session to adopt those changes. The harness
does not move system instructions into user messages. Hook `toolsAllow` restrictions
are ignored because the harness cannot enforce turn-scoped restrictions across
Gateway and native tools. Turns continue with the hook's prompt context even for
an empty tool list; other available tools remain usable. Existing configured Gateway
tool policies still apply. Use a runtime that supports per-turn restrictions when a
hook's tool list must be enforced. Steering messages and isolated completions do not
run these conversation prompt hooks.

Agents API refuses an automation before starting a native turn if its
tool restrictions cannot be enforced or its commands must run on the Gateway.
Choose a runtime authorized for the automation that can honor the same
restrictions. Changing chat tool settings does not replace the saved cap.

Conversation-only API sessions require initial input during creation. If the
service accepts creation but its response is lost, the Gateway may not receive
the session ID needed to cancel or delete that work. Cleanup of known sessions
does not guarantee cleanup in that case.

Restricted sessions still have a tool-surface gap: the service may expose its
own built-in helpers even with no supplied functions or executor. Removing those
helpers is blocked by the Agents API, so a literal zero-tool surface is not
guaranteed. Tool-bearing output is rejected and no required function is executed.
Token and temperature limits are not forwarded because the Agents API session
contract does not expose those settings.

Set `plugins.entries.agentsapi.config.environment` to `openai_hosted` or
`self_hosted`, the official Agents API environment discriminator values:

```json
{
  "plugins": {
    "entries": {
      "agentsapi": {
        "enabled": true,
        "config": {
          "environment": "self_hosted",
          "hostExecutorSkillDirectories": ["/workspace/skills", "/opt/agent/skills"]
        }
      }
    }
  }
}
```

Omitting the setting keeps `openai_hosted`. Configure its network policy with
`plugins.entries.agentsapi.config.openai_host.network`, using the Agents API
field names:

```json
{
  "plugins": {
    "entries": {
      "agentsapi": {
        "config": {
          "environment": "openai_hosted",
          "openai_host": {
            "network": {
              "access": "restricted",
              "allowed_domains": ["api.github.com", "pypi.org", "files.pythonhosted.org"]
            }
          }
        }
      }
    }
  }
}
```

The plugin forwards `network` unchanged to the hosted session environment.
`access` accepts `enabled`, `disabled`, or `restricted`. Restricted mode accepts
1–100 exact hostnames without wildcards, protocols, paths, or ports. Include
subdomains and redirect destinations separately. The API validates domain rules
and returns errors through the normal attempt failure path. Hosted stdio MCPs
currently require `enabled` access. Service-origin remote MCP connections do not
use the VM's network policy. See the
[official hosted network guide](https://developers.openai.com/api/docs/guides/agents-api/environments/openai-hosted#control-network-access).

Omitting `openai_host.network` or setting it to `null` preserves the API default and existing hosted
bindings. Adding, changing, or removing a configured network policy requires an
explicit session reset before further native session writes. These settings are
unused for self-hosted sessions.

For setup, deployment choices, and a shared-host example, see the
[self-hosted execution guide](https://docs.openclaw.ai/plugins/agentsapi#self-hosted-execution).
Each native session needs its own executor process. All executors can share one
persistent VM, remote host, container, and workspace, or use separate environments.
Shared files and credentials are subject to host permissions, not session isolation.

Self-hosted execution requires an external lifecycle owner, such as the
[official webhook-managed lifecycle](https://developers.openai.com/api/docs/guides/agents-api/environments/lifecycle#start-compute-from-webhooks).
It receives `agent.session.action_required` with an `environment_connection`
action, retrieves the session through the authenticated API, and uses
`session.environment.id` and the unchanged `session.environment.remote_url`.
The host-prepared OpenClaw workspace path must already exist at the same
absolute path on the executor. The external owner manages startup,
reconnection, and cleanup. Route only its intended sessions to it.

Use one lifecycle owner per session and provision its host and credentials.
Input submission has a 60-second HTTP deadline, including connection wait;
the API's longer connection window does not extend it. OpenClaw settles native
work before discarding a binding on reset or deletion. Missing authentication
or failed native settlement preserves the binding so the operator can retry.
It does not delete remote conversation history or stop external executors.

`executorController` configuration and `api.registerAgentExecutorController`
are no longer supported. Before upgrading, use the previous OpenClaw version
and original controller plugin to retire all controlled sessions, verify their
executors stopped, then remove the configuration key and set up external
lifecycle ownership. There is no automatic ownership transfer. The new version
rejects the old configuration and refuses run, reset, deletion, or context reset
of saved controlled bindings without changing their records, including records
that only contain a controller owner because startup never completed.

Hosted environments support input attachments and output file transfers. Each
turn transfers its admitted original files, including images, to unique hosted
paths, so later uploads with the same filename keep their own bytes and mapping.
Inline image preparation does not replace this original-file transfer.
Hosted input transfer examines at most 50 attachments, with a 5 MiB per-file
limit and a 10 MiB total limit. Files exceeding these limits are omitted with
per-turn feedback; supplied text and accepted files still reach the model.
The model can use available tools that can access the originals or ask for a
smaller attachment or relevant text when needed content remains inaccessible.
When a reused hosted environment is disconnected or an upload receives the API's
explicit dormant-environment conflict, the harness submits the actual user input
to the same native session with attachment-availability feedback. It omits the
entire current batch's execution paths, including partial uploads, because native
recovery can replace the workspace. Earlier files do not establish the contents
of new attachments. The native service owns recovery; OpenClaw does not send a
wake-up message or create a replacement session. Other upload errors still fail
the attempt.
Self-hosted input attachments use the
registered workspace provider's existing staging service. It prepares admitted
originals on the executor workspace and returns execution-only paths without
changing their Gateway media references or transcript provenance. Admission
requires a completed preparation result for every attachment; one unavailable
file stops the request with an error. The harness does not infer availability
from a path in the prompt. Repeated preparation reuses the same owned staging
files. A self-hosted deployment without this provider must configure it or use
an OpenAI-hosted environment for attachments. This does not add native image
input or automatic self-hosted output transfer. See the
[official files guide](https://developers.openai.com/api/docs/guides/agents-api/environments/files).
Inline images, including rendered document pages, do not abort the turn. The
harness tells the model that inline images were omitted so it can use supplied
text or inspect prepared original attachments with its tools. If no originals
have confirmed execution paths, the notice says so. Image-bearing steering follows the existing
queue policy and is handled as a follow-up turn with its complete input.
New native sessions also receive a system instruction describing the inline-image
restriction and alternatives. Existing sessions retain their original system
instructions, so the per-turn feedback remains necessary. System instructions
guide model planning; they do not prevent host-side attachment preprocessing.
Gateway sandbox placement is a separate unsupported configuration and produces
a specific preflight error without retrying other models on the same harness.
Gateway function availability follows the configured OpenClaw tool policy.
Native Agents API apps and connectors are not configured by this
plugin, and the Gateway image-generation tool is not exposed.

For self-hosted sessions, `hostExecutorSkillDirectories` lists absolute paths on
the executor host machine. These directories must already be set up with the
skill files and be available to the Agents API harness through the executor.
OpenClaw sends the paths as the Agents API `capability_directories` field; it does
not copy or install files or resolve these paths against the Gateway's filesystem.
Install any supporting scripts and dependencies on the executor host as well.
The Agents API harness discovers skills in these directories and reads their
contents through the executor. OpenClaw's per-skill eligibility filters do not apply to this
explicit native discovery list; choose only directories you intend to expose.
Gateway tool policies continue to apply to Gateway functions.
Sessions created without skill directories remain valid when the list is
omitted or empty. Changing a nonempty list requires a session reset.
The list is unused for hosted sessions.

Changing the environment, self-hosted workspace, or skill directories requires resetting the
OpenClaw session. Existing hosted bindings remain valid with the setting omitted
or explicitly `openai_hosted`. No saved session is reset or migrated automatically.

The Gateway must be the only writer to each native session bound to OpenClaw.
Send messages, steering, and interrupts through OpenClaw. Do not also write to
that native session from another API client or a Gateway with independent state.
Keep write credentials under the trusted Gateway operator's control. This
exclusivity is a deployment requirement, not API-enforced session isolation.
Binding leases coordinate OpenClaw attempts; tool execution retains current
ownership and cancellation checks. External concurrent writers are unsupported.

Message and steering submissions, tool results, and cancellation events retry
HTTP 5xx responses up to twice with bounded backoff. Each submission keeps the
same payload and idempotency key across retries; a new submission gets a new key.
Retries respect the operation's abort signal, session ownership, and an explicit
server instruction not to retry. Other HTTP errors, including conflicts, are
returned to the existing turn recovery logic. This does not repair a session
whose backend startup remains unresolved.

Saved sessions keep their native conversation, workspace, and original tool
declarations when Gateway tools are added. Fresh sessions receive the current
Gateway tool declarations. Reset an existing session to adopt the new tool
surface. Changing its model still requires a reset; changing its API key does not
reset the saved binding and remains subject to the service permissions above.

Child sessions use the same Gateway tool-policy filtering as other OpenClaw
runtimes, including inherited restrictions and the child's role. Denied session
and control tools stay unavailable. Policies that restrict native shell, file,
or native web-search access are rejected before the native session starts or
resumes; the MVP cannot narrow those native capabilities.

Token accounting reads stored native turn records after settlement, since
completion stream events can omit usage. Each OpenClaw attempt counts its new
coordinator turns once, including work superseded by steering. Earlier turns in
the same native session are excluded. Cached input is counted separately from
uncached input; reasoning tokens remain included in output tokens.

Successful assistant messages retain those totals in the OpenClaw transcript.
When a Gateway tool ends the native turn, a transcript entry with no assistant
content retains usage without publishing another reply.
Run results and completion hooks also retain usage reported for interrupted or
failed work after native cleanup settles. Historical session usage is derived
from transcript messages, so other interrupted work without an assistant message
is not included in that historical report. OpenClaw collects the reply and files
while it checks for late usage. Stopping the attempt cancels reply and file
collection. It does not restart or cancel accounting for settled turns. The
usage wait defaults to five seconds and cannot extend the remaining settlement
deadline. OpenClaw reserves time to save the reply and keeps the latest counters
received for each turn before the cutoff. It does not refresh them after the
attempt returns. A failed usage read does not discard a completed reply
or replace cancellation. Missing usage remains unavailable. Native counts can
change as upstream accounting arrives. See the
[official usage guide](https://developers.openai.com/api/docs/guides/agents-api/observability).

Native turn billing can sum multiple model calls. It does not establish the
current context-window usage. Cost estimates use the configured model prices;
they are not provider billing receipts.

## Installed plugin settings

Agents API has its own installed Codex plugin selection schema at
`plugins.entries.agentsapi.config.plugins`:

```json
{
  "enabled": true,
  "allow_all_plugins": false,
  "plugins": {
    "slack": {
      "enabled": true,
      "marketplaceName": "openai-curated",
      "pluginName": "slack"
    }
  }
}
```

The supported fields are `enabled`, `allow_all_plugins`, and per-plugin
`enabled`, `marketplaceName`, and `pluginName`. Codex policy fields such as
`allow_destructive_actions` are not part of this schema. Editing this selection
block does not restart the Gateway.

This schema does not yet enable native apps or connectors in this build. Codex
settings remain independent. Configuration is not migrated automatically; copy
supported selection fields from `plugins.entries.codex.config.codexPlugins`
manually when adopting the Agents API settings.
