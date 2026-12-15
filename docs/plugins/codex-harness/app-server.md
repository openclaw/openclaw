---
summary: "App-server transport, approval posture, auth order, and environment isolation"
read_when:
  - You are choosing an app-server transport or approval posture
  - You need the Codex auth selection order
  - You are isolating the Codex app-server environment
title: "Codex app-server policy"
sidebarTitle: "App-server policy"
---

How OpenClaw starts and authenticates the Codex app-server, and what it isolates from the operator environment. Part of the [Codex harness](/plugins/codex-harness) guide; [Where each section moved](/plugins/codex-harness#where-each-section-moved) lists every section.

## App-server policy

The plugin checks for a managed Codex executable when it activates. After
installing or removing Codex on the Gateway host, run `openclaw plugins reload
codex` or restart the Gateway to refresh automatic runtime selection. App-server
startup checks the selected executable and its handshake separately.

By default, the plugin starts OpenClaw's managed Codex binary locally with
stdio transport. Set `appServer.command` only to intentionally run a
different executable. Verified setup accepts a native Codex executable or the
official `@openai/codex` npm entrypoint, including its installed symlink or
Windows npm launcher. Arbitrary wrapper scripts cannot be verified because
their native target is unknown; select the native executable or official npm
launcher instead. An `app-server proxy` also cannot supply verified setup because
its local executable only forwards requests to a separate daemon.

When OpenClaw forwards an agent's OAuth profile through an `app-server proxy`
for an isolated completion, the daemon must confirm the selected workspace and
current member (`userId`) in `account/read`. Stock Codex 0.160.0 reports the
workspace but not the member. A shared daemon can switch accounts after login,
so OpenClaw stops before starting a thread, even for a call with no sampling
limits. Upgrade the **daemon behind the proxy** to one that reports the
matching member and workspace. Upgrading only the proxy launcher does not
change what the daemon reports.

On POSIX, the official npm launcher uses the Node selected by the app-server's
`PATH`; OpenClaw does not replace it with the Gateway's Node. If both resolve to
the same Node executable, an isolated subscription call can continue after Codex
reports that routing is ready for the same account. With a separate Node
installation, the launcher can still start, but that notification can stop even
a call with no sampling limits before `thread/start`. A matching Node version
does not change this boundary.

Codex classifies WebSocket transport as experimental
and unsupported; use it only for non-production testing against an app-server
already running elsewhere:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: {
          appServer: {
            transport: "websocket",
            url: "ws://gateway-host:39175",
            authToken: "${CODEX_APP_SERVER_TOKEN}",
          },
        },
      },
    },
  },
}
```

To keep agent workspace files on the remote host too, follow the
[split-storage setup](/nodes/file-transfers#split-storage-setup). Pair a file node
that can access the app-server's workspace, then set `appServer.remoteWorkspaceRoot`
to that same root. The storage mapping supplies Gateway workspace access; it does
not start the app-server. This differs from
[paired-device execution](/plugins/codex-harness/placement), which keeps the
app-server and model connection on the Gateway.

Ask OpenClaw can verify an already configured model through an explicitly
configured WebSocket or Unix socket app-server. The initial Codex setup and
sign-in flow still requires local stdio; finish sign-in on the remote host and
configure the remote endpoint before using this verification path.
Remote verification binds the selected endpoint,
connection credentials, and initialized Codex identity. It trusts that configured
service; it does not attest the remote executable's bytes. OpenClaw rechecks the
connection selection before reuse and compares the initialized identity on a
new connection before starting a thread. Endpoint, credential, version, or
reported Codex home/platform changes require fresh inference verification.
Model, authentication, managed requirements, and tool-policy checks still apply.

WebSocket transport proactively establishes the app-server connection at
gateway startup and limits the opening handshake to 10 seconds. An idle
connection sends a WebSocket ping every 20 seconds and allows 20 seconds for its
matching pong. A healthy app-server message or pong resets the missed-heartbeat
count; five consecutive missed pongs close the connection. Transient failures
reconnect automatically with bounded, jittered exponential backoff. Authentication
failures and unsupported app-server versions stop reconnecting and report that
operator action is required. Ping and pong frames are transport-level health
checks: they do not start a Codex turn or invoke a model. Local stdio and Unix
transports do not perform these remote connection checks.

When a caller needs a connection during remote replacement, acquisition makes up
to three connection attempts within the caller's timeout and
cancellation scope. This applies only when the WebSocket never opened, so no
buffered initialization frame reached the server. Authentication and certificate
errors fail immediately. Requests on an opened connection, including model turns
and tool execution, are not replayed by this recovery.

WebSocket and Unix socket shutdown settles when the connection closes, including
when the server disconnected first. If the peer cannot complete the closing
handshake, OpenClaw terminates its socket at the shutdown deadline. A closed
connection does not prove that work on the remote app-server has stopped.

Local stdio app-server sessions default to the trusted local operator
posture: `approvalPolicy: "never"`, `approvalsReviewer: "user"`, and
`sandbox: "danger-full-access"`. If local Codex requirements disallow that
implicit YOLO posture, OpenClaw selects allowed guardian permissions
instead. When an OpenClaw sandbox is active for the session, OpenClaw
disables Codex native Code Mode, user MCP servers, and app-backed plugin
execution for that turn instead of relying on Codex host-side sandboxing.
Shell access instead goes through OpenClaw sandbox-backed dynamic tools such
as `sandbox_exec` and `sandbox_process` when the normal exec/process tools
are available.

Use normalized OpenClaw exec mode for Codex native auto-review before
sandbox escapes or extra permissions:

```json5
{
  tools: {
    exec: {
      mode: "auto",
    },
  },
  plugins: {
    entries: {
      codex: {
        enabled: true,
      },
    },
  },
}
```

For Codex app-server sessions, `tools.exec.mode: "auto"` maps to Codex
Guardian-reviewed approvals: usually `approvalPolicy: "on-request"`,
`approvalsReviewer: "auto_review"`, and `sandbox: "workspace-write"` when
local requirements allow those values. In `tools.exec.mode: "auto"`,
OpenClaw does not preserve legacy unsafe Codex `approvalPolicy: "never"` or
`sandbox: "danger-full-access"` overrides; use `tools.exec.mode: "full"` for
an intentional no-approval Codex posture. The legacy
`plugins.entries.codex.config.appServer.mode: "guardian"` preset still
works, but `tools.exec.mode: "auto"` is the normalized OpenClaw surface.

For the mode-level comparison with host exec approvals and ACPX
permissions, see [Permission modes](/tools/permission-modes). For every
app-server field, auth order, environment isolation, and timeout behavior,
see [Codex harness reference](/plugins/codex-harness-reference).

### Native approval audit evidence

With `tools.exec.mode: "ask"` and the Codex user reviewer, native command and
file prompts use OpenClaw's two-phase operator approval route. The prompt shows
only decisions that the native request can preserve. A command with only a
one-shot native decision offers allow-once and deny; byte-bound script approvals
also remain one-shot. File prompts support both one-shot and session approval.
For commands, Allow Always uses session trust when Codex offers it. Otherwise,
it can request a persistent native allow rule when the prompt can show the exact
command prefix or network host and its scope across future sessions. Codex owns
applying and saving that rule; the approval event reports the requested amendment,
not confirmation that it was saved. Automatic command and file approvals remain
one-shot and never select a persistent policy amendment.

If another connected Codex client answers a native approval request, OpenClaw
dismisses the matching pending prompt without sending a second answer or treating
that resolution as a timeout or tool failure.

Terminal operator decisions reuse the Gateway's authoritative approval row and
its exact execution binding. When execution identity collection is enabled,
inspect the admitted run with
[`openclaw audit --run <run-id> --explain`](/cli/audit). The resulting receipt
can report allow-once, allow-always, denial, no-route, expiry, or cancellation
without exposing command text, patch content, paths, or native request ids.

Codex auto-review, full-access policy, and native hook or OpenClaw policy
decisions do not create an operator approval row. Missing or stale native turn
context is rejected before routing. These cases therefore do not produce an
enforced operator-approval receipt; audit inspection does not reconstruct one
from later tool events.

## Auth order

In the default per-agent home, auth is selected in this order:

1. Ordered OpenAI auth profiles for the agent, preferably under
   `auth.order.openai`. Run `openclaw doctor --fix` to migrate older legacy
   Codex auth profile ids and legacy Codex auth order.
2. The app-server's existing account in that agent's Codex home.
3. For local stdio app-server launches only, `CODEX_API_KEY`, then
   `OPENAI_API_KEY`, when no app-server account is present and OpenAI auth
   is still required.

When OpenClaw sees a ChatGPT subscription-style Codex auth profile, it
removes `CODEX_API_KEY` and `OPENAI_API_KEY` from the spawned Codex child
process. That keeps Gateway-level API keys available for embeddings or
direct OpenAI models without making native Codex app-server turns bill
through the API by accident. Explicit Codex API-key profiles and local
stdio env-key fallback use app-server login instead of inherited
child-process env. WebSocket app-server connections do not receive Gateway
env API-key fallback; use an explicit auth profile or the remote
app-server's own account.

Model discovery uses the same local stdio environment-key fallback when no
OpenAI profile is selected in the isolated agent home. Refreshing discovery
after changing the environment key acquires a client for the new key. Native
user homes and remote app-servers keep their own authentication. Discovery does
not import API keys from the operator’s native Codex auth file.

If a subscription profile hits a Codex usage limit, OpenClaw records the
reset time when Codex reports one and tries the next ordered auth profile
for the same Codex run. When the reset time passes, the subscription
profile becomes eligible again without changing the selected `openai/gpt-*`
model or Codex runtime. Purchased credits can cover exhausted included usage.
Before clearing a saved block, OpenClaw checks that the usage response identifies
both the active ChatGPT account and user. A model stays blocked while the provider
still names it as restricted. Separate quota limits and spending caps still apply.

An exhausted usage percentage does not put a model on cooldown when Codex
reports ordinary usage as available or unknown. A known exhausted quota can
still supply a scheduled reset hint; that hint does not guarantee renewed
availability. Feature-specific resets remain separate from ordinary account
permission.

When native Codex plugins are configured, OpenClaw reads and caches one
runtime-and-workspace-scoped `plugin/installed` snapshot. That one snapshot
covers configured plugins from Codex-discovered marketplaces, including
disabled plugin ownership. `plugin/read` resolves only explicitly configured
plugin details. `/codex plugins available` queries `plugin/list` with the
bound workspace, while `/codex plugins install <plugin>@<marketplace>` is the
owner- or administrator-authorized installation path. Routine thread setup
retains existing explicitly configured curated-plugin recovery.

`app/installed` supplies the installed app runtime snapshot, and `app/read`
supplies authenticated app metadata in batches of at most 100 app IDs. OpenClaw
force-refreshes a cold snapshot once and consolidates successful curated
installations into one app-inventory refresh. Ordinary cached reads do not
force a connector refresh for every thread.

An authorized app can initially appear disabled or non-callable because Codex
has not yet applied the target thread's restrictive app configuration.
OpenClaw provisionally admits only explicitly allowed, ownership-proven apps,
starts the thread with `_default.enabled = false`, and reads `app/installed`
once with that thread's ID and `forceRefresh: false`. Missing, disabled, or
non-callable apps produce one warning without blocking unrelated chat or
heartbeat runs. Codex still enforces app/tool permissions, managed restrictions,
and workspace policy; continuing the conversation does not enable an unavailable app.

The check runs before OpenClaw starts a turn or commits a thread binding. If the
snapshot request fails, a persistent provisional thread is deleted and an
ephemeral thread is unsubscribed. If cleanup cannot be confirmed, OpenClaw retires the app-server
connection instead of reusing an unsafe thread.

Account-wide app access never overrides an explicitly disabled configured
workspace plugin. When `app/read` omits that plugin's ownership, OpenClaw uses
the `plugin/installed` snapshot and reads only the exact configured plugin's
details to keep its apps denied. This check never installs, enables, or
authenticates the plugin.

OpenClaw does not install unknown apps or let the model authorize new plugin
installs. Owner-approved plugin installation refreshes the target runtime
inventory. Missing inventory methods, authentication errors, transport
failures, and connector refresh failures block the request.

## Scheduled app authority

When a Codex creator turn captures scheduled app authority, an automation without an explicit
`toolsAllow` list saves that turn's callable tools and app policy. With a prepared ChatGPT profile, scheduled app access
remains bound to that exact profile and account. Without a prepared profile, an
agent-scoped configured WebSocket app-server owns the schedule through its
connection fingerprint. Reauthenticating that same endpoint to another account
does not revoke the schedule: subsequent runs use the endpoint's current account,
subject to the captured app ceiling and current app/tool policy. Scheduled
authority does not store or replay authentication credentials.

Scheduled app approval ceilings preserve native tool overrides and the approval
policy of the account identified by each tool. For tools that select an account
when called, the shared tool ceiling uses the strictest combination of the
configured account and default policies. Such tools can require approval across
accounts even when one account permits the action automatically.

Removing or un-configuring the endpoint, changing its connection fingerprint, or
changing its captured managed requirements rejects the run before app execution.
The job remains inspectable, with an error in automation run history and its
last-run state; normal failure backoff still applies. Restore the authorized
connection or recreate the automation from a fresh authenticated owner turn.
Account changes that remove access to a captured app also fail visibly.

Before rolling back to a build without configured-endpoint authority and cron
authority hydration, disable these jobs with `openclaw automations disable <id>`
and verify them with `openclaw automations list --all`. Do not rely on an older
binary to enforce the new authority envelope. Keep the jobs disabled until you
return to a supporting build or recreate them under that build's supported auth
path. See [Automations](/automation/cron-jobs) for run history and failure handling.

## Environment isolation

For local stdio app-server launches, OpenClaw sets `CODEX_HOME` to a
per-agent directory so Codex config, auth/account files, plugin cache/data,
and native thread state do not read or write the operator's personal
`~/.codex` by default. OpenClaw preserves the normal process `HOME`;
Codex-run subprocesses can still find user-home config and tokens, and
Codex may discover shared `$HOME/.agents/skills` and
`$HOME/.agents/plugins/marketplace.json` entries. With
`appServer.homeScope: "user"`, OpenClaw instead uses the native user Codex
home and its existing account without injecting an OpenClaw auth profile.
Standard `openai/*` chats on a user-home stdio or Unix connection also retain
the native configured model provider; select the model with the standard
OpenClaw model ref. Explicit non-OpenAI providers remain explicit. Prepared
route compatibility and subscription/API-key account checks still apply.

Owned local stdio processes use the [agent Git maintenance defaults](/concepts/managed-worktrees). The client acquisition owner applies these defaults before choosing a shared process, including catalog, resume, fork, and turn requests, so those paths do not start competing writers merely because one prepared Git settings first. OpenClaw preserves unrelated native Git parameters and shell-environment policy. Inherited Git parameters stay in the private process environment rather than being copied into native thread configuration. Clearing them removes the inherited values while retaining the host's maintenance defaults. External app-server peers and remote execution retain their own environment policy.

If a deployment needs additional environment isolation, add those
variables to `appServer.clearEnv`:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: {
          appServer: {
            clearEnv: ["CODEX_API_KEY", "OPENAI_API_KEY"],
          },
        },
      },
    },
  },
}
```

`appServer.clearEnv` only affects the spawned Codex app-server child
process. OpenClaw removes `CODEX_HOME` and `HOME` from this list during
local launch normalization: `CODEX_HOME` stays pointed at the selected
agent or user scope, and `HOME` stays inherited so subprocesses can use
normal user-home state.

Verified local setup turns also attest the selected Codex launcher and package.
Inherited `NODE_OPTIONS` may contain bounded resource, warning, DNS result order,
network-family autoselection, environment-proxy, and CA-source options because
those settings cannot preload code or change module resolution. For example,
`--dns-result-order=ipv4first --no-network-family-autoselection` is allowed.
Malformed or unknown options and code-loading options such as `--require` or
`--import` are rejected. If an inherited option is not needed by Codex, remove
`NODE_OPTIONS` with `appServer.clearEnv`.

## Local testing env overrides

- `OPENCLAW_CODEX_APP_SERVER_BIN` bypasses the managed binary when
  `appServer.command` is unset.
- `OPENCLAW_CODEX_APP_SERVER_ARGS` accepts a quoted argument string; see
  [argument parsing](/plugins/codex-harness-reference#app-server-transport).
- `OPENCLAW_CODEX_APP_SERVER_MODE=yolo|guardian`
- `OPENCLAW_CODEX_APP_SERVER_APPROVAL_POLICY`
- `OPENCLAW_CODEX_APP_SERVER_SANDBOX`

`OPENCLAW_CODEX_APP_SERVER_GUARDIAN=1` was removed in 2026.4.22. Use
`plugins.entries.codex.config.appServer.mode: "guardian"` instead, or
`OPENCLAW_CODEX_APP_SERVER_MODE=guardian` for one-off local testing. Config
is preferred for repeatable deployments because it keeps the plugin
behavior in the same reviewed file as the rest of the Codex harness setup.
