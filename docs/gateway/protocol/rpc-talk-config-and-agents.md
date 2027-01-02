---
summary: "Gateway RPC families for Talk and TTS, secrets and config, updates, the wizard, and agent workspaces"
read_when:
  - Driving Talk, TTS, or realtime speech over the gateway
  - Reading or writing secrets, config, or update state
  - Calling agent and workspace helper methods
title: "Gateway protocol talk, config, and agent methods"
sidebarTitle: "Talk, config, and agents"
doc-schema-version: 1
---

RPC methods for Talk and speech, secrets, config, updates, the setup wizard, agents,
artifacts, and environments.

## Talk and TTS

### Catalog and config

`talk.catalog` lists the speech, transcription, and realtime voice providers with their
labels, models, voices, modes, transports, and readiness. It never returns secrets. Chat
clients should send `sessionKey`, so readiness matches that session's agent; an unknown or
inaccessible session is rejected.

- `ready` is advisory. The real check happens when you create a session. Treat a missing `ready` as unknown.
- `UNAVAILABLE` with `details.reason: "talk-catalog-warming"` means the catalog is still loading. Retry after `retryAfterMs`.
- For realtime providers, use the `brains` value: `none` for direct conversation, or `agent-consult` when the provider can ask the agent.

The `transcription` group has a `source`. It is missing without `operator.read` and on older
Gateways:

| `source`              | Transcription uses                                                                                                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `talk`                | The provider in `talk.transcription.provider`                                                                                                                                            |
| `streaming`           | The provider in the Voice Call streaming config                                                                                                                                          |
| `streaming-auto`      | A streaming provider picked from the configured keys                                                                                                                                     |
| `voice-model`         | `agents.defaults.voiceModel`                                                                                                                                                             |
| `media-understanding` | The `tools.media` audio models, chosen automatically or with `talk.transcription.provider: "media-understanding"`. `transcription.streamingProviders` still lists the streaming choices. |

For the other sources, `mediaProviders` lists the audio providers used for voice notes.

`talk.config` returns the Talk config that is in effect. `includeSecrets` requires
`operator.talk.secrets` or `operator.admin`.

### Gateway-owned sessions

| Method                          | Use                                                                                                                                                                                                         |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `talk.session.create`           | Creates a `realtime/gateway-relay`, `transcription/gateway-relay`, or `stt-tts/managed-room` session (`operator.talk`). See below for the managed-room rules.                                               |
| `talk.session.appendAudio`      | Sends base64 PCM input audio to a relay session.                                                                                                                                                            |
| `talk.session.cancelOutput`     | Stops the assistant's audio. Send the `turnId` from the current audio event's `talkEvent`. Returns `applied`, `stale`, or `idle`.                                                                           |
| `talk.session.submitToolResult` | Answers a tool call from the realtime provider. `options: { willContinue: true }` marks interim output. `options: { suppressResponse: true }` avoids a new spoken response, where the provider supports it. |
| `talk.session.steer`            | Controls the call's active run: `{ sessionId, text, mode? }`. `mode` is `status`, `steer`, `cancel`, or `followup`; without it, the Gateway infers it from the text.                                        |
| `talk.session.close`            | Ends the session. See below.                                                                                                                                                                                |

For `stt-tts/managed-room`, callers without `operator.admin` that send `sessionKey` must also
send `spawnedBy`. `brain: "direct-tools"` always requires `operator.admin`.

`talk.session.close` options:

- **Realtime relays:** `disposition: "detach"` (default) ends the call but lets accepted agent work finish; its answer stays in the conversation. `"abort"` cancels that work. Send `disposition` only when `hello-ok.features.capabilities` lists `talk-session-close-disposition`. Older Gateways reject it and always abort.
- **Transcription:** closing finalizes the captured audio. `discard: true` drops it without a transcript.

### Client-owned sessions

Here the client connects to the realtime provider directly, and the Gateway keeps the
credentials, instructions, and tool policy.

