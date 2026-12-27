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

The Gateway watches `~/.openclaw/openclaw.json` and its `$include` files and automatically applies valid changes.

- An invalid edit is skipped. The running config stays in use.
- Running work finishes with the config it started with. The next turn uses the new config.
- Deleting an agent ends its running work right away. Reducing someone's access here does not; [lowering their role](/concepts/multi-user#lowering-someones-role) does.

### Reload modes

| Mode                   | Behavior                                                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **`hybrid`** (default) | Applies hot-reloadable settings. Automatically restarts when required.                                                           |
| **`off`**              | Validates config but waits for a manual restart to apply it. Plugin install, update, enable, disable, and uninstall still apply. |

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

### What hot-applies vs what needs a restart

Changes to `timeouts`, `gateway.callTimeoutMs`, and `gateway.agentWaitTimeoutMs` require a Gateway restart. Reload connected browser tabs to pick up new client defaults. Changes to `cron.jobTimeoutMs` and `cron.agentTurnTimeoutMs` apply to subsequent runs.

In `hybrid` mode, the Gateway restarts itself when one of these settings changes:

| Category            | Settings that restart the Gateway                                                                                                                                       |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gateway server      | `gateway.*` settings not listed below, such as port, bind, auth mode, Tailscale, TLS, and `gateway.portals`                                                             |
| Environment         | `env.shellEnv`, `OPENCLAW_*`, `OTEL_*`, `TELNYX_*`, `PLIVO_*`, `NGROK_*`, `TWILIO_*`, and process variables such as `HOME` and `XDG_CONFIG_HOME`                        |
| Channel credentials | Credentials in `env.vars.*` or `env.<KEY>` for a channel that is not loaded. A loaded channel restarts by itself.                                                       |
| Other               | `secrets.egressProxy`, `tools.gatewayPolicy`, `database`, MCP Apps listener settings, `discovery` and `browser` settings not listed below, and any key not listed below |

These settings apply without a Gateway restart:

