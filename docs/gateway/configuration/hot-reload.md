---
summary: "How the Gateway applies config snapshots, which changes hot-apply, and which need a restart"
title: "Config hot reload"
sidebarTitle: "Config hot reload"
read_when:
  - A config edit did not take effect and you need to know why
  - Deciding between hybrid and off reload modes
  - Checking whether a specific key hot-applies or forces a restart
---

## Config hot reload

The Gateway applies revisioned config snapshots automatically. Most settings do
not need a manual restart. `~/.openclaw/openclaw.json` remains the config source,
including JSON5, `$include`, and environment substitutions.

Startup waits for the config watcher's initial reconciliation, queued file-stability
checks, and any resulting reload attempt before completing. Initial config
publication cannot race the first request after startup.
Plugin lifecycle requests such as `plugins.reload` that arrive while startup is
still settling wait only for that initial reconciliation, then apply the current
config, including an edit the watcher had queued. Startup completes after them.
Credential refreshes that leave the effective config unchanged preserve pending
work instead of invalidating its config snapshot.

Writes made through the running Gateway publish their committed snapshot
directly to the reload owner. They do not wait for a file-watcher event or its
debounce window. Runtime consumers keep reading the last successfully applied
snapshot until the replacement transaction commits. The log records the
accepted source revision and whether it came from a Gateway write or a file edit.
Later hot-reloadable writes do not erase a committed restart requirement while
its application is pending.

If restart preparation or signal delivery fails, the Gateway logs the failure
and leaves the restart pending without retrying automatically. Correct the
reported problem, then reapply the config or restart the Gateway manually.

UI preferences remain in `ui.prefs`. Changing them preserves prepared model
catalogs, provider authentication, and plugin registrations. Display changes
still publish the updated config to consumers that read those settings.

Presentation and browser settings preserve prepared model catalogs and session
snapshots. Connected Control UI conversations keep their model, membership,
process, and session details when `ui`, `browser`, logging, diagnostics, telemetry,
or update settings change. Config editors still receive the saved revision.
Model, provider, authentication, and agent-model settings retain their invalidation.
Settings with unknown reader dependencies conservatively refresh derived views.

The `agents.create`, `agents.update`, and `agents.delete` Gateway methods wait
for runtime application before reporting success. A successful response lets
clients immediately create sessions or read the updated agent roster. If the
config was saved but could not be applied, including when reload is `off`, the
method returns `UNAVAILABLE` with recovery guidance instead of reporting the
agent change as ready. Inspect `config.get` before retrying a saved mutation.
An active config application finishes before the next queued config. When a newer
config preserves a pending or unfinished Gateway write's changes, that write waits
for the newer config to apply. A superseding edit that overwrites an unapplied
change still reports that earlier write as unconfirmed.

Agent-only edits retain session admission and active runtimes for unchanged agents.
Changing `agents.defaults.workspace` applies to new runs; an agent's explicit
`workspace` still takes precedence.
Creation prepares the new agent's runtime database before publishing its config entry.
Overlapping creation and deletion preserve unchanged agents' prepared model generations
and session creation. Registry discovery follows completed roster publications;
removing an agent still revokes access to that agent's stores.
Concurrent writers release each completed reload's lifecycle lease through the shared
writer queue, so a busy database does not leave later reloads waiting for lease expiry.
A database-open refusal for a deleting agent leaves other agents' admitted work usable.
Heartbeat monitor reconciliation that schedules its own retry does not require a
Gateway restart. Hot reload logs a warning and continues while cron retries after
30 seconds, including when startup is still settling. Monitors deferred by an
agent's deletion are restored by that retry if deletion rolls back.
Overlapping agent edits can supersede an earlier model-runtime refresh. If that
refresh fails, the newer config retries the unfinished preparation without
requiring a Gateway restart, including when the newer edit does not change models.
If that successor is invalid or fails preparation, the affected model owners can stay
unavailable until a valid config is applied. Correct the rejected config and reapply
it; even an unchanged valid config completes the pending model preparation.

If a busy state store temporarily refuses the reload's lifecycle lease, the
Gateway keeps the change pending and retries automatically with increasing backoff,
up to one final attempt after the five-second backoff. The previous runtime stays
active until the change applies. Exhausted retries or a non-retryable admission
failure return `UNAVAILABLE` to waiting config mutations; a later config observation
can retry the saved change. Shutdown cancels retries and settles waiting mutations.
Reload failures remain visible in the Gateway log.