| Method                   | Use                                                                                                                                                                                                                                                                                |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `talk.client.create`     | Creates or resumes a `webrtc` or `provider-websocket` session. Send `sessionKey`. Reuse the returned `voiceSessionId` when you reconnect within one call. With `gateway-control-v1`, audio stays direct and the Gateway handles the control channel and tools.                     |
| `talk.client.transcript` | Adds one final `{ role, text }` item to the agent session. The required `entryId` prevents duplicates when you retry.                                                                                                                                                              |
| `talk.client.toolCall`   | Forwards a provider tool call, such as `openclaw_agent_consult`. Returns `runId`, `agentId`, and `agentSessionKey`. Wait for the chat result before you answer the provider. Use the returned session for `chat.abort` and `chat.history`. Normal tool policy and approvals apply. |
| `talk.client.say`        | Speaks text in a ready Gateway-controlled call: `{ sessionKey, voiceSessionId, text }` (`operator.talk`, at most 1,024 UTF-8 bytes). `{ accepted: true }` means submitted, not heard.                                                                                              |
| `talk.client.steer`      | Controls the active run for `sessionKey`. Returns whether the request was accepted.                                                                                                                                                                                                |
| `talk.client.close`      | Ends the voice session. A summary of changes made in the call can be sent to the session's last non-WebChat channel.                                                                                                                                                               |

`talk.event` carries all Talk events. `talk.mode` tells connected clients your Talk state; it
does not start or stop Talk on a device.

### Change the voice during a call

These methods need `operator.talk`. Use the Gateway connection that owns the call. For `get` and
`set`, exactly one active call must match. Send `voiceSessionId` if you have more than one, or
`sessionKey` if only one belongs to that session.

| Method                | Params                                             | Use                                                                                                                                                                                                      |
| --------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `talk.voice.get`      | `sessionKey?`, `voiceSessionId?`                   | Returns the call's `voice`, the available `voices`, and `canChange`.                                                                                                                                     |
| `talk.voice.set`      | `voice`, `sessionKey?`, `voiceSessionId?`          | Switches to one of `voices`. Fails if `canChange` is `false` or another change is pending. Returns `status: "applied"` when done, or at once if the voice is already in use. Times out after 60 seconds. |
| `talk.voice.complete` | `changeId`, `outcome`, `voiceSessionId?`, `error?` | The client in the call, not an agent, reports `ready` or `failed`. `ready` needs the new call's `voiceSessionId`.                                                                                        |

For a managed agent run, the call owner applies the change directly. No client acknowledgement
is needed. For client calls, `canChange` requires available `voices` and `"voice-selection"` in
the call's `capabilities`.

Handle `talk.voice.change` even while `talk.voice.set` is waiting. When `phase` is `"requested"`,
keep the Gateway connection open through acknowledgement. Reconnecting cancels the change.

1. Close only the voice call. For a client-owned call, use `talk.client.close` with
   `{ sessionKey: event.sessionKey, voiceSessionId: event.voiceSessionId }`. For a realtime relay,
   use `talk.session.close` with `{ sessionId: event.voiceSessionId }`.
2. Use `talk.client.create` or `talk.session.create` respectively. Keep the original transport and
   `capabilities`. Pass the event's `sessionKey` and `voice`, and set `voiceChangeId` to
   `event.changeId`. Omit `voiceSessionId`.
3. Read `voiceSessionId` from `talk.client.create` or `sessionId` from `talk.session.create`.
   When the replacement is ready, send that value as `voiceSessionId` in `talk.voice.complete`
   with the same `changeId` and `outcome: "ready"`. If creation fails, send the `changeId` and
   `outcome: "failed"`.

If `phase` is `"cancelled"`, the change failed or timed out.

### Text to speech

| Method                             | Use                                                                                                                                                                                                                                    |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `talk.speak`                       | Speaks through the Talk provider. Text longer than `tts.maxTextLength` is cut and ends with `...`.                                                                                                                                     |
| `tts.speak` (`operator.write`)     | Returns one audio clip as `audioBase64`, with `provider` and optional `outputFormat`, `mimeType`, and `fileExtension`. Needs no Talk provider. Text over `tts.maxTextLength` returns `INVALID_REQUEST`; failures return `UNAVAILABLE`. |
| `tts.convert`                      | Converts text and returns a path on the Gateway host.                                                                                                                                                                                  |
| `tts.status`                       | Shows whether TTS is on, the active and fallback providers, and their config state.                                                                                                                                                    |
| `tts.providers`, `tts.setProvider` | List providers and set the preferred one.                                                                                                                                                                                              |
| `tts.enable`, `tts.disable`        | Turn TTS on or off.                                                                                                                                                                                                                    |

