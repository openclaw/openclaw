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

The Gateway watches `~/.openclaw/openclaw.json` and its `$include` files, and applies valid changes automatically. Most settings do not need a manual restart.

- **File edits** are validated first. An invalid edit leaves the last good runtime active and your file unchanged. An edit that raises no file event is found by a check every five minutes.
- **Writes through the Gateway** apply directly, without waiting for the file watcher. See [Strict validation](/gateway/configuration#strict-validation) for the rules on every write.
- **Running work** finishes under the configuration it started with; edits apply to the next turn. Stop, cancellation, revoked access, and agent deletion still end it. Work that is queued but not started is admitted again when routing, sharing, storage, tool, or model policy changes.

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

[`openclaw doctor --fix`](/cli/doctor) maps the retired `hot` and `restart` modes to `hybrid`.

### When a change does not apply

| What you see                                                                                                               | What to do                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config reload skipped (invalid config)` or `Invalid config`                                                               | Run `openclaw config validate`, then `openclaw doctor --fix`. See [Gateway troubleshooting](/gateway/troubleshooting#gateway-rejected-invalid-config).                                             |
| A config, `agents.create`, `agents.update`, or `agents.delete` request returns `UNAVAILABLE`                               | The change was saved but could not be applied, including when reload is `off`. Run `config.get` before retrying. If a file edit left the config missing or invalid, repair the file, then reapply. |
| A waiting write reports `superseded`                                                                                       | A file edit overwrote its values. Run `config.get` before reapplying.                                                                                                                              |
| `config.get` reports an `appliedConfigHash` that differs from the saved revision, or the Control UI shows unapplied config | A reload is waiting for running plugin work and retries when it finishes. Run `openclaw plugins reload <id> --wait` to watch it, or restart the Gateway to apply everything.                       |
| A restart failed to start                                                                                                  | It stays pending without an automatic retry. Correct the logged problem, then reapply the config or restart manually.                                                                              |
| The new workspace is rejected with an `openclaw doctor --fix` hint                                                         | It has retired setup state. Stop the Gateway, save the intended workspace path if the write was rejected, run [`openclaw doctor --fix`](/cli/doctor), and restart.                                 |
| A warning names a plugin service that did not stop                                                                         | The Gateway keeps serving. Once cleanup settles, run `openclaw plugins reload <id>`.                                                                                                               |
| [`/ready`](/gateway/health#http-probes) reports `plugin-reload`                                                            | Plugin recovery failed. Retry `openclaw plugins reload <id>` when outstanding work settles, or restart the Gateway.                                                                                |
| Messages were dead-lettered during a failed reload                                                                         | Resubmit them through [Channels](/cli/channels#inbound-dead-letters).                                                                                                                              |

If the state database is busy, the Gateway keeps the previous runtime active and retries for several seconds before reporting a failure in its log.

### What hot-applies vs what needs a restart

Each changed path has one of three outcomes:

- **Gateway restart (`restart`)**: restart the Gateway process. In `hybrid` mode this is automatic.
- **Hot reload (`hot`)**: apply the change while the Gateway keeps running. This can restart the owning subsystem, such as a channel or cron.
- **No reload action (`none`)**: the new value is used the next time it is read.

The longest matching config prefix decides. Plugin rules apply only while that plugin is loaded, and a path that matches no rule defaults to a restart.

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

Changes to `gateway.reload` and `gateway.remote` don't trigger a restart either. An explicit `--port` or `OPENCLAW_GATEWAY_PORT` takes precedence over a changed `gateway.port`.

### Channels and messages

- Channel plugins declare which settings restart the channel (`reload.configPrefixes`) and which need no action (`reload.noopPrefixes`). For example, `channels.whatsapp.enabled` restarts WhatsApp, while `channels.whatsapp.replyToMode` does not.
- Changes to `channels.defaults`, `channels.modelByChannel`, `commands`, `accessGroups`, `tts`, `surfaces`, `acp.stream`, `diagnostics.flags`, and `agents.defaults.mediaMaxMb` refresh loaded channels. Discord reads `channels.modelByChannel` for each turn and does not reconnect.
- [Inbound debounce settings](/concepts/messages#inbound-debouncing) apply to the next inbound message. `messages.ackReactionScope` applies to later turns without reconnecting Discord, Matrix, Signal, Slack, Telegram, or WhatsApp.
- Manually stopped accounts stay stopped until you start them.
- While a channel or plugin reloads, its webhook routes return `503` with `Retry-After: 1`. Senders must retry.

### Models, agents, and sessions

- `agents.defaults.models`, agent model selection and fallbacks, and `models.providers` apply to the next turn. With Memory Core selected, provider changes also reload its index service; existing indexes remain on disk.
- After a connection failure, a running turn with a directly configured provider can retry with your updated endpoint, credentials, and headers. Auth-profile, native-runtime, and managed local-service connections need a new turn.
- Changing `agents.defaults.workspace` applies to new runs. An agent's own `workspace` takes precedence.
- Sandbox tool lists under `agents.entries.<id>.tools.sandbox` apply without restarting plugin services.
- Changing `session.store` does not migrate conversations. Queued notifications for the old store end as `store-replaced`, and pending child results need explicit recovery.

### Plugins

- Edits under `plugins.entries.<id>` replace the affected plugin by default. A plugin's own policy can keep the instance or require a restart. A change that needs a plugin not yet loaded, such as a new web search provider, loads it for the next turn.
- Install, update, enable, disable, and uninstall apply without a Gateway restart, even when reload is `off`.
- Source or manifest edits need `openclaw plugins reload <id>`. Changing an agent workspace does not refresh plugin discovery. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect) and [Plugin metadata snapshots](/plugins/architecture#plugin-metadata-snapshot-and-lookup-table).
- Waiting requests pause during a reload and then continue; do not resend them. If a replacement fails, the Gateway restores the previous version, and restarts itself if it cannot.
- If a hook change fails to load, the previous handlers stay active. Reload does not replay `gateway:startup`.

### Control UI and terminal

- These `gateway.controlUi` settings apply live: `enabled`, `environment`, `github`, `sessionObserver`, `embedSandbox`, `allowExternalEmbedUrls`, `experimental.customPlugins`, `experimental.templates`, `experimental.composerPredictions`, `automaticallyFetchFavicons`, `allowedOrigins`, and `dangerouslyAllowHostHeaderOriginFallback`. Serving paths still need a restart.
- Reload open pages to pick up display settings, or to clear JavaScript from a disabled custom plugin.
- Browser connections from an origin you remove are closed, and their accepted runs and delegated work are revoked.
- Disabling the Control UI stops serving its pages; Gateway connections and runs continue. After re-enabling, requests return `503` until assets are ready.
- Disabling terminals closes all sessions. A new shell applies to new terminals only. A new detached timeout counts from each terminal's original disconnect time, so expired sessions close immediately.

### Browser, desktop, and cloud workers

- The browser default profile applies to the next request. Launch settings replace managed browsers at their next use; externally attached browsers stay running.
- Changing browser enablement, evaluation, or SSRF policy cancels pending operations and closes browsers that OpenClaw started. Their managed tabs are not kept.
- Disabling a desktop source closes its views. Existing VNC services and cloud workers keep running. Changing `managed`, `port`, or `passwordFile` replaces the host source at its next use.
- Cloud worker profile changes, including `settings.desktop`, apply to newly provisioned workers. Reserve counts and idle suspension use the current config.

### Gateway access and credentials

- Role, proxy trust, identity scope, Tailscale, and trusted-proxy changes apply live. Clients may have to reconnect, but accepted work continues when its owner's grant is unchanged.
- Narrowing a role or identity grant disconnects the affected people and revokes their running and delegated work. Restoring the grant does not revive it. Removing an identity from the proxy allowlist or disabling its sign-in method does the same.
- Rotating `gateway.auth.token` or `gateway.auth.password` applies live only when the auth mode stays the same. For SecretRef credentials, set `gateway.auth.mode` explicitly. Clients using the old secret must reconnect, work admitted with it is revoked, and browser device tokens derived from it are revoked. Independently paired devices stay connected.
- Auth mode and listener changes restart the Gateway.
- Rate-limit changes keep recorded failures and lockouts, so a lower limit can lock a client immediately. Removing `gateway.auth.rateLimit` restores the defaults.
- The Gateway accepts its secret as either a token or a password from clients; `gateway.auth.mode` decides which config value is used. Local onboarding generates a secret by default (`gateway.auth.mode: "token"`). To choose your own, use `openclaw onboard --gateway-password <value>` or `--gateway-auth password`. Remote onboarding stores it as `gateway.remote.token`. See [Onboard](/cli/onboard).
- Replaced TLS certificate files are picked up without a restart; TLS settings and paths need one. See [Gateway TLS](/gateway/config-gateway#gateway-tls).

### Nodes and discovery

- Node command policy applies immediately. Revoking a command cancels its running invocations; revoking desktop streaming closes its viewers. Reload never grants an unapproved command.
- Changes to `gateway.nodes.pairing` also apply to pending automatic approvals. Paired devices remain paired.
- Changing `discovery.mdns.mode` from `full` to `minimal` removes extra TXT hints. `off` stops LAN advertisements but keeps configured wide-area discovery. The Bonjour plugin must already be enabled, and environment overrides still apply.

### Diagnostics, updates, and other settings

- `diagnostics.enabled` applies live. With `diagnostics-otel` loaded, `diagnostics.otel` restarts only its exporter.
- Audit settings (`logging.audit.enabled`, `messages`, and `executionIdentity`) apply to later events. Enabling them does not reconstruct earlier ones.
- Update and telemetry settings apply at the next scheduled check and never force an update. An update already being applied continues.
- Approval expiry affects new grants. Attachment retention applies at the next cleanup, including to files already older than the new limit.
- ACP settings apply to later turns, and worktree acceleration to the next worktree.
- Disabling meeting transcripts stops capture without ending the meetings. Unchanged captures keep running when you edit sources.

### Reload planning

When you edit a file referenced through `$include`, OpenClaw plans the reload from your source layout, not the merged result, so a section in its own file, such as `plugins: { $include: "./plugins.json5" }`, behaves the same. Reload stops if the source layout is ambiguous. `CHOKIDAR_INTERVAL` overrides the polling interval where file polling is used.