If an automatic plugin reload times out on admitted work and successfully rolls
back, the Gateway records a deferred reload and keeps the last-good runtime.
It retries the replacement automatically once that plugin's work and cleanup
finish; no additional config edit is needed. Waiting config mutations still
return `UNAVAILABLE` after the bounded attempt: keeping their receipt open could
prevent the writing turn itself from finishing. Run `config.get` to confirm the
active revision after the work settles. A later config edit also
retries the full unapplied plugin change through the normal reload transaction.
Another admitted-work timeout defers again; other failures remain errors.
A new attempt replaces any earlier idle retry; if it fails for
another reason, make a new edit or use the manual reload command below after
fixing the error. Unapplied plugin settings cannot publish through an unrelated
hot update. A later edit confined to `logging`, `talk`, `tui`, `ui`, or config
metadata can take effect while the original transaction waits, provided those
sections have no pending changes and the edit requires no reload actions. For
example, a new `talk.transcription.provider` takes effect in `talk.catalog`
without publishing the pending plugin settings. Settings saved together with
the plugin change still apply together.
While edits are pending, `config.get` reports an
`appliedConfigHash` that differs from the saved revision, which the Control UI
shows as unapplied config. `openclaw plugins reload <id> --wait` also lets you
watch a timed-out replacement finish. A Gateway restart applies the saved config
in full.