### Relay output cancellation

`applied` means playback was cleared. The provider can still be finishing the interrupted
response; the Gateway discards the rest of it. If the response does not end within about
30 seconds, the session fails.

Cancelling returns `stale` while an older interrupted response is still finishing.
Providers that cannot be interrupted ignore barge-in and end the session on an explicit
stop. `talk.session.close` always ends the session.

## Secrets, config, update, and wizard

### Secrets

| Method                                                         | Use                                                                                                                                                                                                                  |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `secrets.reload`                                               | Resolves all active SecretRefs again. Some failures leave a surface degraded and add to `warningCount`; others reject the reload and keep the current values. See [Secrets operations](/gateway/secrets/operations). |
| `secrets.resolve`                                              | Resolves the secrets for one command and its targets.                                                                                                                                                                |
| `secrets.store.list` (`operator.admin`)                        | Lists store entries. Only `kind: "env"` entries include values. No method reveals a `kind: "secret"` value.                                                                                                          |
| `secrets.store.set`, `secrets.store.delete` (`operator.admin`) | Create, update, or soft-delete one entry. Secrets refresh if the config uses that name.                                                                                                                              |

### Config

| Method                 | Use                                                                                                                                                                                                        |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config.get`           | Returns the saved config and its revision hashes. `applyFailed: true` means the Gateway could not apply it.                                                                                                |
| `config.set`           | Writes a validated config.                                                                                                                                                                                 |
| `config.patch`         | Merges a partial change. To remove array entries, list the exact path in `replacePaths`, such as `agents.entries.main.skills`. The error names the paths you need. A path inside an array entry uses `[]`. |
| `config.apply`         | Validates and replaces the whole config.                                                                                                                                                                   |
| `config.schema`        | Returns the full schema with `uiHints`, titles, and descriptions, including plugins and channels.                                                                                                          |
| `config.schema.lookup` | Returns one path: its schema node, `hint`, `hintPath`, `reloadKind` (`restart`, `hot`, or `none`), and a summary of each child.                                                                            |

Writes fail with `UNAVAILABLE` and `error.details.code: "OPENCLAW_CONFIG_READONLY"` when
`OPENCLAW_CONFIG_READONLY=1` is set. With `OPENCLAW_NIX_MODE=1`, the error explains how to
change the Nix config instead and has no detail code.

### Updates and wizard

`update.run` starts an update and returns a `runId`. That does not mean the update finished:
read the outcome with `update.runs.get` after the Gateway restarts.

| `result.reason`                           | `ok`    | Meaning                                                                                                                                                                   |
| ----------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `managed-service-handoff-started`         | `true`  | The updater is running. The Gateway restarts when it is ready.                                                                                                            |
| `managed-service-handoff-already-running` | `false` | Another update is running. Retry after it ends.                                                                                                                           |
| `managed-service-handoff-unavailable`     | `false` | OpenClaw is not running under a service it can manage and identify. For systemd, this needs `OPENCLAW_SYSTEMD_UNIT`. Run `handoff.command` in a shell when it is present. |
| `managed-service-handoff-failed`          | `false` | The updater could not start. Run `handoff.command` in a shell when it is present.                                                                                         |

- `ackDelivered` and `ackQueued` tell you whether the chat notice was sent or queued, not whether the update worked. `acknowledgement` holds its text.
- `update.runs.get` and `update.runs.list` can include `admission`: which version ran the pre-update checks (`owner` is `candidate` or `installed`), and each check's `name`, `status` (`ok`, `warn`, or `refuse`), and `detail`. See [candidate-owned admission](/cli/update#candidate-owned-admission).
- `update.status` returns the latest update result, including the running version after a restart. `restart-health-pending` means the new Gateway is still being checked.

`wizard.start`, `wizard.next`, `wizard.status`, and `wizard.cancel` run the setup wizard.

### Reconcile a config write after a lost response

If the connection drops during `config.set`, `config.patch`, or `config.apply`, the write may
have been saved. Do not send it again. Reconnect to the same Gateway and check:

1. Call `config.get` (`operator.read`) and confirm the settings you wanted are there. This shows the current state, not which request wrote it.
2. Compare `configRevisionHash` with `appliedConfigHash`, using the table below. While they differ, read again for a limited time, and reconnect after a restart.
3. For a model change, call `openclaw.setup.verify` (`operator.admin`) with the `agentId`. Require `ok: true` in the payload, and check that `modelRef` is the model you selected. The RPC can succeed while the payload says `{ ok: false, status: "unavailable", error }`.

| State                                      | Meaning                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------- |
| Both hashes are set and equal              | The saved config is in use.                                                     |
| Both are set and differ                    | Saved but not applied yet. It may be reloading, need a restart, or have failed. |
| Either is `null`, or the config is invalid | Unknown. Report it as unconfirmed.                                              |
| The fields are missing                     | An older Gateway. Do not treat this as success.                                 |

If you cannot confirm the change, keep the user's selection and say so. Do not retry or
restart automatically.

`config.get.hash` identifies the saved file. Send it as `baseHash` with your next write, so
the write fails if someone else changed the config. Never compare it with the other two
hashes, or compare hashes from different Gateways. `config.get` also returns redacted config
content, so log only the fields you need.

## Agent and workspace helpers

### Agents

| Method                                            | Use                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent`                                           | Runs an agent. If the model is text-only, attached images are described by the [image-understanding model](/nodes/media-understanding) first. If no description can be made, the request fails: configure `agents.defaults.imageModel` or an image-capable entry in `tools.media.models`.                                                                                                      |
| `agent.wait`                                      | Waits for a run and returns its final state. After a Gateway restart it can wait until its timeout if the old run cannot be identified. With `resumed: true`, for a run that yielded to a background command, it returns the state of the run that resumes it, named by `runId`, with that run's full reply in `payloads`; a timeout before that run starts returns the yielded run's `runId`. |
| `agent.identity.get`                              | Returns the assistant identity for an agent or session.                                                                                                                                                                                                                                                                                                                                        |
| `agents.list`                                     | Lists agents with model and runtime details, and `createdVia` (`operator`, `agent`, or `template`), `creatorAgentId`, and `createdAt` when known. Advertise the `agent-kind` capability to also receive `kind` (`agent` or `system`) and system agents; leave `system` rows out of normal pickers.                                                                                             |
| `agents.create`, `agents.update`, `agents.delete` | Manage agents.                                                                                                                                                                                                                                                                                                                                                                                 |
| `audit.*`                                         | See [Ledger RPCs](/gateway/protocol/ledgers).                                                                                                                                                                                                                                                                                                                                                  |