| Category            | Settings that apply live                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Channels            | `channels.*`, `web` (WhatsApp), `commands`, `accessGroups`. Some settings restart that channel.                                                                                                                                                                                                                                                                                                   |
| Agents and models   | `agents`, `models`, `auth.order`, `auth.profiles`, `broadcast`, `bindings`, `identity`, `acp`, `worktreeRoot`, `worktreeMaxCount`, `worktreeAcceleration`                                                                                                                                                                                                                                         |
| Environment         | Other `env.vars.*` and `env.<KEY>` settings                                                                                                                                                                                                                                                                                                                                                       |
| Automation          | `hooks`, `cron`                                                                                                                                                                                                                                                                                                                                                                                   |
| Sessions and tools  | `session`, `messages`, `tools` (except `tools.gatewayPolicy`), `skills`, `mcp` (except Apps listener settings), `audio`, `talk`, `tts`, `memory.citations`, `memory.search`, `attachments.ttlHours`, `transcripts.enabled`, `transcripts.autoStart`                                                                                                                                               |
| Plugins             | `plugins.entries.*`, `plugins.allow`, `plugins.deny`, `plugins.enabled`, `plugins.slots`, `plugins.load`, `plugins.installs`                                                                                                                                                                                                                                                                      |
| Secrets, approvals  | `secrets` (except `secrets.egressProxy`), `approvals.exec`, `approvals.plugin`, `security.installPolicy`, `security.audit.suppressions`                                                                                                                                                                                                                                                           |
| UI and logs         | `ui`, `surfaces`, `logging`, `diagnostics.enabled`, `diagnostics.flags`, `diagnostics.cacheTrace.enabled`, `diagnostics.otel` when its plugin is loaded                                                                                                                                                                                                                                           |
| Updates             | `update.checkOnStart`, `update.channel`, `update.auto.enabled`, `update.auto.schedule`, `telemetry.enabled`, `telemetry.consentedAt`                                                                                                                                                                                                                                                              |
| Gateway access      | `gateway.roles`, `gateway.trustedProxies`, `gateway.allowRealIpFallback`, `gateway.auth.allowTailscale`, `gateway.auth.identityScopes`, `gateway.auth.trustedProxy`, `gateway.auth.rateLimit`, `gateway.auth.token` and `gateway.auth.password` when the auth mode stays the same                                                                                                                 |
| Gateway features    | `gateway.http.endpoints`, `gateway.http.securityHeaders.strictTransportSecurity`, `gateway.tools`, `gateway.uploads`, `gateway.sessionControl`, `gateway.cliAgents`, `gateway.openclawId`, `gateway.push.apns.relay`, `gateway.terminal`, `gateway.reload`, `gateway.remote`, `gateway.publicOrigin`, `mcp.apps.sandboxOrigin`, and some [`gateway.controlUi` settings](#control-ui-and-terminal) |
| Nodes and discovery | `gateway.nodes.browser`, `gateway.nodes.pairing`, `gateway.nodes.commands`, `gateway.nodes.ssh`, `gateway.nodes.pluginTools.enabled`, `gateway.nodes.allowSkills`, `discovery.mdns.mode`                                                                                                                                                                                                          |
| Browser             | `browser.enabled`, `browser.evaluateEnabled`, `browser.ssrfPolicy`, `browser.extensionRelay.allowLegacyAuth`, `browser.profiles`, `browser.defaultProfile`, `browser.headless`, `browser.executablePath`, `browser.attachOnly`, `browser.cdpUrl`, `browser.noSandbox`, `browser.extraArgs`, `browser.snapshotDefaults`, `browser.tabCleanup`, `browser.allowSystemProfileImport`                  |
| Desktop and workers | `desktop.host`, `cloudWorkers`                                                                                                                                                                                                                                                                                                                                                                    |

An explicit `--port` or `OPENCLAW_GATEWAY_PORT` takes precedence over a changed `gateway.port`.

In a `config.patch` or `config.apply` response, `sentinel.payload.stats.requiresRestart: true` means a restart is needed, not complete. In `hybrid` mode the Gateway restarts by itself, so do not restart it again. Reconnect and check that `hello-ok.server.bootId` changed.

### Channels and messages

- [Inbound debounce settings](/concepts/messages#inbound-debouncing) apply to the next inbound message.
- Manually stopped accounts stay stopped until you start them.
- For channels that support account-scoped reloads, removing a named account stops only that account and clears its runtime state without waiting for unrelated Gateway requests; sibling accounts stay connected. Changes to shared settings or `accounts.default` still reload the whole channel.
- While a channel or plugin reloads, its webhook routes return `503` with `Retry-After: 1`. Senders must retry.

### Models, agents, and sessions

- `agents.defaults.models`, agent model selection and fallbacks, and `models.providers` apply to the next turn.
- Changing `agents.defaults.workspace` applies to new runs. An agent's own `workspace` takes precedence.
- Changing `session.store` does not migrate conversations. Queued notifications for the old store are dropped.

### Plugins

- Edits under `plugins.entries.<id>` reload that plugin. Some plugins need a Gateway restart instead.
- Install, update, enable, disable, and uninstall apply without a Gateway restart, even when reload is `off`.
- Source or manifest edits need `openclaw plugins reload <id>`. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).
- Waiting requests continue after a reload. Do not resend them. If the reload fails, the Gateway goes back to the previous version.
- If a hook change fails to load, the previous handlers stay active.

### Control UI and terminal

- These `gateway.controlUi` settings apply live: `enabled`, `environment`, `communityInvite`, `newSessionModelDefaults`, `github`, `sessionObserver`, `embedSandbox`, `allowExternalEmbedUrls`, `experimental.customPlugins`, `experimental.templates`, `experimental.chatBubbles`, `experimental.audioRecordings`, `experimental.composerPredictions`, `automaticallyFetchFavicons`, `allowedOrigins`, and `dangerouslyAllowHostHeaderOriginFallback`. Serving paths still need a restart.
- Reload open pages to pick up display settings, or to clear JavaScript from a disabled custom plugin.
- Browser connections from an origin you remove are closed. Their accepted runs and delegated work continue.
- Disabling the Control UI stops serving its pages; Gateway connections and runs continue.
- Disabling terminals closes all sessions. A new shell applies to new terminals only.

### Browser, desktop, and cloud workers

- The browser default profile applies to the next request. New launch settings restart managed browsers at their next use. Browsers you attached yourself stay running.
- Changing browser enablement, evaluation, or SSRF policy cancels pending operations and closes browsers that OpenClaw started. Their managed tabs are not kept.
- Disabling a desktop source closes its views. Existing VNC services and cloud workers keep running.
- Cloud worker profile changes, including `settings.desktop`, apply to newly provisioned workers.

### Gateway access and credentials

- After a role, proxy, identity scope, or Tailscale change, clients may have to reconnect. Their running work continues.
- Narrowing a role or identity grant disconnects the affected people and applies from their next message or run. Removing an identity from the proxy allowlist or disabling its sign-in method does the same.
- Rotating `gateway.auth.token` or `gateway.auth.password` applies live only when the auth mode stays the same. For SecretRef credentials, set `gateway.auth.mode` explicitly. Clients that used the old secret must reconnect, but their running work continues. If the secret leaked, [stop running work](/gateway/security/network-exposure#stop-running-work) you don't recognize. Browser device tokens created with the old secret are revoked. Independently paired devices stay connected.
- Rate-limit changes keep recorded failures, so a lower limit can lock a client out at once. Removing `gateway.auth.rateLimit` restores the defaults.
- Replaced TLS certificate files are picked up without a restart. Changed TLS settings and paths need one. See [Gateway TLS](/gateway/config-gateway#gateway-tls).

### Nodes and discovery

- Node command policy applies immediately. Revoking a command cancels its running calls, and revoking desktop streaming closes its viewers.
- Changes to `gateway.nodes.pairing` also apply to pending automatic approvals. Paired devices remain paired.
- Changing `discovery.mdns.mode` to `off` stops LAN advertisements but keeps configured wide-area discovery. The Bonjour plugin must already be enabled.

### Diagnostics, updates, and other settings

- `diagnostics.otel` restarts only the exporter when the `diagnostics-otel` plugin is loaded.
- Audit settings (`logging.audit.enabled`, `messages`, and `executionIdentity`) apply to later events.
- Update and telemetry settings apply at the next scheduled check.
- Attachment retention applies at the next cleanup, including to files already older than the new limit.
- Disabling meeting transcripts stops capture without ending the meetings.

### Reload planning

Edits to `$include` files follow the same rules as edits to `openclaw.json`. Where OpenClaw polls for file changes, `CHOKIDAR_INTERVAL` sets the interval.