Direct file edits are treated as untrusted until they validate. The source's file adapter waits
for editor temp-write/rename churn to settle, reads the final file, and rejects
invalid external edits without rewriting `openclaw.json`. OpenClaw-owned config
writes use the same schema gate before writing (see [Strict validation](/gateway/configuration#strict-validation)
for the clobber/rollback rules that apply to every write).
Diagnostics for rejected edits reuse the running Gateway's plugin metadata
without rebuilding the plugin inventory.

The adapter also watches included files and follows editor rename-replace writes.
Native file events trigger the usual reload debounce. A background reconciliation
runs every five minutes to recover missed events, so an edit with no native event
can take up to five minutes to be detected. Polling and automatic polling fallback
keep their existing intervals, including `CHOKIDAR_INTERVAL` overrides.
All reload consumers share the snapshot for each observation; a filesystem echo
of a Gateway write keeps that write's application receipt and restart intent.
A write publication also reconciles file edits already observed during its
finalization, so it cannot discard a pending external change.
Invalid edits leave the last good runtime active. Restart reads the same config
files through the normal startup validation and recovery path; source revision
numbers are local to the running Gateway.

If an external edit leaves the config missing or invalid during a Gateway write's
final reread, a `config.patch` or `config.apply` waiting for runtime application
returns `UNAVAILABLE` with the committed config details. It does not wait for
another file event. Repair the file, run `config.get`, then reapply the intended
config. The Gateway does not overwrite the external edit.

When the Gateway applies a valid external edit picked up by that final reread,
a waiting write whose saved values were overwritten reports `superseded`
instead of success. An unrelated edit that preserves the saved values can still
complete successfully. Run `config.get` before reapplying.

If you see `config reload skipped (invalid config)` or startup reports `Invalid
config`, inspect the config, run `openclaw config validate`, then run `openclaw
doctor --fix` for repair. See [Gateway troubleshooting](/gateway/troubleshooting#gateway-rejected-invalid-config)
for the checklist.

A live change that selects a workspace with retired setup state is also rejected,
with an `openclaw doctor --fix` hint. The Gateway keeps its last-good runtime.
Gateway-managed writes, including `config.set`, reject the candidate before
persistence; hand edits and writes from a separate CLI process can remain on disk
even though the watcher refuses to activate them. Stop the Gateway and, if the
write was rejected before persistence, save the intended workspace path while
it is stopped. Then run [`openclaw doctor --fix`](/cli/doctor) and restart.
Reload never migrates workspace state.

### Reload modes

| Mode                   | Behavior                                                                                                                                |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **`hybrid`** (default) | Applies hot-reloadable settings. Automatically restarts when required.                                                                  |
| **`off`**              | Keeps watching and validating config. Passive runtime changes wait for a manual restart; explicit plugin lifecycle actions still apply. |

```json5
{
  gateway: {
    reload: { mode: "hybrid" },
  },
}
```

The earlier `hot` and `restart` modes are retired; [`openclaw doctor --fix`](/cli/doctor) maps both to `hybrid`. Reload debounce is no longer configurable and runs behind a built-in default.

### What hot-applies vs what needs a restart

Reload planning classifies each changed path as one of three outcomes:

- **Gateway restart (`restart`)**: restart the Gateway process.
- **Hot reload (`hot`)**: apply the change while keeping the Gateway process
  running. This can include restarting the owning subsystem, such as a channel,
  or cron.
- **No reload action (`none`)**: update the runtime config snapshot without
  scheduling a reload action for that path. Consumers that read the current
  config can observe the new value on a later read.

In `hybrid` mode, Gateway restarts happen automatically when required. Changes to
`gateway.port` also take effect when an unmanaged Gateway restarts in-process.
An explicit `--port` or launch-time `OPENCLAW_GATEWAY_PORT` still takes precedence
over the configured port.

The longest matching config prefix determines the outcome. Rules supplied by a plugin apply
only while that plugin is loaded; a path that matches no rule defaults to a
Gateway restart.

`env.vars.*` has no hot-reload rule, so changing it requires a Gateway restart.
With the default `hybrid` mode, the Gateway handles that restart automatically;
the new value is not guaranteed to reach consumers in the current process.
For a Gateway `config.patch` or `config.apply` response,
`sentinel.payload.stats.requiresRestart: true` reports this requirement, not a
completed restart or an instruction to schedule another one. In `hybrid` mode
the response can omit `restart` because the reload owner handles the restart
after the write. Check the restart logs or a new connection's
`hello-ok.server.bootId` to confirm the new Gateway generation.

By default, changing `agents.defaults.mediaMaxMb` restarts channel runtimes so their inherited
attachment limits take effect together. Automatic reloads preserve manually
stopped accounts; use an explicit channel start to resume those accounts.

Model runtime selection keeps your authored settings separate from catalog defaults.
Hot reload and secrets reload preserve that distinction: catalog compatibility
metadata does not become a custom request override that switches a native runtime
back to OpenClaw.
Changes to `agents.defaults.models`, agent model selection and fallbacks, and
`models.providers` hot-apply without draining the Codex plugin. Changing Codex's
own plugin settings still follows its plugin reload policy.
Overlapping model or credential changes use the newer write's runtime application;
superseding an earlier publication does not itself require a Gateway restart.

Auth-profile edits refresh credential facts without replacing unchanged plugin
instances.

Every hot reload recomputes which plugins the Gateway startup plan loads for the
new config. When that set changes, for example after selecting a web search
provider whose plugin was enabled but not loaded, the reload replaces plugins and
the next agent turn uses the new provider without a restart.

Configuration edits apply to the next turn. A session event that has started
(a hook, model request, or delivery may have performed work), including a
subagent turn or a scheduled run, finishes under the configuration it started
with. Stop, cancellation, revoked source authority, and agent deletion still end
it.

Before execution starts, a session event compares the configuration it was
admitted under with the current publication. Logging, diagnostics, UI
preferences, telemetry, update settings, session maintenance (including
cold-storage enablement), and plugin changes never refuse it. Session routing,
storage location, sharing, communication, and tool or model policy changes do.
The session-event owner then re-admits the same occurrence under current policy,
with at most two retries.

Each event compares only the configuration its own agent uses: shared settings,
agent defaults, and that agent's entry. Adding or editing another agent leaves
the event alone. Scheduled events compare only the channels on their route, and
narrow auth, model-provider, and MCP changes to their selected model; other
session events treat any such change as relevant.

Session detail and process-list reads that encounter a retired model-catalog
callback refresh their catalog binding once before preparing the response.
If the replacement is unavailable, the read reports a session-read error.

After a transient connection failure, an in-flight turn using a directly configured
provider can retry with an endpoint whose hot reload has completed. It keeps the same
model, permissions, prompt, conversation history, and model limits while resolving
credentials, headers, and request settings from the updated provider config.
Removing a key also takes effect when the updated local provider requires no authentication.
Auth-profile, native-runtime, dynamically prepared, and managed local-service
transports keep their admitted settings; start a new turn after changing those.
Caller request overrides also retain their selected transport.

Agent sandbox tool allow/deny lists under `agents.entries.<id>.tools.sandbox`
hot-apply without restarting plugin services. Workboard reads live session facts;
File Transfer reloads only for workspace inputs.

If a service stop times out during config hot reload, that service remains owned
and degraded while the Gateway keeps serving. Healthy services can finish their
reloads. The warning names the plugin and service; plugin health includes its service
failure. Once cleanup settles, retry `openclaw plugins reload <id>` to recover the
affected plugin. A slow service cleanup does not schedule a Gateway restart.

If a failed replacement also cannot restore model/reply publication, the Gateway
requests its normal work-draining recovery restart, including for explicit
`plugins.reload`. The replacement still reports failure. Failed model-owner
recovery backs off while that restart prepares, preserving queued replies' retry
budget. Previously dead-lettered messages require manual resubmission through
[Channels](/cli/channels#inbound-dead-letters).

Channel transport edits, such as `channels.slack.streaming.mode`, retain prepared
session rows and model catalogs. Agent rosters, session policy, store topology,
configured model references, and channel activation still invalidate their affected
facts. When model or provider authentication inputs change, catalog requests wait
for the replacement publication instead of reporting that startup is incomplete.

Changing `session.store` does not migrate conversations. Queued notifications
bound to the previous physical store end with a recorded `store-replaced` outcome.
Pending child-result delivery is suspended while the result and completed task
remain available for explicit recovery; selecting the old store again does not
automatically re-arm that delivery.
Replacement and in-process restart that keep the same store preserve queued
notification handoff.

| Category                  | Fields                                                                                                                                                                                                                                                             | Gateway restart needed?                                                                        |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| Channels                  | `channels.*`, `web` (WhatsApp)                                                                                                                                                                                                                                     | Depends on setting and loaded plugin                                                           |
| Agent & models            | `agents`, `models`, `auth.order`, `auth.profiles`, `broadcast`, `worktreeRoot`, `worktreeAcceleration`                                                                                                                                                             | No                                                                                             |
| Environment variables     | `env.vars.*` (and flat `env.<KEY>`), except `OPENCLAW_*` runtime flags and process-selector keys (`HOME`, `XDG_CONFIG_HOME`, etc.)                                                                                                                                 | No (re-resolves secrets and provider auth)                                                     |
| Automation                | `hooks`, `cron`                                                                                                                                                                                                                                                    | No (reloads the owning subsystem)                                                              |
| Sessions & messages       | `session`, `messages`                                                                                                                                                                                                                                              | No                                                                                             |
| Tools & media             | `tools`, `skills`, `mcp` except Apps listener settings, `audio`, `talk`, `tts`, `memory.citations`, `attachments.ttlHours`                                                                                                                                         | No                                                                                             |
| Plugin config             | `plugins.entries.*`, `plugins.allow`, `plugins.deny`, `plugins.enabled`, `plugins.slots`, `plugins.load`, legacy `plugins.installs`                                                                                                                                | No (reloads plugin runtime by default)                                                         |
| UI & misc                 | `ui`, `logging`, `identity`, `bindings`, `surfaces`                                                                                                                                                                                                                | No                                                                                             |
| Approval & install policy | `approvals.exec`, `approvals.plugin`, `security.installPolicy`, `security.audit.suppressions`                                                                                                                                                                      | No (subsequent operations)                                                                     |
| Diagnostics & ACP         | `diagnostics.flags`, `diagnostics.cacheTrace.enabled`, `acp`                                                                                                                                                                                                       | No (subsequent operations)                                                                     |
| Updates & telemetry       | `update.checkOnStart`, `update.channel`, `update.auto.enabled`, `telemetry.enabled`, `telemetry.consentedAt`                                                                                                                                                       | No (next check)                                                                                |
| Hosted URLs               | `gateway.publicOrigin`, `mcp.apps.sandboxOrigin`                                                                                                                                                                                                                   | No (new URLs, hosted apps, and inherited browser-origin policy; disallowed browsers reconnect) |
| Gateway HTTP APIs         | `gateway.http.endpoints`, `gateway.http.securityHeaders.strictTransportSecurity`                                                                                                                                                                                   | No (next request)                                                                              |
| Gateway tools & nodes     | `gateway.tools`, `gateway.nodes.browser`, `gateway.nodes.pairing`, `gateway.nodes.commands`, `gateway.nodes.pluginTools.enabled`, `gateway.nodes.allowSkills`                                                                                                      | No                                                                                             |
| Gateway client features   | `gateway.cliAgents`, selected `gateway.controlUi` settings below                                                                                                                                                                                                   | No                                                                                             |
| Gateway push              | `gateway.push.apns.relay`                                                                                                                                                                                                                                          | No (next push)                                                                                 |
| Gateway terminal          | `gateway.terminal`                                                                                                                                                                                                                                                 | No                                                                                             |
| Desktop and Cloud Workers | `desktop.host`, `cloudWorkers`                                                                                                                                                                                                                                     | No (reconciles the owning service)                                                             |
| Gateway credentials       | `gateway.auth.token`, `gateway.auth.password`, with the same effective auth mode                                                                                                                                                                                   | No (old shared-auth clients reconnect)                                                         |
| Gateway access policy     | `gateway.roles`, `gateway.trustedProxies`, `gateway.allowRealIpFallback`, `gateway.auth.allowTailscale`, `gateway.auth.identityScopes`, `gateway.auth.trustedProxy`                                                                                                | No (clients reconnect with current authority)                                                  |
| Meeting capture           | `transcripts.enabled`, `transcripts.autoStart`                                                                                                                                                                                                                     | No (reconciles capture writers)                                                                |
| Gateway auth limits       | `gateway.auth.rateLimit`                                                                                                                                                                                                                                           | No (retains limiter state)                                                                     |
| Discovery visibility      | `discovery.mdns.mode`                                                                                                                                                                                                                                              | No (replaces discovery advertisements)                                                         |
| Browser defaults          | `browser.profiles`, `browser.defaultProfile`, `browser.headless`, `browser.executablePath`, `browser.attachOnly`, `browser.cdpUrl`, `browser.noSandbox`, `browser.extraArgs`, `browser.snapshotDefaults`, `browser.tabCleanup`, `browser.allowSystemProfileImport` | No                                                                                             |
| Browser control policy    | `browser.enabled`, `browser.evaluateEnabled`, `browser.ssrfPolicy`, `browser.extensionRelay.allowLegacyAuth`                                                                                                                                                       | No (replaces Browser control service)                                                          |
| Gateway server            | Other `gateway.*` settings (port, bind, auth mode, tailscale, TLS)                                                                                                                                                                                                 | **Yes**                                                                                        |
| Infrastructure            | `env.shellEnv`, `OPENCLAW_*` and process-selector `env.vars.*` keys, other `discovery` and `browser` settings, MCP Apps listener settings, `secrets.egressProxy`                                                                                                   | **Yes**                                                                                        |

Channel plugins declare which settings restart their channel
(`reload.configPrefixes`) and which need no reload action (`reload.noopPrefixes`).
For example, with WhatsApp loaded, `channels.whatsapp.enabled` restarts the
WhatsApp channel, while `channels.whatsapp.replyToMode` matches its broader
no-action prefix.

Changes to `channels.defaults`, `channels.modelByChannel`, `commands`,
`accessGroups`, `tts`, `surfaces`, `acp.stream`, and `diagnostics.flags` refresh
loaded channel runtimes that capture those policies. Discord reads `channels.modelByChannel`
for each new turn, so changing only those mappings does not reconnect Discord.
Manually stopped accounts stay stopped, and the Gateway keeps running.

[Inbound debounce settings](/concepts/messages#inbound-debouncing) apply at the
next inbound admission without reconnecting supported channels.
`messages.ackReactionScope` applies to subsequent turns without reconnecting
Discord, Matrix, Signal, Slack, Telegram, or WhatsApp. Other channel plugins
refresh unless they declare that they read the policy live. Per-channel and
per-account overrides still take precedence; admitted turns retain their policy.

`diagnostics.enabled` updates diagnostic dispatch and its diagnostic heartbeat live.
With `diagnostics-otel` loaded, `diagnostics.otel` restarts only its exporter service,
flushing the old generation before starting the new one. Externally preloaded
OpenTelemetry providers retain their transport and shutdown ownership.

Audit collection (`logging.audit.enabled`, `messages`, and `executionIdentity`)
applies to subsequent events and admissions. Disabling collection drains already
accepted writes; enabling it does not reconstruct earlier events or add identity
to runs already admitted without one. Existing retention policy is unchanged.

When Memory Core is selected, changes to `models.providers` reload its index
service. Cached memory managers close before replacements use the new provider
configuration, so correcting an embedding endpoint or credential does not require
a Gateway restart. Existing indexes remain on disk.

Operation settings apply at their next use; they do not restart in-flight runs
or recreate provisioned workers. Approval expiry changes affect newly issued
grants. Attachment retention changes apply on the next cleanup sweep, including
files already older than the new limit.

Update and telemetry settings apply at the next scheduled check. A pending
automatic-update countdown rechecks enablement and channel selection before
starting; an update already applying keeps its admitted target. Changing these
settings does not force an update. Telemetry consent is read again before the
next update-check request.

Internal-hook changes prepare a complete replacement before publishing it. A
load failure keeps the previous handlers; events already running finish with
their original handlers. Workspace changes reload directory hooks from the
newly selected workspace. Reload does not replay `gateway:startup`.

Under `gateway.controlUi`, the `enabled`, `environment`, `github`,
`sessionObserver`, `embedSandbox`, `allowExternalEmbedUrls`, `experimental.customPlugins`,
`experimental.templates`, and
`automaticallyFetchFavicons` settings hot-apply. Reload open Control UI pages to
pick up the environment label, CLI agent picker, embed preferences, and favicon
display preference; the Gateway process keeps running. `allowedOrigins` and
`dangerouslyAllowHostHeaderOriginFallback` also hot-apply: pending handshakes
recheck the new policy, and browser connections it no longer allows close.
Removing an admitted browser origin also revokes its accepted runs and delegated
work, even after the connection has closed; removing an unrelated origin does not.
Disabling the Control UI stops serving dashboard pages and assets and cancels
pending asset preparation. Existing Gateway connections and agent runs continue.
Re-enabling prepares missing dashboard assets in the background; requests return
`503` until they are ready. Control UI serving paths still require a Gateway restart.

Custom plugin UI changes refresh plugin views in connected Control UI pages.
Disabling it removes custom views and prevents new custom native UI loads;
reload browser tabs to clear plugin JavaScript that already ran. Bundled plugin
views and backend plugin operations remain available.

Host Desktop and Cloud Worker Desktop switches update connected desktop pickers
without a Gateway restart. Host connection changes (`managed`, `port`, and
`passwordFile`) retire existing observations and computer holds before the next
use creates the replacement source. Disabling a source closes its desktop observations.
Existing system VNC services and cloud workers remain running. Re-enabling
restores the configured host source or existing desktop-capable workers.
Cloud worker profile provisioning remains separate: `settings.desktop` affects
newly provisioned workers.

Cloud Worker profile changes apply to newly provisioned workers. Running workers
retain their admitted provisioning settings. Reserve counts and idle-suspension
policy reconcile against the current config; changing a timeout cancels an
outdated queued suspension. Repository profile defaults apply to future placement.

ACP enablement, dispatch, default agents, allowed agents, and backend policies
apply to subsequent admissions and turns. Existing runtime handles survive
unrelated config changes; backend failover retains its configured recovery
behavior. Worktree acceleration applies to the next allocation or restoration.

Meeting capture changes reconcile through the transcript owner. Added sources
start, removed or changed sources drain, and unchanged captures keep running.
Title edits apply to future captures and preserve existing transcript titles.
Disabling transcript storage stops capture writers without ending their meetings.

Role definitions, proxy trust, identity scopes, Tailscale authentication, and
trusted-proxy policies apply live. Transport policy changes can require a new
handshake without cancelling accepted runs. Proxy headers, OIDC mapping, device
auto-approval, and proxy-address changes fence connections but preserve accepted
work when the owner's grant is unchanged. This includes a requested initial turn
after `sessions.create` commits its new session. Editing another login's identity scopes,
reordering the same scopes, or removing scopes already implied by another grant
keeps the connection and its accepted runs active. For example, `operator.admin`
already includes `operator.read`, so removing that redundant read scope does not reconnect clients.
Role scope edits recheck each connection and accepted run against its own granted
scopes. Editing another role, reordering equivalent scopes, or widening a role
keeps existing connections and runs active without granting them additional scopes.
A narrowing disconnects and stops only affected sources; restoring the role does
not revive revoked work. Session, agent, sandbox, and access-plugin restrictions
continue to apply through the role authority.
Changing the owner's identity-scope grant, removing that identity from the proxy
allowlist, or disabling its authentication method revokes retained and delegated
work, even if the grant is restored afterward. Shared-secret rotation also revokes
work admitted with the old credential. Role restrictions remain enforced by each
run's authority. Accepted policy writes can finish their response; subsequent
requests must reauthenticate under the current transport policy.
Changing authentication mode or listener topology still requires a Gateway restart.

Node command policy updates connected nodes immediately. Disabling node-published
tools or skills withdraws them; re-enabling restores the last publication within
the node's existing pairing approval. Reload never grants an unapproved command.
Revoking a command cancels its active invocations and rejects later input and
results. Revoking desktop streaming also closes its observer transports. Browser
node routing applies to subsequent operations. Node pairing policy
(`gateway.nodes.pairing`) also hot-applies: pending automatic approvals recheck
the current policy before granting access, including after SSH checks. Existing
paired devices remain paired. Terminal shell changes apply to newly opened
terminals; active terminals keep their original shell. Detached-session timeout
changes recalculate deadlines from each terminal's original disconnect time.
Already-expired sessions close immediately; attached terminals keep running.
Terminal enablement also hot-applies. Disabling terminals closes attached,
detached, and conversation-owned sessions and cancels pending opens. Re-enabling
allows fresh sessions; closed sessions do not return. Reload open Control UI
pages to pick up the terminal's content security policy.
An unrelated deferred restart does not delay a committed terminal enable or shell
change. A pending restart can still keep earlier terminal or sandbox restrictions
in force until that restart completes or its rejected changes are reverted.

Browser default-profile changes apply on the next request. Launch-setting
changes replace affected managed browser processes when next used; externally
attached browsers stay running. Browser enablement, evaluation, and SSRF policy
changes replace only the Browser control service: pending operations cancel and
owned Chrome processes close before the new policy applies. Attached and remote
browser processes stay open while OpenClaw disconnects its control sessions.
When enabled, Browser control starts again on demand; managed tabs from the
retired process are not kept. Changing extension relay legacy authentication replaces the owned relay generation;
externally managed relay daemons retain their own lifecycle and policy. Snapshot defaults apply to the next snapshot, and tab-cleanup settings
apply on the next sweep.

TLS certificate renewal watches the files at the running Gateway's accepted
certificate, key, and CA paths. Valid replacement material updates existing and
future HTTPS listeners, discovery, and pairing fingerprints without interrupting
connections. Incomplete or invalid replacements keep the previous material serving.
This includes any certificate in the served chain that has expired or whose
extended key usage does not permit TLS server authentication.
If the server certificate or an intermediate is not valid yet, the Gateway keeps
serving the current chain and rechecks the files when the entire replacement chain becomes valid.
Reload mode `off` pauses renewal; re-enabling checks changes made while paused.
TLS configuration and path changes still require a Gateway restart. Remote
certificate pins remain operator-controlled; see [Gateway TLS](/gateway/config-gateway#gateway-tls).

Authentication rate-limit changes retain recorded failures, earned lockout
deadlines, and pending loopback delays. New limits and loopback exemptions apply
to subsequent attempts; tightening the attempt limit can lock a client based on
its retained failures. Removing `gateway.auth.rateLimit` restores the defaults.
Browser-origin and node-reapproval budgets remain nonexempt.

Discovery mode changes replace the current advertisements without interrupting
Gateway connections. Switching from `full` to `minimal` removes extra TXT hints
from LAN advertisements and any configured wide-area DNS-SD zone. `off` stops
LAN advertisements while configured wide-area discovery remains enabled. The
Bonjour plugin must already be enabled, and environment overrides still apply.

The Gateway accepts its configured secret whether the client sends it as a token or a password; `gateway.auth.mode` still decides which config value is the secret.

Local onboarding generates a Gateway secret by default (`gateway.auth.mode: "token"`)
without asking you to choose an auth mechanism. Existing password-mode configs
are preserved. To choose your own password explicitly, use
`openclaw onboard --gateway-password <value>` or `--gateway-auth password`.
Remote onboarding asks for one Gateway secret and stores it as `gateway.remote.token`.
See [Onboard](/cli/onboard) for storage choices and connecting without a shared secret.

Token and password rotation hot-applies only when the effective auth mode stays
the same. Existing clients using the old shared credential must reconnect with
the new credential; independently paired device-token clients remain connected.
Browser device tokens derived from the old shared credential are revoked too.
For SecretRef credentials, set `gateway.auth.mode` explicitly to make rotation
eligible for hot reload. Auth-mode changes still restart the Gateway.

<Note>
Changing `gateway.reload` or `gateway.remote` also does **not** trigger a restart.
</Note>

Canvas enablement uses plugin hot reload. Current-protocol nodes whose hosted
capabilities change reconnect to receive fresh capability URLs; other current-protocol
nodes and operator connections stay open. Legacy nodes reconnect when hosted surface
descriptors change so their protocol limits are recalculated. Pending node handshakes
also recheck those capabilities before admission.

Ordinary runtime lookups use the cached plugin inventory and do not scan plugin
files. In hybrid mode, edits under
`plugins.entries.<id>` replace the affected instance by default and rerun registration
with its new config. Unchanged plugin instances retain their registration
snapshots. A plugin's narrower reload policy can retain an instance or require a restart.

Plugin config edits keep cached session rows when their model, harness, CLI backend,
and session-extension facts stay unchanged. Completed model catalog publications
refresh affected agents when those facts change; unrelated hook settings or
plugin enablement do not rebuild the entire session list.

Plugin install, update, enable, disable, uninstall, and metadata refresh apply
through the running Gateway's plugin lifecycle without a Gateway restart.
Explicit plugin actions also work when passive reload is `off`. Source or
manifest edits need `openclaw plugins reload <id>`. Changing an agent workspace
alone does not refresh plugin discovery; use an explicit metadata refresh. See
[Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect)
and [Plugin metadata snapshots](/plugins/architecture#plugin-metadata-snapshot-and-lookup-table).

Agent requests waiting to start pause while plugin hot reload drains the old
runtime. They continue with the replacement when it is ready, or with the
previous runtime after a successful rollback. You do not need to resend these
requests. Failed restoration or Gateway shutdown still reports a failure.
Already-admitted turns retain their runtime generation through nested model work.
Unrelated plugin-owned settings do not invalidate a prepared `chat.send`; session,
model, tool-policy, and core plugin admission-policy changes still recheck the
facts used for admission.
If a replacement fails before activation, rollback restores the previous configured
model context limits without waiting for model discovery.

If plugin replacement times out after stopping channels, the plugin lifecycle
owner retries the admitted-work drain for up to 60 seconds before restoring the
previous code and configuration with fresh registrations. It restarts channels
after successful restoration and preserves manual stops. Unfinished writes keep
their resource ownership; they are never discarded to force a replacement.
If recovery reaches its deadline or cleanup fails, the operation ends as failed
and releases channel reload pauses. Detailed [`/ready`](/gateway/health#http-probes)
reports `plugin-reload` with the affected plugins and recovery instructions.
Retry `openclaw plugins reload <id>` once the outstanding work settles, or restart
the Gateway. See [Plugin lifecycle](/plugins/architecture#plugin-metadata-snapshot-and-lookup-table)
for cleanup and ownership details.

During channel or plugin hot reload, Gateway-hosted channel webhook routes return
`503` with `Retry-After: 1` until replacement ingress registers. Senders must honor
retry responses; this does not acknowledge delivery. Disabled or removed accounts,
manual stops, and cancelled replacement lifetimes release those temporary routes.
When replacement ingress reports ready, old paths it did not reclaim are removed.

### Reload planning

When you edit a source file that is referenced through `$include`, OpenClaw plans
the reload from the source-authored layout, not the flattened in-memory view.
That keeps hot-reload decisions (hot-apply vs restart) predictable even when a
single top-level section lives in its own included file such as
`plugins: { $include: "./plugins.json5" }`. Reload planning stops if the
source layout is ambiguous.