### Agent files and workspace

`agents.files.list`, `agents.files.get`, and `agents.files.set` manage an agent's bootstrap
files. `get` and `set` return a SHA-256 `hash`. Without a precondition, `set` overwrites the
file. To avoid losing someone else's edit, send one of these:

| Precondition            | The write succeeds only if                                             |
| ----------------------- | ---------------------------------------------------------------------- |
| `expectedHash`          | The file still has this hash.                                          |
| `expectedMissing: true` | The file still does not exist. Cannot be combined with `expectedHash`. |
| `expectedWorkspace`     | The agent still uses this workspace.                                   |

A conflict returns `INVALID_REQUEST` with `details.type: "agent_file_conflict"` and, when
known, `details.currentHash`. Read the file again before you retry.

`agents.workspace.list` and `agents.workspace.get` (`operator.read`) browse the workspace.
They are read-only, accept only workspace-relative paths, and return UTF-8 text and common
images up to a size limit. A file name that is not valid UTF-8 causes an error; rename the
file on the host.

### Transcripts

| Method                               | Parameters                                | Returns                                                                                                           |
| ------------------------------------ | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `transcripts.list` (`operator.read`) | `limit` (1–200, default 50), `providerId` | Meeting captures, newest first, with source, times, state, participants, and an overview of up to 280 characters. |
| `transcripts.get` (`operator.read`)  | `selector`, `includeUtterances`           | The session, its saved summary, and up to 2,000 utterances. A missing `summary` means none was generated.         |

