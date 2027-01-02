---
summary: "Supported and unsupported SecretRef credentials"
read_when:
  - Verifying SecretRef credential coverage
  - Auditing whether a credential is eligible for `secrets configure` or `secrets apply`
  - Verifying why a credential is outside the supported surface
title: "SecretRef credential surface"
---

These credential fields accept a `SecretRef` (an env, file, exec, or store reference) instead of a raw value. Credentials that OpenClaw creates or rotates itself, OAuth refresh tokens, and session data do not.

The lists are generated from the source registry. Do not edit them by hand.

## Supported credentials

### `openclaw.json` targets (`secrets configure` + `secrets apply` + `secrets audit`)

[//]: # "secretref-supported-list-start"

#### `agents`

- `agents.defaults.sandbox.ssh.certificateData`
- `agents.defaults.sandbox.ssh.identityData`
- `agents.defaults.sandbox.ssh.knownHostsData`
- `agents.entries.*.memory.search.remote.apiKey`
- `agents.entries.*.sandbox.ssh.certificateData`
- `agents.entries.*.sandbox.ssh.identityData`
- `agents.entries.*.sandbox.ssh.knownHostsData`
- `agents.entries.*.tools.github.app.privateKey`
- `agents.entries.*.tts.personas.*.providers.*.apiKey`
- `agents.entries.*.tts.providers.*.apiKey`

#### `channels`

- `channels.buzz.accounts.*.authTag`
- `channels.buzz.accounts.*.privateKey`
- `channels.buzz.authTag`
- `channels.buzz.privateKey`
- `channels.clickclack.accounts.*.token`
- `channels.clickclack.token`
- `channels.discord.accounts.*.pluralkit.token`
- `channels.discord.accounts.*.token`
- `channels.discord.accounts.*.voice.realtime.providers.*.apiKey`
- `channels.discord.accounts.*.voice.tts.personas.*.providers.*.apiKey`
- `channels.discord.accounts.*.voice.tts.providers.*.apiKey`
- `channels.discord.pluralkit.token`
- `channels.discord.token`
- `channels.discord.voice.realtime.providers.*.apiKey`
- `channels.discord.voice.tts.personas.*.providers.*.apiKey`
- `channels.discord.voice.tts.providers.*.apiKey`
- `channels.feishu.accounts.*.appSecret`
- `channels.feishu.accounts.*.encryptKey`
- `channels.feishu.accounts.*.verificationToken`
- `channels.feishu.appSecret`
- `channels.feishu.encryptKey`
- `channels.feishu.verificationToken`
- `channels.googlechat.accounts.*.serviceAccount`
- `channels.googlechat.serviceAccount`
- `channels.irc.accounts.*.nickserv.password`
- `channels.irc.accounts.*.password`
- `channels.irc.nickserv.password`
- `channels.irc.password`
- `channels.matrix.accessToken`
- `channels.matrix.accounts.*.accessToken`
- `channels.matrix.accounts.*.password`
- `channels.matrix.password`
- `channels.mattermost.accounts.*.botToken`
- `channels.mattermost.botToken`
- `channels.msteams.accounts.*.appPassword`
- `channels.msteams.appPassword`
- `channels.nextcloud-talk.accounts.*.apiPassword`
- `channels.nextcloud-talk.accounts.*.botSecret`
- `channels.nextcloud-talk.apiPassword`
- `channels.nextcloud-talk.botSecret`
- `channels.nostr.privateKey`
- `channels.qqbot.accounts.*.clientSecret`
- `channels.qqbot.clientSecret`
- `channels.slack.accounts.*.appToken`
- `channels.slack.accounts.*.botToken`
- `channels.slack.accounts.*.relay.authToken`
- `channels.slack.accounts.*.signingSecret`
- `channels.slack.accounts.*.userToken`
- `channels.slack.appToken`
- `channels.slack.botToken`
- `channels.slack.relay.authToken`
- `channels.slack.signingSecret`
- `channels.slack.userToken`
- `channels.sms.accounts.*.authToken`
- `channels.sms.authToken`
- `channels.telegram.accounts.*.botToken`
- `channels.telegram.accounts.*.webhookSecret`
- `channels.telegram.botToken`
- `channels.telegram.webhookSecret`
- `channels.x.accounts.*.bearerToken`
- `channels.x.accounts.*.clientSecret`
- `channels.x.accounts.*.refreshToken`
- `channels.x.accounts.*.verifiedFromGitHub.token`
- `channels.x.bearerToken`
- `channels.x.clientSecret`
- `channels.x.refreshToken`
- `channels.x.verifiedFromGitHub.token`
- `channels.zalo.accounts.*.botToken`
- `channels.zalo.accounts.*.webhookSecret`
- `channels.zalo.botToken`
- `channels.zalo.webhookSecret`

#### `cron`

- `cron.webhookToken`

#### `database`

- `database.postgres.connection`
- `database.postgres.readConnection`

#### `gateway`

- `gateway.auth.password`
- `gateway.auth.token`
- `gateway.controlUi.github.token`
- `gateway.nodes.ssh.*.identityData`
- `gateway.nodes.ssh.*.identityPassphrase`
- `gateway.nodes.ssh.*.password`
- `gateway.remote.edgeAuth.*`
- `gateway.remote.password`
- `gateway.remote.token`

#### `memory`

- `memory.search.remote.apiKey`

#### `models`

- `models.providers.*.apiKey`
- `models.providers.*.headers.*`
- `models.providers.*.request.auth.token`
- `models.providers.*.request.auth.value`
- `models.providers.*.request.headers.*`
- `models.providers.*.request.proxy.tls.ca`
- `models.providers.*.request.proxy.tls.cert`
- `models.providers.*.request.proxy.tls.key`
- `models.providers.*.request.proxy.tls.passphrase`
- `models.providers.*.request.tls.ca`
- `models.providers.*.request.tls.cert`
- `models.providers.*.request.tls.key`
- `models.providers.*.request.tls.passphrase`

#### `plugins`

- `plugins.entries.acpx.config.mcpServers.*.env.*`
- `plugins.entries.brave.config.webSearch.apiKey`
- `plugins.entries.codex.config.appServer.authToken`
- `plugins.entries.codex.config.appServer.headers.*`
- `plugins.entries.comfy.config.headers.*`
- `plugins.entries.deepseek.config.webSearch.apiKey`
- `plugins.entries.exa.config.webSearch.apiKey`
- `plugins.entries.facetime.config.realtime.providers.*.apiKey`
- `plugins.entries.firecrawl.config.webFetch.apiKey`
- `plugins.entries.firecrawl.config.webSearch.apiKey`
- `plugins.entries.google-meet.config.realtime.providers.*.apiKey`
- `plugins.entries.google.config.webSearch.apiKey`
- `plugins.entries.google.config.webSearch.headers.*`
- `plugins.entries.imap.config.accounts.*.password`
- `plugins.entries.minimax.config.webSearch.apiKey`
- `plugins.entries.moonshot.config.webSearch.apiKey`
- `plugins.entries.parallel.config.webSearch.apiKey`
- `plugins.entries.perplexity.config.webSearch.apiKey`
- `plugins.entries.tavily.config.webSearch.apiKey`
- `plugins.entries.team-reports.config.discord.token`
- `plugins.entries.team-reports.config.github.token`
- `plugins.entries.typesafe.config.apiKey`
- `plugins.entries.voice-call.config.numbers.*.tts.providers.*.apiKey`
- `plugins.entries.voice-call.config.realtime.providers.*.apiKey`
- `plugins.entries.voice-call.config.streaming.providers.*.apiKey`
- `plugins.entries.voice-call.config.tts.providers.*.apiKey`
- `plugins.entries.voice-call.config.twilio.authToken`
- `plugins.entries.xai.config.webSearch.apiKey`

#### `skills`

- `skills.entries.*.apiKey`

#### `storage`

- `storage.locations.*.encryption.passphrase`

#### `talk`

- `talk.providers.*.apiKey`
- `talk.realtime.providers.*.apiKey`

#### `tools`

- `tools.github.app.privateKey`

#### `tts`

- `tts.personas.*.providers.*.apiKey`
- `tts.providers.*.apiKey`

### SQLite auth-profile targets (`secrets configure` + `secrets apply` + `secrets audit`)

- `profiles.*.keyRef` (`type: "api_key"`; unsupported when `auth.profiles.<id>.mode = "oauth"`)
- `profiles.*.tokenRef` (`type: "token"`; unsupported when `auth.profiles.<id>.mode = "oauth"`)

[//]: # "secretref-supported-list-end"

### Node-host connection targets

- `gateway.cloudflareAccess.clientId`
- `gateway.cloudflareAccess.clientSecret`

These fields are in the node host's saved configuration, not `openclaw.json`. They
resolve when the node starts. If you set `CF_ACCESS_CLIENT_ID` and
`CF_ACCESS_CLIENT_SECRET`, OpenClaw saves references to them automatically. You cannot
set these fields with `secrets configure` or `secrets apply`.

Notes:

- `database.postgres.connection` and `database.postgres.readConnection` accept env, file, and exec SecretRefs only, not store refs.
- Store refs use names matching `^[A-Z][A-Z0-9_]{0,127}$` and are shared by the whole Gateway. Example: `{"source":"store","provider":"default","id":"OPENAI_API_KEY"}`.
- Auth-profile plan targets require `agentId`. Plan entries target `profiles.*.key` / `profiles.*.token` and write `keyRef` / `tokenRef`.
- In `openclaw.json`, use objects such as `{"source":"env","provider":"default","id":"DISCORD_BOT_TOKEN"}`. Old `secretref-env:<ENV_VAR>` strings are rejected; run `openclaw doctor --fix` to migrate them.
- A profile with `auth.profiles.<id>.mode = "oauth"` cannot use a SecretRef. OpenClaw refuses to start or reload with that combination.
- Generated `agents/*/agent/models.json` files contain markers, not the secret values.
- If a secret for a provider, channel account, plugin, or similar feature cannot be resolved at startup, the Gateway still starts. That feature refuses requests until you fix the secret, and does not fall back to another credential. Status and Doctor name it. On a reload, a feature whose secret settings did not change keeps its last working secret. A failed secret for Gateway authentication stops startup.
- Web search uses `plugins.entries.<plugin>.config.webSearch.*`. With `tools.web.search.provider` set, only that provider's key is used. Otherwise, OpenClaw uses the first key that resolves.
- Slack with `identity: "user"` needs `channels.slack.userToken`, plus `channels.slack.appToken` for Socket Mode or `channels.slack.signingSecret` for HTTP mode. It needs no bot token. The same applies under `channels.slack.accounts.*`.

## Unsupported credentials

OpenClaw creates or rotates these credentials, so they cannot be SecretRefs:

[//]: # "secretref-unsupported-list-start"

- `hooks.token`
- `hooks.gmail.pushToken`
- `hooks.mappings[].sessionKey`
- `auth-profiles.oauth.*`
- `channels.discord.accounts.*.threadBindings.webhookToken`
- `channels.discord.threadBindings.webhookToken`
- `channels.whatsapp.accounts.*.creds.json`
- `channels.whatsapp.creds.json`

[//]: # "secretref-unsupported-list-end"

## Related

- [Secrets management](/gateway/secrets)
- [Secrets CLI](/cli/secrets)
- [Auth credential semantics](/auth-credential-semantics)