Every reader on the Gateway can see all transcripts. Use separate Gateways to isolate
readers. See [Transcripts CLI](/cli/transcripts#gateway-and-control-ui-reads).

### Artifacts

`artifacts.list`, `artifacts.get`, and `artifacts.download` read files from one `sessionKey`
or `runId` that the caller may see. Files with a local or unsafe URL cannot be downloaded.

| Parameter                      | Effect                                                                                                                                                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `messageRole: "assistant"`     | Only files the assistant delivered, not uploads or raw tool results. If an older Gateway rejects it, show the error; do not retry without it.                                                                                               |
| `type: "image"` (list)         | Recent images, newest first. Add `limit` (1–4, default 4) and `cursor`. Cursors expire after 15 minutes and work only on the same connection and query.                                                                                     |
| `transport: "http"` (download) | Returns a short-lived URL instead of base64. Needed for files too large for one WebSocket message, which otherwise fail with `artifact_download_unsupported`. See [HTTPS downloads](/gateway/clients#download-inline-artifacts-over-https). |

For image lists:

- An empty page can still have `nextCursor`; continue while it exists.
- Images up to 256 KiB include a preview in `image.url`. For larger ones, use `artifacts.download`.
- `omittedOversized: true` means some images can only be seen in the session itself.
- `preview_` ids are for display only. They do not work with `get` or `download`.

A session-wide `artifacts.list` without filters also returns `attachments`, the messages that
contain files. `truncated` is true when there are too many to return.

### Environments

| Method                                                       | Use                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `environments.list`, `environments.status` (`operator.read`) | List the Gateway, nodes, and cloud workers that can run work.                                                                                                                                                                                                                      |
| `environments.create` (`operator.admin`)                     | Creates a cloud environment: `{ profileId, idempotencyKey }`. Retry with the same key.                                                                                                                                                                                             |
| `environments.prepare` (`operator.admin`)                    | Builds a project in advance: `{ profileId, projectPath }`. The project is a local Git checkout. Returns `{ environmentId, preparationKey, reused }`. See [Build on demand](/gateway/cloud-workers/warm-images#ready-workers).                                                      |
| `environments.destroy` (`operator.admin`)                    | Removes an environment: `{ environmentId }`. Also cancels a prepared build.                                                                                                                                                                                                        |
| `worker.desktop.observe` (`operator.admin`)                  | Opens an environment's desktop: `{ environmentId, control? }`. Returns `{ transport, wsPath, expiresAtMs, control, vncPassword? }`. `wsPath` works once, for 60 seconds. Requires the `cloudWorkers.desktop` lab. See [Cloud workers](/gateway/cloud-workers#desktop-interactive). |
| `desktop.release` (`operator.admin`)                         | Releases an unused `wsPath` from the same connection: `{ wsPath }`. Returns `{ released }`. Open viewers are not affected.                                                                                                                                                         |

`environments.list` parameters:

| Parameter                | Effect                                                                                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `projection: "profiles"` | Returns only the configured cloud profiles.                                                                                                     |
| `includeProfiles: false` | Returns only the inventory, without waiting for cloud providers. Omits `profiles`, `dispatchableProfileIds`, and `suggestedProfile`.            |
| `runtimeId`              | Adds `requiredNodeCommand` to each connected node: `invocable`, `pending-approval`, `undeclared`, or `unauthorized`. Requires `operator.write`. |

Environment fields:

| Field            | Meaning                                                                                                                                                                                                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessionHost`    | Whether a node can host sessions. Missing means no.                                                                                                                                                                                                                 |
| Worker slots     | `{ total, available }`, for connected nodes only.                                                                                                                                                                                                                   |
| `workerBundle`   | `{ status: "installed", version }` or `{ status: "missing" }`. Cloud nodes only.                                                                                                                                                                                    |
| `executionModes` | The modes a profile supports. Use this list; `executionMode` is for display.                                                                                                                                                                                        |
| `worker`         | `profileId`, `providerId`, optional `leaseId`, `state`, `ageMs`, optional `idleMs`, and `attachedSessionIds`. `state` is `requested`, `provisioning`, `bootstrapping`, `ready`, `attached`, `idle`, `draining`, `destroying`, `destroyed`, `failed`, or `orphaned`. |
| `worker.desktop` | `true` when the desktop can be opened.                                                                                                                                                                                                                              |
| `preparation`    | `{ purpose: "reserve" \| "build", key }` for prepared environments.                                                                                                                                                                                                 |

`environments.prepare` errors have a `details.code`: `profile_not_found`, `invalid_profile`,
or `invalid_project` with `INVALID_REQUEST`, and `capacity` with `UNAVAILABLE`.
